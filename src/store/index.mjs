import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { check, directory, errorCode, exists, folders, getDataDir, read, redactSecrets, save, saveJson, slug, string } from './files.mjs'
import { appendMessage, openDatabase, recallMemories, safeRollback, search, syncMemory } from './database.mjs'
import { validatePlan } from '../scheduler/config.mjs'
import { autoBotId } from '../host-sync/names.mjs'
import { createMessageQueue } from './message-queue.mjs'
import { MASCOT_SET } from '../mascots.mjs'

export { getDataDir, redactSecrets }

function sessionKey(id, engine, cwd) {
  return 'engineSessionId:' + slug(id) + ':' + JSON.stringify([engine, cwd])
}

const seed = {
  id: 'ci-bot', name: '巡检助手', role: '检查构建与测试结果',
  engine: 'agy', permissionMode: 'read-only',
  soul: '你是巡检助手。先说构建结果，再列出失败步骤和依据。\n\n禁区：只读检查，禁止修改代码、重跑任务或发布。',
  memoryDoc: '巡检报告优先列出失败的测试和对应日志。\n\n构建成功不代表部署完成，需分别核实。'
}

// 旧版 bot.json 可带配色，读取和保存时保留校验，图标渲染不再使用它。
const COLOR_RE = /^#[0-9a-fA-F]{6}$/

function tidyConfig(value = { on: true, every: 'night', at: '03:00' }) {
  check(value && typeof value === 'object' && Object.keys(value).length === 3, '记忆整理配置无效')
  const { on, every, at } = value
  check(typeof on === 'boolean' && ['night', 'week'].includes(every), '记忆整理开关或周期无效')
  check(typeof at === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at), '记忆整理时间须为 HH:MM')
  return { on, every, at }
}

function botConfig(input, current, now = new Date().toISOString()) {
  const data = { ...current, ...input }
  const { permissionMode = 'read-only', mountedSkills = [] } = data
  const mascot = string(data.mascot ?? '')
  const color = string(data.color ?? '').toLowerCase()
  check(['read-only', 'workspace-write', 'full-access'].includes(permissionMode), '权限档位无效')
  check(Array.isArray(mountedSkills), '挂载技能应为数组')
  check(!mascot || MASCOT_SET.has(mascot), '头像造型无效')
  check(!color || COLOR_RE.test(color), '头像配色无效')
  const name = string(data.name, true).trim()
  return {
    id: slug(data.id === undefined ? autoBotId(name) : data.id),
    name, role: string(data.role ?? ''),
    engine: string(data.engine ?? 'agy', true), model: string(data.model ?? 'default'),
    effort: string(data.effort ?? 'default'), defaultCwd: string(data.defaultCwd ?? ''),
    mascot, color, tidyUp: tidyConfig(data.tidyUp),
    permissionMode, mountedSkills: [...new Set(mountedSkills.map(slug))],
    unreadCount: current?.unreadCount ?? 0, createdAt: current?.createdAt ?? now, updatedAt: now
  }
}

function schedules(items, options, fromDisk = false) {
  check(Array.isArray(items), '定时巡检应为数组')
  const ids = new Set()
  return items.map(item => {
    check(item && typeof item === 'object' && !Array.isArray(item), '定时巡检格式无效')
    if (fromDisk) string(item.id, true)
    const { id = randomUUID(), enabled = false } = item
    check(!ids.has(string(id, true)) && typeof enabled === 'boolean', '计划标识重复或启用状态无效')
    ids.add(id)
    return { id, enabled, ...validatePlan(item, options) }
  })
}

