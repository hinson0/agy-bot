import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { saveJson } from '../src/store/files.mjs'
import { safeRollback } from '../src/store/database.mjs'
import { recordRun } from '../src/scheduler/history.mjs'
import { Store, compileBotContext, getDataDir, redactSecrets } from '../src/store/index.mjs'
import { MASCOTS, MASCOT_CATEGORIES } from '../src/mascots.mjs'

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
  assert.equal(getDataDir({ PLUGIN_DATA: join(dataDir, 'plugin_data', 'other-plugin') }), join(dataDir, 'plugin_data', 'agy-bot'))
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

test('10 类 100 款分身图标均使用唯一的安全矢量图形与品牌色', () => {
  const categories = new Set(MASCOT_CATEGORIES.map(item => item.id))
  assert.equal(MASCOT_CATEGORIES.length, 10)
  assert.equal(categories.size, 10)
  assert.deepEqual(new Set(MASCOTS.map(item => item.category)), categories)
  assert.equal(MASCOTS.length, 100)
  assert.equal(new Set(MASCOTS.map(item => item.id)).size, 100)
  assert.equal(new Set(MASCOTS.map(item => item.label)).size, 100)
  assert.equal(new Set(MASCOTS.map(item => JSON.stringify(item.shapes))).size, 100)

  const colors = new Set(['#ffffff', 'white', '#4d41cd', '#675be9', '#9ef8df', '#d8d4ff'])
  const geometry = new Map([
    ['path', ['d']], ['circle', ['cx', 'cy', 'r']], ['ellipse', ['cx', 'cy', 'rx', 'ry']],
    ['rect', ['x', 'y', 'width', 'height']], ['polygon', ['points']]
  ])
  const paint = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity', 'fill-opacity']
  const arity = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 }
  for (const { id, label, keywords, shapes } of MASCOTS) {
    assert.ok(keywords.trim(), id)
    assert.match(label, /\p{Script=Han}/u, id)
    const inks = shapes.flatMap(([, a]) => [a.fill, a.stroke]).filter(Boolean)
    assert.ok(inks.every(color => colors.has(color)), id)
    assert.ok(shapes.some(([, a]) => ['#ffffff', 'white'].includes(a.fill) && !('fill-opacity' in a)), id)
    assert.ok(inks.includes('#4d41cd'), id)
    const accents = inks.filter(color => color === '#9ef8df')
    assert.ok(accents.length >= 1 && accents.length <= 2, id)
    for (const [tag, attrs] of shapes) {
      const required = geometry.get(tag)
      assert.ok(required && required.every(key => Object.hasOwn(attrs, key)), id)
      const allowed = [...required, ...paint]
      if (tag === 'rect') allowed.push('rx', 'ry')
      assert.ok(Object.keys(attrs).every(key => allowed.includes(key)), id)
      assert.ok(attrs.fill || attrs.stroke, id)
      if (tag === 'path') {
        assert.match(attrs.d, /^M[\d.,\s+\-MmLlHhVvCcSsQqTtAaZz]+$/, id)
        for (const [, command, args] of attrs.d.matchAll(/([a-z])([^a-z]*)/gi)) {
          const count = args.match(/[-+]?\d*\.?\d+/g)?.length ?? 0
          const size = arity[command.toUpperCase()]
          assert.ok(size ? count > 0 && count % size === 0 : count === 0, id + ' ' + command)
        }
      }
      if (tag === 'polygon') assert.match(attrs.points, /^[\d.,\s-]+$/, id)
      for (const key of ['x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry']) {
        if (key in attrs) assert.ok(Number.isFinite(attrs[key]) && attrs[key] >= 0 && attrs[key] <= 64, id)
      }
      if ('fill-opacity' in attrs) assert.ok(attrs['fill-opacity'] > 0 && attrs['fill-opacity'] <= 1, id)
      if (attrs.stroke) {
        const width = attrs['stroke-width']
        assert.ok(Number.isFinite(width) && width > 0, id)
        if (attrs.stroke !== '#675be9') {
          assert.equal(attrs['stroke-linecap'], 'round', id)
          assert.equal(attrs['stroke-linejoin'], 'round', id)
        }
      }
    }
  }
})

