import { randomUUID } from 'node:crypto'
import { check, redactSecrets, string } from './files.mjs'
import { appendMessage, safeRollback } from './database.mjs'

const columns = 'id, seq, content, mentions, hop_count AS hopCount, created_at AS createdAt, updated_at AS updatedAt'

function decode(row) {
  check(row, '待发消息不存在或已出队', 404)
  return { ...row, mentions: JSON.parse(row.mentions) }
}

function values({ content, mentions, hopCount }) {
  const json = JSON.stringify(mentions, (key, value) => {
    if (typeof value !== 'string') return value
    const safe = redactSecrets(value)
    check(key !== 'targetId' || safe === value, '引用标识中疑似包含凭据')
    return safe
  })
  return [redactSecrets(string(content, true)), json, hopCount]
}

export function createMessageQueue(db) {
  function list(botId) {
    return db.prepare('SELECT ' + columns + ' FROM message_queue WHERE bot_id=? ORDER BY seq')
      .all(botId).map(decode)
  }

  function enqueue(botId, input) {
    const now = new Date().toISOString()
    return decode(db.prepare(`
      INSERT INTO message_queue (bot_id,id,content,mentions,hop_count,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?) RETURNING ${columns}
    `).get(botId, randomUUID(), ...values(input), now, now))
  }

  function get(botId, id) {
    return decode(db.prepare('SELECT ' + columns + ' FROM message_queue WHERE bot_id=? AND id=?').get(botId, id))
  }

  function edit(botId, previous, input) {
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(previous.updatedAt) + 1)).toISOString()
    return decode(db.prepare(`
      UPDATE message_queue SET content=?, mentions=?, hop_count=?, updated_at=?
      WHERE bot_id=? AND id=? AND updated_at=? RETURNING ${columns}
    `).get(...values(input), updatedAt, botId, previous.id, previous.updatedAt))
  }

  function remove(botId, id) {
    const result = db.prepare('DELETE FROM message_queue WHERE bot_id=? AND id=?').run(botId, id)
    check(result.changes, '待发消息不存在或已出队', 404)
  }

  function first(botId) {
    const row = db.prepare('SELECT ' + columns + ' FROM message_queue WHERE bot_id=? ORDER BY seq LIMIT 1').get(botId)
    return row && decode(row)
  }

  function pendingBots() {
    return db.prepare('SELECT DISTINCT bot_id FROM message_queue').all().map(row => row.bot_id)
  }

  // 只有真正交给引擎或传话流程时才从队列转入对话历史。
  function accept(botId, item) {
    db.exec('BEGIN IMMEDIATE')
    try {
      remove(botId, item.id)
      const message = appendMessage(db, botId, item.content)
      db.exec('COMMIT')
      return message
    } catch (error) {
      safeRollback(db)
      throw error
    }
  }

  return { list, first, pendingBots, get, enqueue, edit, remove, accept }
}
