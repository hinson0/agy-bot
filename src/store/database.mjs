import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { check, exists, read, redactSecrets, save, string } from './files.mjs'

export function safeRollback(db) {
  try {
    // 早期 Node 22 未提供 isTransaction，回滚本身的错误不应掩盖原异常。
    if (db.isTransaction !== false) db.exec('ROLLBACK')
  } catch { /* 保留事务原始错误 */ }
}

export function openDatabase(path, { initialize = true } = {}) {
  check(exists(path) || initialize, '数据库尚未初始化', 404)
  const db = new DatabaseSync(path)
  if (!initialize) {
    // Hook 只打开已有库，预留时间给宿主的 5 秒截止时间。
    db.exec('PRAGMA busy_timeout = 700')
    return db
  }
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, bot_id TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
    CREATE TABLE IF NOT EXISTS message_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, bot_id TEXT NOT NULL,
      content TEXT NOT NULL, mentions TEXT NOT NULL, hop_count INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS queue_order ON message_queue(bot_id, seq);
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY, source_bot_id TEXT, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
      title TEXT NOT NULL, message TEXT NOT NULL, hop_count INTEGER NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, content TEXT NOT NULL, position INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memories_bot ON memories(bot_id, position);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content, content='memories', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES(new.rowid, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
    END;
    CREATE TABLE IF NOT EXISTS tidy_state (
      bot_id TEXT PRIMARY KEY, last_checked_slot TEXT NOT NULL,
      last_run_slot TEXT, last_run_at TEXT, cursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tidy_runs (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, slot TEXT NOT NULL, started_at TEXT NOT NULL,
      previous_cursor INTEGER NOT NULL, through_cursor INTEGER NOT NULL,
      before_memory TEXT NOT NULL, before_memory_hash TEXT NOT NULL,
      before_archive TEXT, before_archive_hash TEXT,
      memory_hash TEXT, archive_hash TEXT, summary TEXT, receipt_id TEXT UNIQUE,
      finished_at TEXT, undone_at TEXT
    );
    CREATE INDEX IF NOT EXISTS tidy_history ON tidy_runs(bot_id);
    CREATE TABLE IF NOT EXISTS routine_runs (id TEXT PRIMARY KEY, bot_id TEXT, schedule_id TEXT, result TEXT);
    CREATE INDEX IF NOT EXISTS routine_history ON routine_runs(bot_id, schedule_id);
    CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, bot_id TEXT, content TEXT, delivered_at TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const runColumns = new Set(db.prepare('PRAGMA table_info(routine_runs)').all().map(column => column.name))
  if (!db.prepare('PRAGMA table_info(message_queue)').all().some(column => column.name === 'stream')) {
    // 旧队列固定启动回合，迁移时保留既有行为。
    db.exec('ALTER TABLE message_queue ADD COLUMN stream INTEGER NOT NULL DEFAULT 1')
  }
  const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(column => column.name))
  if (!messageColumns.has('routine')) db.exec('ALTER TABLE messages ADD COLUMN routine INTEGER NOT NULL DEFAULT 0')
  if (!messageColumns.has('interrupted')) {
    db.exec('ALTER TABLE messages ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0')
  }
  for (const column of ['status', 'started_at', 'finished_at', 'webhook_status', 'webhook_detail']) {
    if (!runColumns.has(column)) db.exec('ALTER TABLE routine_runs ADD COLUMN ' + column + ' TEXT')
  }
  if (!db.prepare('PRAGMA table_info(inbox)').all().some(column => column.name === 'delivered_at')) {
    db.exec('ALTER TABLE inbox ADD COLUMN delivered_at TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(delivered_at) WHERE delivered_at IS NULL')
  return db
}

// MEMORY.md 是原件。仅当摘要变化时重建该分身的段落索引，保留未变段落的 ID。
export function syncMemory(db, botId, path, input, deletedId) {
  const current = input === undefined ? read(path) : undefined
  const doc = redactSecrets(input === undefined ? current : input)
  const hash = createHash('sha256').update(doc).digest('hex')
  const key = 'memory:' + botId
  if (db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value === hash) {
    if (current !== doc) save(path, doc)
    return doc
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    indexMemory(db, botId, doc, deletedId, hash)
    db.exec('COMMIT')
  } catch (error) {
    safeRollback(db)
    throw error
  }
  if (current !== doc) save(path, doc)
  return doc
}

// 由调用方持有事务，整理与撤销可将索引、消息游标和回执一起提交。
export function indexMemory(db, botId, doc, deletedId, hash = createHash('sha256').update(doc).digest('hex')) {
  const key = 'memory:' + botId
  const previous = new Map()
  for (const { content, id } of db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY position DESC').all(botId)) {
    if (id === deletedId) continue
    if (!previous.has(content)) previous.set(content, [])
    previous.get(content).push(id)
  }
  db.prepare('DELETE FROM memories WHERE bot_id=?').run(botId)
  const add = db.prepare('INSERT INTO memories(id,bot_id,content,position) VALUES(?,?,?,?)')
  let position = 0
  for (const block of doc.split(/(?:\r?\n[ \t]*){2,}/)) {
    const content = block.trim()
    if (content) {
      const offset = doc.indexOf(content, position)
      add.run(previous.get(content)?.pop() ?? randomUUID(), botId, content, offset)
      position = offset + content.length
    }
  }
  db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key, hash)
}

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const stopTerms = new Set([
  '什么', '怎么', '如何', '为什么', '哪些', '哪个', '多少', '是否', '可以', '能够',
  '帮我', '请问', '告诉', '一下', '一个', '一句话', '刚才', '现在', '今天',
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '以及', '或者', '还是',
  '因为', '所以', '如果', '但是', '然后', '是谁', '是什么', '我的', '你的', '他的', '她的'
])

export function extractRecallTerms(query = '', extraTerms = []) {
  const q = string(query).trim().slice(0, 2048)
  const words = []
  if (q) {
    for (const part of wordSegmenter.segment(q)) {
      if (!part.isWordLike) continue
      const seg = part.segment.trim()
      if (Array.from(seg).length >= 2 && !stopTerms.has(seg)) words.push(seg)
    }
  }
  const bigrams = []
  if (q) {
    for (const match of q.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
      const gram = match[1]
      if (!stopTerms.has(gram)) bigrams.push(gram)
    }
  }
  const seen = new Set()
  const out = []
  for (const raw of [...extraTerms, ...words, ...bigrams]) {
    if (typeof raw !== 'string') continue
    const term = raw.trim()
    if (Array.from(term).length < 2) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
    if (out.length >= 48) break
  }
  return out
}

export function search(db, botId, query = '') {
  const q = string(query).trim()
  if (!q) return db.prepare('SELECT id,content FROM memories WHERE bot_id=? ORDER BY position').all(botId)
  check(q.length <= 2048, '检索词过长')
  // 作为短语绑定，避免将用户标点按 FTS 运算符处理。LIKE 仅补齐分词遗漏的子串。
  const phrase = '"' + q.replaceAll('"', '""') + '"'
  const literal = '%' + q.replace(/[!%_]/g, '!$&') + '%'
  return db.prepare(`
    WITH hits AS (
      SELECT rowid, rank FROM memories_fts WHERE memories_fts MATCH ?
    )
    SELECT m.id, m.content FROM memories m LEFT JOIN hits h ON h.rowid=m.rowid
    WHERE m.bot_id=? AND (h.rowid IS NOT NULL OR m.content LIKE ? ESCAPE '!')
    ORDER BY h.rank IS NULL, h.rank, m.position
  `).all(phrase, botId, literal)
}

export function recallMemories(db, botId, query = '', { fallbackTerms = [], limit = 8, recentFallback = 4 } = {}) {
  const all = db.prepare('SELECT rowid, id, content, position FROM memories WHERE bot_id=? ORDER BY position').all(botId)
  if (!all.length) return []
  const q = string(query).trim().slice(0, 2048)
  const terms = extractRecallTerms(q, fallbackTerms)
  if (!q && !terms.length) return all.slice(-recentFallback).map(({ id, content }) => ({ id, content }))
  const ftsTerms = [...new Set([q, ...terms].filter(Boolean))].slice(0, 48)
  const ftsRanks = new Map()
  if (ftsTerms.length) {
    const expr = ftsTerms.map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR ')
    const hits = db.prepare('SELECT rowid, rank FROM memories_fts WHERE memories_fts MATCH ?').all(expr)
    for (const row of hits) ftsRanks.set(row.rowid, row.rank)
  }
  const qLower = q.toLowerCase()
  const qLong = Array.from(q).length >= 2
  const lowerTerms = terms.map(t => [t.toLowerCase(), Array.from(t).length])
  const scored = []
  for (const row of all) {
    const lower = row.content.toLowerCase()
    let score = 0
    if (qLong && lower.includes(qLower)) score += 100
    for (const [term, len] of lowerTerms) {
      if (lower.includes(term)) score += len >= 3 ? len * 3 : 2
    }
    if (ftsRanks.has(row.rowid)) score += 4
    if (score > 0) scored.push({ ...row, score })
  }
  if (!scored.length) return all.slice(-recentFallback).map(({ id, content }) => ({ id, content }))
  scored.sort((a, b) =>
    (b.score - a.score) ||
    ((ftsRanks.get(a.rowid) ?? 0) - (ftsRanks.get(b.rowid) ?? 0)) ||
    (a.position - b.position)
  )
  return scored.slice(0, limit).map(({ id, content }) => ({ id, content }))
}

export function appendMessage(db, botId, input, role = 'user', routine = false) {
  const content = redactSecrets(string(input, true))
  db.prepare('INSERT OR IGNORE INTO threads VALUES(?,?)').run(randomUUID(), botId)
  const { id: thread } = db.prepare('SELECT id FROM threads WHERE bot_id=?').get(botId)
  const message = { id: randomUUID(), role, content, createdAt: new Date().toISOString() }
  // 来源随消息一起写入。离线唤醒可能先于工作台升级，普通消息仍使用旧库已有的列。
  const insert = routine
    ? 'INSERT INTO messages(id,thread_id,role,content,created_at,routine) VALUES(?,?,?,?,?,1)'
    : 'INSERT INTO messages(id,thread_id,role,content,created_at) VALUES(?,?,?,?,?)'
  db.prepare(insert).run(message.id, thread, message.role, content, message.createdAt)
  return message
}