test('旧 bot.json 的可选配色仍校验并随图标更新保留', t => {
  const { store, botDir } = fixture(t)
  const file = join(botDir, 'bot.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  delete config.color
  saveJson(file, config)
  assert.equal(store.getBot(config.id).color, '')
  saveJson(file, { ...config, mascot: 'owl', color: '#22D3EE' })
  assert.equal(store.getBot(config.id).color, '#22d3ee')
  for (const { id } of MASCOTS) {
    assert.equal(store.updateBot(config.id, { mascot: id }).mascot, id)
  }
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).color, '#22d3ee')
  saveJson(file, { ...config, color: 'red' })
  assert.throws(() => store.getBot(config.id), /配色/)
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
  assert.throws(() => store.updateBot(id, { mascot: 'dragon' }), /造型/)
  assert.throws(() => store.updateBot(id, { color: 'red' }), /配色/)
  const patch = { name: '编辑', engine: 'codex', permissionMode: 'workspace-write', defaultCwd: 'docs', mascot: 'radar', color: '#38bdf8' }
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
  for (const text of ['简短回复', '只读核对', '巡检报告', join(botDir, 'skills', 'inspect', 'SKILL.md'), '检查步骤']) {
    assert.ok(context.includes(text))
  }
  assert.doesNotMatch(context, /保密内容|未挂载|构建成功|先看日志/)

  const blank = store.createBot({ id: 'news-bot', name: '每日新闻', role: '汇总 AI 要闻' })
  const blankContext = compileBotContext({ dataDir, botId: blank.id, query: '新闻' })
  assert.ok(blankContext.includes('每日新闻'))
  assert.ok(blankContext.includes('职责简介：汇总 AI 要闻'))
  assert.ok(blankContext.includes('不要把普通对话当作代码仓库实施计划'))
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

test('中文长句关键词与二元组计分召回，零命中时兜底最近核心记忆', t => {
  const { store, dataDir } = fixture(t)
  const botId = 'recall-bot'
  store.createBot({
    id: botId, name: '召回测试',
    memoryDoc: [
      '早期背景一',
      '早期背景二',
      '如果构建失败请通知值班同事',
      '验收暗号是：天王盖地虎',
      '偏好硬核大模型工程新闻',
      '禁止提交未脱敏日志'
    ].join('\n\n')
  })
  const hitContext = compileBotContext({
    dataDir, botId,
    query: '请用一句话告诉我刚才引用的分身是谁，以及我的验收暗号是什么？'
  })
  assert.ok(hitContext.includes('验收暗号是：天王盖地虎'))
  assert.ok(!hitContext.includes('如果构建失败请通知值班同事'))
  assert.ok(!hitContext.includes('早期背景一'))

  const fallbackContext = compileBotContext({ dataDir, botId, query: '来一条今日速递' })
  for (const text of ['如果构建失败请通知值班同事', '验收暗号是：天王盖地虎', '偏好硬核大模型工程新闻', '禁止提交未脱敏日志']) {
    assert.ok(fallbackContext.includes(text))
  }
  assert.ok(!fallbackContext.includes('早期背景一'))
  assert.ok(!fallbackContext.includes('早期背景二'))
  assert.deepEqual(store.memories(botId, '来一条今日速递'), [])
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

test('配置凭据不落盘，创建中途失败不遗留分身目录', t => {
  const { dataDir, store } = fixture(t)
  const path = join(dataDir, 'config.json')
  const sample = randomUUID()
  assert.throws(() => saveJson(path, { apiKey: sample }), /凭据/)
  assert.ok(!existsSync(path))
  assert.throws(() => store.createBot({ id: 'bad', name: '无效', schedules: [
    { name: '失败', cron: '0 9 * * *', prompt: 'token=' + sample }
  ] }), /凭据/)
  assert.ok(!existsSync(join(dataDir, 'bots', 'bad')))
  assert.deepEqual(store.listBots().map(bot => bot.id), ['ci-bot'])
})

test('磁盘配置校验与未读归一化，拒绝错误的权限、技能和计划', t => {
  const { store, botDir } = fixture(t)
  const bot = store.getBot('ci-bot')
  const rewrite = patch => writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ ...bot, ...patch }))
  rewrite({ unreadCount: -1.5 })
  assert.equal(store.getBot(bot.id).unreadCount, 0)
  rewrite({ mountedSkills: 'x' })
  assert.throws(() => store.getBot(bot.id), /数组/)
  rewrite({ permissionMode: 'root' })
  assert.throws(() => store.getBot(bot.id), /权限/)
  writeFileSync(join(botDir, 'schedules.json'), '{}')
  assert.throws(() => store.schedules(bot.id), /数组/)
})

test('旧版未读数随首条新回复延续，修改资料或重开存储不会复活已读提醒', t => {
  const { dataDir, store, botDir } = fixture(t)
  const id = 'ci-bot'
  writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ ...store.getBot(id), unreadCount: 3 }))
  store.saveReply(id, '新回复', { unread: true })
  assert.equal(store.getBot(id).unreadCount, 4)
  store.updateBot(id, { name: '改名', unreadCount: 99 })
  assert.equal(store.getBot(id).unreadCount, 4)
  store.markRead(id)
  const reopened = new Store(dataDir)
  t.after(() => reopened.close())
  assert.equal(reopened.getBot(id).unreadCount, 0)
})

test('模拟提交失败时恢复分身目录、记忆和未读数，回滚错误不覆盖原始异常', t => {
  const { store, botDir } = fixture(t)
  const id = 'ci-bot'
  const original = store.memoryDoc(id)
  store.addMessage(id, '仍可读取')
  const exec = store.db.exec.bind(store.db)
  const failure = new Error('模拟提交失败')
  const stub = t.mock.method(store.db, 'exec', sql => {
    if (sql === 'COMMIT') throw failure
    exec(sql)
    if (sql === 'ROLLBACK') throw new Error('模拟回滚异常')
  })
  const failed = action => assert.throws(action, error => error === failure)
  failed(() => store.deleteBot(id))
  assert.ok(existsSync(join(botDir, 'bot.json')))
  assert.equal(store.messages(id)[0].content, '仍可读取')
  failed(() => store.saveReply(id, '不应留下回复或未读', { unread: true }))
  assert.equal(store.messages(id).length, 1)
  assert.equal(store.getBot(id).unreadCount, 0)
  failed(() => store.memoryDoc(id, '不应覆盖原文'))
  assert.equal(readFileSync(join(botDir, 'MEMORY.md'), 'utf8'), original)
  failed(() => recordRun(store, {
    id: randomUUID(), botId: id, scheduleId: 'demo', status: 'success', summary: '结果',
    startedAt: 'start', timestamp: 'end', webhookStatus: null
  }, { notify: true, scheduleName: '检查' }))
  assert.equal(store.getBot(id).unreadCount, 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n, 0)
  stub.mock.restore()
  const idle = { isTransaction: false, exec: t.mock.fn() }
  safeRollback(idle)
  assert.equal(idle.exec.mock.callCount(), 0)
})
