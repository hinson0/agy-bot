import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, compileBotContext, getDataDir, redactSecrets } from '../src/store/index.mjs'

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-store-'))
  const store = new Store(getDataDir({ PLUGIN_DATA: dataDir }))
  t.after(() => {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { dataDir, store, botDir: join(dataDir, 'bots', 'ci-bot') }
}

test('数据根、全局用户档案、种子与首次初始化', t => {
  const { store, dataDir, botDir } = fixture(t)
  assert.equal(getDataDir({}), join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-bot'))
  assert.equal(readFileSync(join(dataDir, 'USER.md'), 'utf8'), '')
  assert.equal(store.userProfile('用中文'), '用中文')
  const [seed] = store.listBots()
  assert.equal(seed.name, '巡检助手')
  assert.equal(seed.engine, 'agy')
  assert.equal(seed.permissionMode, 'read-only')
  for (const name of ['bot.json', 'SOUL.md', 'MEMORY.md', 'skills', 'schedules.json']) {
    assert.ok(existsSync(join(botDir, name)))
  }
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000)
  store.deleteBot('ci-bot')
  const reopened = new Store(dataDir)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.listBots(), [])
  assert.equal(reopened.userProfile(), '用中文')
})

test('分身 CRUD 只接收安全字段，拒绝路径穿越与软链接', t => {
  const { store, dataDir, botDir } = fixture(t)
  for (const id of ['.', '..', '../user', 'a/b', 'a\\b', '%2e%2e', '', null, 'a'.repeat(65)]) {
    assert.throws(() => store.createBot({ id, name: '无效' }), /标识/)
    assert.throws(() => store.getBot(id), /标识/)
    assert.throws(() => store.createSkill('ci-bot', { name: id, content: '内容' }), /标识/)
  }
  symlinkSync(dataDir, join(botDir, 'skills', 'outside'), 'dir')
  assert.throws(() => store.createSkill('ci-bot', { name: 'outside', content: '内容' }), /符号链接/)
  assert.ok(!existsSync(join(dataDir, 'SKILL.md')))
  const id = 'writer'
  const bot = store.createBot({ id, name: '写作', extra: true })
  assert.equal(bot.extra, undefined)
  assert.throws(() => store.createBot(bot), /已存在/)
  assert.throws(() => store.updateBot(id, { permissionMode: 'admin' }), /权限/)
  assert.throws(() => store.updateBot(id, { id: 'ci-bot' }), /标识/)
  const patch = { name: '编辑', engine: 'codex', permissionMode: 'workspace-write', defaultCwd: 'docs' }
  const updated = store.updateBot(id, patch)
  assert.deepEqual(store.getBot(id), { ...bot, ...patch, updatedAt: updated.updatedAt })
  store.addMemory(id, '独立的笔记')
  store.addMessage(id, '旧消息')
  store.deleteBot(id)
  assert.throws(() => store.getBot(id), /不存在/)
  store.createBot(bot)
  assert.deepEqual(store.messages(id), [])
  assert.deepEqual(store.memories(id), [])
})

test('人设、技能、计划与上下文隔离', t => {
  const { store, dataDir, botDir } = fixture(t)
  const botId = 'ci-bot'
  store.createBot({ id: 'other', name: '其他', memoryDoc: '巡检保密内容' })
  store.userProfile('简短回复')
  store.soul(botId, '只读核对')
  assert.equal(readFileSync(join(botDir, 'SOUL.md'), 'utf8'), '只读核对')
  store.createSkill(botId, { name: 'inspect', content: '# 检查步骤\n先看日志' })
  store.createSkill(botId, { name: 'idle', content: '未挂载' })
  assert.equal(readFileSync(join(botDir, 'skills', 'inspect', 'SKILL.md'), 'utf8'), '# 检查步骤\n先看日志')
  assert.throws(() => store.updateBot(botId, { mountedSkills: ['unknown'] }))
  store.updateBot(botId, { mountedSkills: ['inspect'] })
  const plan = { id: 'daily', name: '日检', enabled: true, cron: '0 9 * * *', timezone: 'Asia/Shanghai',
    precheck: 'echo ok', skill: 'inspect', prompt: '检查', webhookUrl: '' }
  store.schedules(botId, [plan])
  assert.deepEqual(store.schedules(botId), [plan])
  assert.throws(() => store.schedules(botId, [plan, plan]))
  const context = compileBotContext({ dataDir, botId, query: '巡检' })
  for (const text of ['简短回复', '只读核对', '巡检报告', 'skills/inspect/SKILL.md', '检查步骤']) {
    assert.ok(context.includes(text))
  }
  assert.doesNotMatch(context, /保密内容|未挂载|构建成功|先看日志/)
})

test('FTS5 召回、中文子串、通配符转义、外部编辑与重复段落删除', t => {
  const { store, botDir } = fixture(t)
  const id = 'ci-bot'
  store.memoryDoc(id, 'Café build\n\n查询中文子串\n\n25%_done')
  assert.equal(store.memories(id, 'cafe')[0].content, 'Café build')
  assert.equal(store.memories(id, '中文')[0].content, '查询中文子串')
  assert.equal(store.memories(id, '%_').length, 1)
  assert.deepEqual(store.memories(id, '" OR *'), [])
  const first = store.addMemory(id, '相同内容')
  const second = store.addMemory(id, '相同内容')
  store.deleteMemory(id, first.id)
  assert.equal(store.memories(id, '相同')[0].id, second.id)
  const file = join(botDir, 'MEMORY.md')
  assert.equal(readFileSync(file, 'utf8').split('相同内容').length, 2)
  writeFileSync(file, '手动编辑后的记忆')
  assert.equal(store.memories(id, '编辑').length, 1)
  assert.equal(store.memories(id, 'build').length, 0)
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH 'build'").get().n, 0)
})

test('私钥、令牌和常见凭据在写入原件、索引和消息前遮蔽', t => {
  const { store, botDir } = fixture(t)
  const sample = randomUUID()
  const lines = ['api_key=' + sample, 'OPENAI_API_KEY = "' + sample + '"', 'access_token: ' + sample,
    'Authorization: Bearer ' + sample, 'sk-' + sample, 'ghp_' + sample,
    ['-----BEGIN PRIVATE KEY-----', sample, '-----END PRIVATE KEY-----'].join('\n')]
  for (const line of lines) assert.ok(!redactSecrets(line).includes(sample))
  const content = lines.join('\n')
  store.addMemory('ci-bot', content)
  store.addMessage('ci-bot', content)
  assert.ok(!readFileSync(join(botDir, 'MEMORY.md'), 'utf8').includes(sample))
  assert.equal(store.memories('ci-bot', sample).length, 0)
  assert.ok(!store.messages('ci-bot')[0].content.includes(sample))
})
