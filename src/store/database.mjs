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
    CREATE TABLE IF NOT EXISTS routine_runs (id TEXT PRIMARY KEY, bot_id TEXT, schedule_id TEXT, result TEXT);
    CREATE INDEX IF NOT EXISTS routine_history ON routine_runs(bot_id, schedule_id);
    CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, bot_id TEXT, content TEXT, delivered_at TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const runColumns = new Set(db.prepare('PRAGMA table_info(routine_runs)').all().map(column => column.name))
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
  const previous = new Map()
  for (const { content, id } of db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY position DESC').all(botId)) {
    if (id === deletedId) continue
    if (!previous.has(content)) previous.set(content, [])
    previous.get(content).push(id)
  }
  db.exec('BEGIN IMMEDIATE')
  try {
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
    db.exec('COMMIT')
  } catch (error) {
    safeRollback(db)
    throw error
  }
  if (current !== doc) save(path, doc)
  return doc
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

export function appendMessage(db, botId, input, role = 'user') {
  const content = redactSecrets(string(input, true))
  db.prepare('INSERT OR IGNORE INTO threads VALUES(?,?)').run(randomUUID(), botId)
  const { id: thread } = db.prepare('SELECT id FROM threads WHERE bot_id=?').get(botId)
  const message = { id: randomUUID(), role, content, createdAt: new Date().toISOString() }
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run(message.id, thread, message.role, content, message.createdAt)
  return message
}
