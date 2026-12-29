import { randomUUID } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { check, directory, exists, folders, getDataDir, read, redactSecrets, save, saveJson, slug, string } from './files.mjs'
import { appendMessage, openDatabase, search, syncMemory } from './database.mjs'
import { validatePlan } from '../scheduler/config.mjs'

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

function botConfig(input, current) {
  const now = new Date().toISOString()
  const data = { ...current, ...input }
  const { permissionMode = 'read-only', mountedSkills = [] } = data
  check(['read-only', 'workspace-write', 'full-access'].includes(permissionMode), '权限档位无效')
  check(Array.isArray(mountedSkills), '挂载技能应为数组')
  return {
    id: slug(data.id === undefined ? randomUUID() : data.id),
    name: string(data.name, true).trim(), role: string(data.role ?? ''),
    engine: string(data.engine ?? 'agy', true), model: string(data.model ?? 'default'),
    effort: string(data.effort ?? 'default'), defaultCwd: string(data.defaultCwd ?? ''),
    permissionMode, mountedSkills: [...new Set(mountedSkills.map(slug))],
    unreadCount: current?.unreadCount ?? 0, createdAt: current?.createdAt ?? now, updatedAt: now
  }
}

function schedules(items) {
  check(Array.isArray(items), '定时巡检应为数组')
  const ids = new Set()
  return items.map(item => {
    check(item && typeof item === 'object', '定时巡检格式无效')
    const { id = randomUUID(), enabled = false } = item
    check(!ids.has(string(id, true)) && typeof enabled === 'boolean', '计划标识重复或启用状态无效')
    ids.add(id)
    return { id, enabled, ...validatePlan(item) }
  })
}

export class Store {
  constructor(dataDir = getDataDir(), { initialize = true } = {}) {
    this.root = join(dataDir, 'bots')
    this.profile = join(dataDir, 'USER.md')
    if (!initialize) {
      check(exists(dataDir) && exists(this.root), '分身尚未初始化', 404)
      this.db = openDatabase(join(dataDir, 'memory.sqlite'), { initialize: false })
      return
    }
    directory(dataDir)
    directory(this.root)
    if (!exists(this.profile)) save(this.profile, '')
    this.db = openDatabase(join(dataDir, 'memory.sqlite'))
    try {
      if (!this.db.prepare("SELECT 1 FROM meta WHERE key='initialized'").get()) {
        if (!readdirSync(this.root).length) this.createBot(seed)
        this.db.prepare("INSERT INTO meta VALUES('initialized','1')").run()
      }
      for (const bot of this.listBots()) this.memoryDoc(bot.id)
    } catch (error) {
      this.close()
      throw error
    }
  }

  close() { this.db.close() }

  consumeInbox() {
    if (!this.db.prepare('SELECT 1 FROM inbox WHERE delivered_at IS NULL LIMIT 1').get()) return []
    // 带条件的单条写入同时取回本次领取的行，多个普通聊天并发时只有一个能领取。
    return this.db.prepare(`
      UPDATE inbox SET delivered_at=? WHERE delivered_at IS NULL RETURNING bot_id, content
    `).all(new Date().toISOString())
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
    check(bot.id === id, '分身标识不匹配')
    return bot
  }

  listBots() {
    return folders(this.root).filter(id => exists(this.path(id, 'bot.json'))).map(id => this.getBot(id))
  }

  createBot(input) {
    const bot = botConfig(input)
    check(!bot.mountedSkills.length, '请先创建专属技能')
    const dir = join(this.root, bot.id)
    check(!exists(dir), '分身标识已存在', 409)
    directory(dir)
    try {
      directory(join(dir, 'skills'))
      this.writeBot(bot)
      this.soul(bot.id, input.soul ?? '')
      this.schedules(bot.id, input.schedules ?? [])
      this.memoryDoc(bot.id, input.memoryDoc ?? '')
      return bot
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  writeBot(bot) {
    saveJson(this.path(bot.id, 'bot.json'), bot)
    return bot
  }

  updateBot(id, input) {
    check(input.id === undefined || input.id === id, '无法更改分身标识')
    const bot = botConfig(input, this.getBot(id))
    const names = this.skills(id).map(skill => skill.name)
    check(bot.mountedSkills.every(name => names.includes(name)), '请先创建专属技能')
    return this.writeBot(bot)
  }

  markRead(id) {
    return this.writeBot({ ...this.getBot(id), unreadCount: 0, updatedAt: new Date().toISOString() })
  }

  deleteBot(id) {
    this.getBot(id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of ['threads', 'memories', 'routine_runs', 'inbox']) {
        this.db.prepare('DELETE FROM ' + table + ' WHERE bot_id=?').run(id)
      }
      this.db.prepare('DELETE FROM meta WHERE key=?').run('memory:' + id)
      this.db.prepare('DELETE FROM meta WHERE key GLOB ?').run('engineSessionId:' + id + ':*')
      this.db.prepare('DELETE FROM meta WHERE key GLOB ?').run('routine:' + id + ':*')
      rmSync(join(this.root, id), { recursive: true })
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  soul(id, content) {
    const path = this.path(id, 'SOUL.md')
    if (content !== undefined) save(path, redactSecrets(content))
    return read(path)
  }

  memoryDoc(id, content, deletedId) {
    return syncMemory(this.db, id, this.path(id, 'MEMORY.md'), content, deletedId)
  }

  memories(id, query) {
    this.memoryDoc(id)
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
    check(exists(dir) && exists(folder), '巡检关联的专属技能不存在', 404)
    return read(join(folder, 'SKILL.md'))
  }

  skills(id) {
    const dir = directory(this.path(id, 'skills'))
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

  schedules(id, items) {
    const path = this.path(id, 'schedules.json')
    if (items !== undefined) saveJson(path, schedules(items))
    return JSON.parse(read(path))
  }

  messages(id) {
    this.getBot(id)
    return this.db.prepare(`
      SELECT m.id, role, content, created_at AS createdAt FROM messages m
      JOIN threads t ON m.thread_id=t.id WHERE t.bot_id=? ORDER BY m.rowid
    `).all(id)
  }

  addMessage(id, content) {
    this.getBot(id)
    return appendMessage(this.db, id, content)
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

  engineSessionId(id, engine, cwd) {
    const key = sessionKey(id, engine, cwd)
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value
  }

  saveReply(id, content, { engine, cwd, engineSessionId }) {
    this.getBot(id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const message = appendMessage(this.db, id, content, 'assistant')
      if (engineSessionId) {
        const key = sessionKey(id, engine, cwd)
        this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key, engineSessionId)
      }
      this.db.exec('COMMIT')
      return message
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

export function compileBotContext({ dataDir, botId, query, store: existing, fallbackTerms = [] }) {
  const store = existing ?? new Store(dataDir)
  try {
    const { mountedSkills } = store.getBot(botId)
    const matches = store.memories(botId, query)
    if (!matches.length) {
      for (const term of fallbackTerms) {
        matches.push(...search(store.db, botId, term))
        if (matches.length >= 8) break
      }
    }
    const notes = [...new Set(matches.map(row => row.content))].slice(0, 8)
    const skills = store.skills(botId).filter(skill => mountedSkills.includes(skill.name))
      .map(skill => `skills/${skill.name}/SKILL.md — ${skill.summary}`)
    return [
      '## 全局用户档案\n' + store.userProfile(), '## 人设\n' + store.soul(botId),
      '## 私有记忆\n' + notes.join('\n\n'), '## 专属技能\n' + skills.join('\n')
    ].join('\n\n')
  } finally {
    if (!existing) store.close()
  }
}
