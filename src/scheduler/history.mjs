import { randomUUID } from 'node:crypto'
import { redactSecrets } from '../store/files.mjs'
import { safeRollback } from '../store/database.mjs'

export function keyFor(botId, scheduleId, field) {
  return 'routine:' + botId + ':' + field + ':' + scheduleId
}

// 表中保留上次自动触发的真实时间，重启与同一分钟内的多次轮询都不重复执行。
export function claimMinute(db, botId, scheduleId, time) {
  return db.prepare(`
    INSERT INTO meta(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(meta.value AS INTEGER) <= ?
  `).run(keyFor(botId, scheduleId, 'tick'), String(time), time - 60000).changes === 1
}

export function listRuns(db, botId, scheduleId, limit = 20) {
  limit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(200, limit)) : 20
  return db.prepare(`
    SELECT id, bot_id AS botId, schedule_id AS scheduleId, status, result AS summary,
      started_at AS startedAt, finished_at AS timestamp, webhook_status AS webhookStatus,
      webhook_detail AS webhookDetail
    FROM routine_runs WHERE bot_id=? AND schedule_id=? ORDER BY rowid DESC LIMIT ?
  `).all(botId, scheduleId, limit)
}

export function recordRun(store, run, { notify, hash, scheduleName }) {
  const { id, botId, scheduleId, status, summary, startedAt, timestamp, webhookStatus } = run
  const { db } = store
  let updated
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(`
      INSERT INTO routine_runs(id,bot_id,schedule_id,status,result,started_at,finished_at,webhook_status)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(id, botId, scheduleId, status, summary, startedAt, timestamp, webhookStatus)
    if (hash) db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(keyFor(botId, scheduleId, 'hash'), hash)
    if (notify) {
      const bot = store.getBot(botId)
      const content = redactSecrets([bot.name, scheduleName, summary].join(' · ')).slice(0, 512)
      db.prepare('INSERT INTO inbox(id,bot_id,content) VALUES(?,?,?)').run(randomUUID(), botId, content)
      updated = { ...bot, unreadCount: bot.unreadCount + 1, updatedAt: timestamp }
    }
    db.exec('COMMIT')
  } catch (error) {
    safeRollback(db)
    throw error
  }
  if (updated) store.writeBot(updated)
}