export class Store {
  constructor(dataDir = getDataDir(), { initialize = true, allowLoopbackWebhook = false, now = Date.now } = {}) {
    this.now = now
    this.webhookOptions = { allowLoopbackWebhook }
    this.root = join(dataDir, 'bots')
    this.profile = join(dataDir, 'USER.md')
    if (!initialize) {
      check(exists(dataDir) && exists(this.root), '分身尚未初始化', 404)
      this.db = openDatabase(join(dataDir, 'memory.sqlite'), { initialize: false })
      this.queue = createMessageQueue(this.db)
      return
    }
    directory(dataDir)
    directory(this.root)
    if (!exists(this.profile)) save(this.profile, '')
    this.db = openDatabase(join(dataDir, 'memory.sqlite'))
    this.queue = createMessageQueue(this.db)
    try {
      if (!this.db.prepare("SELECT 1 FROM meta WHERE key='initialized'").get()) {
        if (!readdirSync(this.root).length) this.createBot(seed)
        this.db.prepare("INSERT INTO meta VALUES('initialized','1')").run()
      }
      for (const id of this.botIds()) {
        const config = this.path(id, 'bot.json')
        if (exists(config)) {
          // 只补缺失字段，保留原时间戳及未知字段。损坏的配置由各分身单独报错。
          let raw
          try { raw = JSON.parse(read(config)) } catch (error) {
            if (!error.status) console.warn('[Agy Bot] 跳过无法读取的分身配置', id, errorCode(error))
          }
          if (raw?.id === id && !Object.hasOwn(raw, 'tidyUp')) saveJson(config, { ...raw, tidyUp: tidyConfig() })
          this.memoryDoc(id)
          for (const name of ['memory', 'workspace']) {
            const path = this.path(id, name)
            if (!lstatSync(path, { throwIfNoEntry: false })) directory(path)
          }
        }
      }
    } catch (error) {
      this.close()
      throw error
    }
  }

  close() { this.db.close() }

