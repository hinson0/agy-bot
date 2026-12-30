import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { appendMessage, indexMemory, safeRollback } from './database.mjs'
import { readText, validateText } from './bot-files.mjs'
import { check, directory, errorCode, exists, save } from './files.mjs'

export function tidyState(db, id) {
  return db.prepare(`
    SELECT last_checked_slot AS lastCheckedSlot, last_run_slot AS lastRunSlot,
      last_run_at AS lastRunAt, cursor AS lastMessageCursor FROM tidy_state WHERE bot_id=?
  `).get(id) ?? { lastCheckedSlot: null, lastRunSlot: null, lastRunAt: null, lastMessageCursor: 0 }
}

export function claimSlot(db, id, slot) {
  return db.prepare(`
    INSERT INTO tidy_state(bot_id,last_checked_slot) VALUES(?,?)
    ON CONFLICT(bot_id) DO UPDATE SET last_checked_slot=excluded.last_checked_slot
    WHERE excluded.last_checked_slot > tidy_state.last_checked_slot
  `).run(id, slot).changes > 0
}

export function newDialogue(db, id, cursor, budget) {
  return db.prepare(`
    SELECT rowid AS cursor, role, substr(content,1,?) AS content FROM messages
    WHERE thread_id=(SELECT id FROM threads WHERE bot_id=?) AND rowid>?
      AND role IN ('user','assistant') AND routine=0 ORDER BY rowid LIMIT 60
  `).all(budget, id, cursor)
}

const hash = text => text === null ? null : createHash('sha256').update(text).digest('hex')

export function documents(store, id) {
  try {
    const folder = store.path(id, 'memory')
    const notes = store.path(id, 'MEMORY.md')
    const file = join(folder, 'archive.md')
    check(exists(notes), '记忆文件已删除，请先核对文件', 409)
    const memory = readText(notes)
    const archive = exists(folder) && exists(file) ? readText(file) : null
    return { folder, notes, file, memory, archive, memoryHash: hash(memory), archiveHash: hash(archive) }
  } catch (error) {
    if (error?.status) throw error
    console.warn('[Agy Bot] 记忆或归档读取失败', id, errorCode(error))
    check(false, '记忆或归档无法读取，请先核对文件和权限', 409)
  }
}

export function snapshot(store, id, before, slot, started, previous, through) {
  const runId = randomUUID()
  store.db.prepare(`
    INSERT INTO tidy_runs(id,bot_id,slot,started_at,previous_cursor,through_cursor,
      before_memory,before_memory_hash,before_archive,before_archive_hash) VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(runId, id, slot, started.toISOString(), previous, through,
    before.memory, before.memoryHash, before.archive, before.archiveHash)
  return { ...before, id, slot, runId, previous, through }
}

export function runDetail(db, id, runId) {
  const row = db.prepare(`
    SELECT id, slot, summary, finished_at, undone_at FROM tidy_runs
    WHERE bot_id=? AND id=? AND finished_at IS NOT NULL
  `).get(id, runId)
  check(row, '整理记录不存在', 404)
  return { id: row.id, slot: row.slot, summary: JSON.parse(row.summary), finishedAt: row.finished_at, undone: Boolean(row.undone_at) }
}

export function discardSnapshot(db, runId) {
  db.prepare('DELETE FROM tidy_runs WHERE id=? AND finished_at IS NULL').run(runId)
}

// 文件各自同目录原子替换。索引或事务提交失败时，按相反顺序恢复已替换的原件。
function replaceDocuments(store, id, expected, memory, archive, update) {
  validateText(memory)
  if (archive !== null) validateText(archive)
  const { db } = store
  const rollback = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = documents(store, id)
    check(current.memoryHash === expected.memoryHash && current.archiveHash === expected.archiveHash,
      '记忆或归档已被修改，无法覆盖。请先核对文件', 409)
    indexMemory(db, id, memory)
    const result = update()
    if (archive !== current.archive) {
      directory(current.folder)
      const write = value => value === null ? rmSync(current.file) : save(current.file, value)
      write(archive)
      rollback.push(['memory/archive.md', () => write(current.archive)])
    }
    if (memory !== current.memory) {
      save(current.notes, memory)
      rollback.push(['MEMORY.md', () => save(current.notes, current.memory)])
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    safeRollback(db)
    for (const [name, restore] of rollback.reverse()) {
      try { restore() } catch (failure) {
        console.warn('[Agy Bot] 记忆文件恢复失败，请检查分身目录', id, name, errorCode(failure))
      }
    }
    throw error
  }
}

export function finishTidy(store, before, { memory, archive, summary }, finishedAt) {
  const { db } = store
  const { id, runId, slot, through } = before
  const appended = archive.length
    ? (before.archive ? before.archive + '\n\n' : '') + archive.join('\n\n') + '\n'
    : before.archive
  return replaceDocuments(store, id, before, memory, appended, () => {
    const message = appendMessage(db, id, '已整理记忆 · ' + summary.total + ' 处变更', 'receipt')
    message.tidyUpRunId = runId
    db.prepare(`
      UPDATE tidy_runs SET memory_hash=?, archive_hash=?, summary=?, receipt_id=?, finished_at=? WHERE id=?
    `).run(hash(memory), hash(appended), JSON.stringify(summary), message.id, finishedAt, runId)
    const changed = db.prepare('UPDATE tidy_state SET last_run_slot=?, last_run_at=?, cursor=? WHERE bot_id=? AND cursor=?')
      .run(slot, finishedAt, through, id, before.previous)
    check(changed.changes, '记忆整理进度已变化，请刷新后再试', 409)
    return { status: 'completed', run: runDetail(db, id, runId), message }
  })
}

export function restoreSnapshot(store, id, runId, undoneAt) {
  const { db } = store
  const run = db.prepare('SELECT * FROM tidy_runs WHERE bot_id=? AND id=? AND finished_at IS NOT NULL').get(id, runId)
  check(run, '整理记录不存在', 404)
  check(!run.undone_at, '本次整理已撤销', 409)
  const expected = { memoryHash: run.memory_hash, archiveHash: run.archive_hash }
  return replaceDocuments(store, id, expected, run.before_memory, run.before_archive, () => {
    // 哈希相同也可能已经发生过后续整理，不能把后续消息游标一起倒退。
    db.prepare('UPDATE tidy_runs SET undone_at=? WHERE id=?').run(undoneAt, runId)
    const previous = db.prepare(`
      SELECT slot, finished_at FROM tidy_runs WHERE bot_id=? AND finished_at IS NOT NULL AND undone_at IS NULL
      ORDER BY rowid DESC LIMIT 1
    `).get(id)
    const changed = db.prepare('UPDATE tidy_state SET cursor=?,last_run_slot=?,last_run_at=? WHERE bot_id=? AND cursor=?')
      .run(run.previous_cursor, previous?.slot ?? null, previous?.finished_at ?? null, id, run.through_cursor)
    check(changed.changes, '已有更新的整理记录，请先撤销最近一次整理', 409)
    const content = '已撤销本次记忆整理'
    const { createdAt } = db.prepare('UPDATE messages SET content=? WHERE id=? RETURNING created_at AS createdAt').get(content, run.receipt_id)
    const message = { id: run.receipt_id, role: 'receipt', content, createdAt, tidyUpRunId: runId, undone: true }
    return { status: 'undone', run: runDetail(db, id, runId), message }
  })
}