  consumeInbox() {
    const count = this.db.prepare('SELECT count(*) AS n FROM inbox WHERE delivered_at IS NULL')
    if (!count.get().n) return { rows: [], remaining: 0 }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.db.prepare(`
        SELECT id, bot_id, content FROM inbox WHERE delivered_at IS NULL ORDER BY rowid LIMIT 3
      `).all()
      const deliver = this.db.prepare('UPDATE inbox SET delivered_at=? WHERE id=? AND delivered_at IS NULL')
      const timestamp = new Date().toISOString()
      for (const row of rows) deliver.run(timestamp, row.id)
      const remaining = count.get().n
      this.db.exec('COMMIT')
      return { rows, remaining }
    } catch (error) {
      safeRollback(this.db)
      throw error
    }
  }

  userProfile(content) {
    if (content !== undefined) save(this.profile, redactSecrets(content))
    return read(this.profile)
  }

  path(id, file) {
    const dir = join(this.root, slug(id))
    check(exists(dir), '分身不存在', 404)
    return join(dir, file)
  }

  getBot(id) {
    const bot = JSON.parse(read(this.path(id, 'bot.json')))
    check(bot?.id === id, '分身标识不匹配')
    const normalized = botConfig({}, bot)
    normalized.updatedAt = bot.updatedAt ?? normalized.createdAt
    // 旧版把计数写在 bot.json。首次变动前沿用原值，此后以数据库为准。
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get('unread:' + id)
    if (row) normalized.unreadCount = Number(row.value)
    if (!Number.isSafeInteger(normalized.unreadCount) || normalized.unreadCount < 0) normalized.unreadCount = 0
    return normalized
  }

  botIds() {
    // 只枚举目录，调度器在各自的错误边界内读取分身配置。
    return folders(this.root).filter(id => !id.startsWith('.'))
  }

  listBots() {
    return this.botIds().filter(id => exists(this.path(id, 'bot.json'))).map(id => this.getBot(id))
  }

  createBot(input) {
    const bot = botConfig(input, undefined, new Date(this.now()).toISOString())
    check(!bot.mountedSkills.length, '请先创建专属技能')
    const dir = join(this.root, bot.id)
    check(!exists(dir), '分身标识已存在', 409)
    directory(dir)
    try {
      for (const name of ['skills', 'memory', 'workspace']) directory(join(dir, name))
      this.writeBot(bot)
      this.soul(bot.id, input.soul ?? '')
      this.schedules(bot.id, input.schedules ?? [])
      this.memoryDoc(bot.id, input.memoryDoc ?? '')
      return bot
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { console.warn('[Agy Bot] 创建失败后目录清理异常') }
      throw error
    }
  }

  writeBot(bot, maxBytes) {
    saveJson(this.path(bot.id, 'bot.json'), bot, maxBytes)
    return bot
  }

  updateBot(id, input, maxBytes) {
    check(input.id === undefined || input.id === id, '无法更改分身标识')
    const bot = botConfig(input, this.getBot(id), new Date(this.now()).toISOString())
    const names = this.skills(id).map(skill => skill.name)
    check(bot.mountedSkills.every(name => names.includes(name)), '请先创建专属技能')
    return this.writeBot(bot, maxBytes)
  }

  incrementUnread(bot) {
    this.db.prepare(`
      INSERT INTO meta(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=meta.value + 1
    `).run('unread:' + bot.id, bot.unreadCount + 1)
  }

  markRead(id) {
    const bot = this.getBot(id)
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run('unread:' + id, '0')
    return { ...bot, unreadCount: 0 }
  }

  deleteBot(id) {
    this.getBot(id)
    const dir = join(this.root, id)
    const trash = join(this.root, '.trash-' + randomUUID())
    let moved = false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      renameSync(dir, trash)
      moved = true
      for (const table of ['threads', 'memories', 'routine_runs', 'tidy_state', 'tidy_runs', 'inbox', 'message_queue']) {
        this.db.prepare('DELETE FROM ' + table + ' WHERE bot_id=?').run(id)
      }
      this.db.prepare("DELETE FROM outbox WHERE source_bot_id=? OR (target_type='bot' AND target_id=?)").run(id, id)
      this.db.prepare('DELETE FROM meta WHERE key=?').run('memory:' + id)
      this.db.prepare('DELETE FROM meta WHERE key=?').run('unread:' + id)
      this.db.prepare('DELETE FROM meta WHERE key GLOB ?').run('engineSessionId:' + id + ':*')
      this.db.prepare('DELETE FROM meta WHERE key GLOB ?').run('routine:' + id + ':*')
      this.db.exec('COMMIT')
    } catch (error) {
      safeRollback(this.db)
      if (moved) {
        try { renameSync(trash, dir) } catch { console.warn('[Agy Bot] 删除回滚时目录恢复失败', id) }
      }
      throw error
    }
    try { rmSync(trash, { recursive: true, force: true }) } catch { console.warn('[Agy Bot] 废纸篓目录清理失败', id) }
  }

  soul(id, content) {
    const path = this.path(id, 'SOUL.md')
    if (content !== undefined) save(path, redactSecrets(content))
    return read(path)
  }

  memoryDoc(id, content, deletedId) {
    return syncMemory(this.db, id, this.path(id, 'MEMORY.md'), content, deletedId)
  }

  memories(id, query, { sync = true } = {}) {
    if (sync) this.memoryDoc(id)
    else this.getBot(id)
    return search(this.db, id, query)
  }

  addMemory(id, content) {
    const doc = this.memoryDoc(id)
    this.memoryDoc(id, [doc.trimEnd(), string(content, true).trim()].filter(Boolean).join('\n\n'))
    return search(this.db, id).at(-1)
  }

  deleteMemory(id, memId) {
    const doc = this.memoryDoc(id)
    const row = this.db.prepare('SELECT * FROM memories WHERE bot_id=? AND id=?').get(id, memId)
    check(row, '记忆不存在', 404)
    const before = doc.slice(0, row.position).trimEnd()
    const after = doc.slice(row.position + row.content.length).trimStart()
    this.memoryDoc(id, [before, after].filter(Boolean).join('\n\n'), memId)
  }

  skillDoc(id, name) {
    const dir = this.path(id, 'skills')
    const folder = join(dir, slug(name))
    check(exists(dir) && exists(folder), '专属技能不存在', 404)
    return read(join(folder, 'SKILL.md'))
  }

  skills(id) {
    const dir = this.path(id, 'skills')
    if (!exists(dir)) return []
    return folders(dir).map(name => {
      const content = this.skillDoc(id, name)
      const summary = content.split(/\r?\n/).find(line => line.trim() && line !== '---') ?? ''
      return { name, summary: summary.replace(/^#+\s*/, '').slice(0, 160) }
    })
  }

  createSkill(id, { name, content }) {
    const dir = directory(this.path(id, 'skills'))
    const path = join(dir, slug(name))
    check(!exists(path), '技能已存在', 409)
    const doc = redactSecrets(string(content, true))
    save(join(directory(path), 'SKILL.md'), doc)
    return { name, content: doc }
  }

  schedules(id, items, maxBytes) {
    const path = this.path(id, 'schedules.json')
    if (items === undefined) return schedules(JSON.parse(read(path)), this.webhookOptions, true)
    const plans = schedules(items, this.webhookOptions)
    saveJson(path, plans, maxBytes)
    return plans
  }

  messages(id) {
    this.getBot(id)
    return this.db.prepare(`
      SELECT m.*, r.id AS tidy_id, r.undone_at FROM messages m LEFT JOIN tidy_runs r ON r.receipt_id=m.id
      JOIN threads t ON m.thread_id=t.id WHERE t.bot_id=? ORDER BY m.rowid
    `).all(id).map(row => {
      const message = { id: row.id, role: row.role, content: row.content, createdAt: row.created_at }
      if (row.tidy_id) message.tidyUpRunId = row.tidy_id
      if (row.undone_at) message.undone = true
      if (row.interrupted) message.interrupted = true
      return message
    })
  }

  addMessage(id, content, { routine } = {}) {
    this.getBot(id)
    return appendMessage(this.db, id, content, 'user', routine)
  }

  recentMessages(id, limit) {
    this.getBot(id)
    return this.db.prepare(`
      SELECT role, content FROM messages
      WHERE thread_id=(SELECT id FROM threads WHERE bot_id=?) AND role IN ('user','assistant')
      ORDER BY rowid DESC LIMIT ?
    `).all(id, limit).reverse()
  }

  addReceipt(id, content) {
    this.getBot(id)
    return appendMessage(this.db, id, content, 'receipt')
  }

  queueRelay({ sourceBotId, targetType, targetId, title, message, hopCount }) {
    const id = randomUUID()
    this.db.prepare(`
      INSERT INTO outbox(id,source_bot_id,target_type,target_id,title,message,hop_count,status,created_at)
      VALUES(?,?,?,?,?,?,?,'queued_offline',?)
    `).run(id, sourceBotId ?? null, targetType, targetId, redactSecrets(title), redactSecrets(message), hopCount, new Date().toISOString())
    return id
  }

  listOutbox() {
    return this.db.prepare(`
      SELECT id, source_bot_id AS sourceBotId, target_type AS targetType, target_id AS targetId,
        title, message, hop_count AS hopCount, status, created_at AS createdAt
      FROM outbox ORDER BY rowid DESC
    `).all()
  }

  deleteOutbox(id) {
    check(this.db.prepare('DELETE FROM outbox WHERE id=?').run(id).changes, '离线发件箱记录不存在', 404)
  }

  engineSessionId(id, engine, cwd) {
    const key = sessionKey(id, engine, cwd)
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value
  }

  saveEngineSession(id, engine, cwd, engineSessionId) {
    const key = sessionKey(id, engine, cwd)
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key, engineSessionId)
  }

  getPluginUpdateState() {
    return this.db.prepare("SELECT value FROM meta WHERE key='pluginUpdate:state'").get()?.value
  }

  setPluginUpdateState(value) {
    if (value === undefined || value === null) {
      this.db.prepare("DELETE FROM meta WHERE key='pluginUpdate:state'").run()
      return
    }
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES('pluginUpdate:state',?)").run(string(value))
  }

  saveReply(id, content, { engine, cwd, engineSessionId, routine, unread = false, interrupted = false }) {
    const bot = this.getBot(id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const message = appendMessage(this.db, id, content, 'assistant', routine)
      if (interrupted) {
        this.db.prepare('UPDATE messages SET interrupted=1 WHERE id=?').run(message.id)
        message.interrupted = true
      } else if (unread) this.incrementUnread(bot)
      if (engineSessionId) this.saveEngineSession(id, engine, cwd, engineSessionId)
      this.db.exec('COMMIT')
      return message
    } catch (error) {
      safeRollback(this.db)
      throw error
    }
  }
}

export function compileBotContext({ dataDir, botId, query, store: existing, fallbackTerms = [], sync = true }) {
  const store = existing ?? new Store(dataDir, { initialize: sync })
  try {
    const bot = store.getBot(botId)
    const { mountedSkills } = bot
    if (sync) store.memoryDoc(botId)
    const matches = recallMemories(store.db, botId, query, { fallbackTerms })
    const notes = [...new Set(matches.map(row => row.content))].slice(0, 8)
    const skills = store.skills(botId).filter(skill => mountedSkills.includes(skill.name))
      .map(skill => `${resolve(store.path(botId, 'skills'), skill.name, 'SKILL.md')} — ${skill.summary}`)
    const soulSection = [
      `你是常驻分身「${bot.name}」。请直接回复「用户消息」，不要把普通对话当作代码仓库实施计划（除非用户明确要求，否则不要创建 Implementation Plan 或 Walkthrough 产物）。`,
      bot.role && ('职责简介：' + bot.role),
      store.soul(botId)
    ].filter(Boolean).join('\n\n')
    return [
      '## 全局用户档案\n' + store.userProfile(), '## 人设\n' + soulSection,
      '## 私有记忆\n' + notes.join('\n\n'), '## 专属技能\n' + skills.join('\n')
    ].join('\n\n')
  } finally {
    if (!existing) store.close()
  }
}
