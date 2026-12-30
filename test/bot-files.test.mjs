import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkbench } from '../src/workbench/index.mjs'
import { createPanelServer } from '../src/server/index.mjs'

const id = 'ci-bot'
const text = path => readFileSync(path, 'utf8')
const limit = 512 * 1024

function fixture(t, ports) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-files-')))
  const dataDir = join(dir, 'data')
  const syncRoot = join(dir, 'plugin')
  const wb = createWorkbench({ dataDir, syncRoot, ports })
  const home = join(dataDir, 'bots', id)
  const workspace = join(dir, 'project')
  mkdirSync(workspace)
  t.after(async () => {
    await wb.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, home, workspace, wb, dataDir, syncRoot }
}

test('目录按层加载，只展示本分身和已挂载的外部目录，过滤锁、临时文件及重型目录', t => {
  const { wb, home, workspace } = fixture(t)
  wb.createSkill(id, { name: 'check', content: '# 检查' })
  for (const name of ['.git', 'node_modules', 'src']) mkdirSync(join(workspace, name))
  for (const name of ['worker.lock', '.lock', '草稿.tmp']) writeFileSync(join(home, name), '临时')
  writeFileSync(join(workspace, 'src', '记录.md'), '示例')
  const roots = () => wb.listFiles(id).roots
  assert.deepEqual(roots().map(node => node.root), ['home'])
  const names = roots()[0].children.map(node => node.name)
  for (const name of ['bot.json', 'SOUL.md', 'MEMORY.md', 'memory', 'skills', 'schedules.json', 'workspace']) {
    assert.ok(names.includes(name), name)
  }
  assert.ok(!names.some(name => /lock|tmp/.test(name)))
  assert.equal(wb.listFiles(id, 'home', 'skills/check').children[0].path, 'skills/check/SKILL.md')
  wb.updateBot(id, { defaultCwd: workspace })
  assert.deepEqual(roots().map(node => node.root), ['home', 'workspace'])
  assert.deepEqual(roots()[1].children, [{ name: 'src', path: 'src', type: 'directory' }])
  assert.deepEqual(wb.listFiles(id, 'workspace', 'src').children, [{ name: '记录.md', path: 'src/记录.md', type: 'file' }])
  wb.updateBot(id, { defaultCwd: join(workspace, 'missing') })
  assert.deepEqual(roots().map(node => node.root), ['home'])
  assert.throws(() => wb.listFiles(id, 'workspace'), /未挂载|不存在/)
})

test('按根读写既有文本，原子替换保留执行权限，拒绝旧版本覆盖或跨目录误写', t => {
  const { wb, home, workspace, dir } = fixture(t)
  wb.updateBot(id, { defaultCwd: workspace })
  const target = join(workspace, '脚本.sh')
  writeFileSync(target, '旧内容', { mode: 0o700 })
  const inode = statSync(target).ino
  const opened = wb.readFile(id, 'workspace', '脚本.sh')
  assert.equal(opened.content, '旧内容')
  const saved = wb.writeFile(id, 'workspace', '脚本.sh', '新内容\n', opened.revision)
  assert.equal(saved.content, '新内容\n')
  assert.equal(text(target), saved.content)
  assert.notEqual(statSync(target).ino, inode)
  assert.equal(statSync(target).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(workspace), ['脚本.sh'])
  assert.throws(() => wb.writeFile(id, 'workspace', '脚本.sh', '旧窗口', opened.revision), { status: 409 })
  const other = join(dir, 'other')
  mkdirSync(other)
  writeFileSync(join(other, '脚本.sh'), saved.content)
  wb.updateBot(id, { defaultCwd: other })
  assert.throws(() => wb.writeFile(id, 'workspace', '脚本.sh', '旧目录', saved.revision), { status: 409 })
  writeFileSync(join(home, 'memory', '备注.md'), '内容')
  wb.writeFile(id, 'home', 'memory/备注.md', '')
  assert.equal(text(join(home, 'memory', '备注.md')), '')
  assert.throws(() => wb.writeFile(id, 'home', '不存在.md', '不创建'), { status: 404 })
})

test('路径边界覆盖越界、绝对路径、受保护目录以及根、父目录与叶节点软链接', t => {
  const { dir, home, workspace, wb, dataDir } = fixture(t)
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  const target = join(outside, '真文件')
  writeFileSync(target, '保持原样')
  symlinkSync(outside, join(home, 'link'), 'dir')
  symlinkSync(target, join(workspace, 'leaf'))
  linkSync(target, join(workspace, 'hard'))
  symlinkSync(outside, join(workspace, 'parent'), 'dir')
  symlinkSync(dir, join(dir, 'ancestor'), 'dir')
  wb.updateBot(id, { defaultCwd: workspace })
  assert.deepEqual(wb.listFiles(id, 'workspace').children, [])
  const deny = (root, path) => {
    for (const action of [() => wb.readFile(id, root, path), () => wb.writeFile(id, root, path, '越界')]) {
      assert.throws(action, error => [400, 403, 404].includes(error.status) && !error.message.includes(dir))
    }
  }
  for (const path of ['../bot.json', 'memory/../../SOUL.md', '/etc/hosts', 'C:\\dir\\x', 'a\\..\\b',
    'a\0b', 'a//b', 'link/真文件', '.git/config', 'node_modules/x', 'worker.lock', '.env', '']) deny('home', path)
  deny('other', 'SOUL.md')
  deny('workspace', 'leaf')
  deny('workspace', 'hard')
  deny('workspace', 'parent/真文件')
  assert.throws(() => wb.listFiles(id, 'home', 'link'), /符号链接/)
  for (const defaultCwd of ['', '.', '/', home, dataDir, dir, homedir(), join(workspace, 'parent'), join(dir, 'ancestor', 'outside')]) {
    wb.updateBot(id, { defaultCwd })
    assert.equal(wb.listFiles(id).roots.length, 1)
    deny('workspace', '真文件')
  }
  assert.equal(text(target), '保持原样')
})

test('文件与写入内容均限制 512 KB，拒绝非法 UTF-8、控制字符和二进制覆盖', t => {
  const { home, wb } = fixture(t)
  const target = join(home, 'workspace', 'sample')
  const read = () => wb.readFile(id, 'home', 'workspace/sample')
  const write = content => wb.writeFile(id, 'home', 'workspace/sample', content)
  for (const bytes of [Buffer.from([0, 65]), Buffer.from([0xff, 0xfd]), Buffer.from([65, 2, 4]), Buffer.alloc(limit + 1, 65)]) {
    writeFileSync(target, bytes)
    const status = bytes.length > limit ? 413 : 415
    assert.throws(read, { status })
    assert.throws(() => write('不能覆盖'), { status })
    assert.deepEqual(readFileSync(target), bytes)
  }
  writeFileSync(target, '保留')
  assert.throws(() => write('这是\0二进制'), { status: 415 })
  assert.throws(() => write('\ud800'), { status: 415 })
  assert.throws(() => write('字'.repeat(Math.ceil(limit / 3))), { status: 413 })
  assert.equal(text(target), '保留')
  assert.equal(write('a'.repeat(limit)).content.length, limit)
})

test('超宽目录截断，限制最大层级，不进行深层递归扫描', t => {
  const { wb, workspace } = fixture(t)
  wb.updateBot(id, { defaultCwd: workspace })
  const long = Array(25).fill('d').join('/')
  mkdirSync(join(workspace, long), { recursive: true })
  for (let i = 0; i < 520; i++) writeFileSync(join(workspace, String(i)), '')
  const tree = wb.listFiles(id, 'workspace')
  assert.equal(tree.truncated, true)
  assert.equal(tree.children.length, 512)
  assert.throws(() => wb.listFiles(id, 'workspace', long), { status: 403 })
})

test('人设与记忆只在 home 根触发联动，脱敏后同步子代理并立即替换全文索引', t => {
  const { wb, home, workspace, syncRoot, dataDir } = fixture(t)
  const secret = randomUUID()
  const agent = join(syncRoot, 'agents', 'bot-ci-bot.md')
  const rules = join(syncRoot, 'rules')
  const rule = join(rules, readdirSync(rules)[0])
  rmSync(rule)
  const soul = wb.writeFile(id, 'home', 'SOUL.md', '只做审查 token=' + secret)
  assert.equal(soul.sync.ok, true)
  assert.ok(text(rule).includes('ci-bot'))
  assert.ok(text(agent).includes('只做审查'))
  assert.equal(text(join(home, 'SOUL.md')), '只做审查 token=[REDACTED]')
  const memory = wb.writeFile(id, 'home', 'MEMORY.md', '新段落 archiveword\n\napi_key=' + secret)
  assert.ok(!memory.content.includes(secret))
  assert.equal(text(join(home, 'MEMORY.md')), memory.content)
  const db = new DatabaseSync(join(dataDir, 'memory.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const matches = term => db.prepare('SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?').get(term).n
  assert.equal(matches('archiveword'), 1)
  wb.writeFile(id, 'home', 'MEMORY.md', '替换后 revisedword')
  assert.equal(matches('archiveword'), 0)
  assert.equal(matches('revisedword'), 1)
  wb.updateBot(id, { defaultCwd: workspace })
  writeFileSync(join(workspace, 'MEMORY.md'), '无关')
  wb.writeFile(id, 'workspace', 'MEMORY.md', '外部文档')
  assert.equal(wb.listMemories(id, '外部文档').length, 0)
})

test('配置必须先通过合法性和脱敏校验，变更后更新规则与子代理权限', t => {
  const { wb, home, syncRoot } = fixture(t)
  const target = join(home, 'bot.json')
  const original = text(target)
  const save = content => wb.writeFile(id, 'home', 'bot.json', content)
  assert.throws(() => wb.writeFile(id, 'home', 'BOT.JSON', '{}'), error => [403, 404].includes(error.status))
  assert.equal(text(target), original)
  for (const content of ['{', '[]', 'null', '{}', '{"id":"other"}', '{"name":"  "}', '{"permissionMode":"admin"}',
    '{"mountedSkills":["missing"]}', '{"name":"编辑","extra":true}', '{"apiKey":"不得保存"}']) {
    assert.throws(() => save(content), { status: 400 })
    assert.equal(text(target), original)
  }
  for (const patch of [{ unreadCount: 100 }, { createdAt: '昨天' }, { updatedAt: '今天' }]) {
    assert.throws(() => save(JSON.stringify({ ...JSON.parse(original), ...patch })), { status: 400, message: /只读/ })
    assert.equal(text(target), original)
  }
  const saved = save(JSON.stringify({ ...JSON.parse(original), name: '验证分身', permissionMode: 'workspace-write' }))
  assert.equal(saved.sync.ok, true)
  assert.equal(text(target), saved.content)
  assert.equal(wb.getBot(id).name, '验证分身')
  assert.match(text(join(syncRoot, 'agents', 'bot-ci-bot.md')), /commandExecutionPolicy: sandbox/)
  const rules = join(syncRoot, 'rules')
  assert.ok(readdirSync(rules).some(file => text(join(rules, file)).includes('验证分身')))
})

test('巡检文件沿用计划校验，保存后下次调度直接使用新计划', async t => {
  const calls = []
  const { wb, home } = fixture(t, {
    routineIo: { now: () => Date.parse('2026-12-30T09:00:00Z') },
    drivers: [{ id: 'agy', probe() {}, listModels() {}, abortTurn() {},
      runTurn({ prompt }) { calls.push(prompt); return { text: '已执行' } } }]
  })
  const save = content => wb.writeFile(id, 'home', 'schedules.json', content)
  const plan = { id: 'daily', name: '日检', enabled: true, cron: '0 9 * * *', timezone: 'UTC', prompt: '新任务' }
  const original = text(join(home, 'schedules.json'))
  for (const content of ['[', '{}', JSON.stringify([plan, plan]), JSON.stringify([{ ...plan, cron: '无效' }]),
    JSON.stringify([{ ...plan, prompt: 'token=' + randomUUID() }])]) {
    assert.throws(() => save(content), { status: 400 })
    assert.equal(text(join(home, 'schedules.json')), original)
  }
  const saved = save(JSON.stringify([plan]))
  assert.deepEqual(JSON.parse(saved.content), wb.schedules(id).schedules)
  await wb.tick()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /新任务/)
})

for (const hosted of [true, false]) {
  test((hosted ? '宿主' : '独立') + '文件 HTTP 接口校验会话、令牌和跨站请求，明文边界在路由层保持一致', async t => {
    const { dir, dataDir, wb, home } = fixture(t)
    const env = { PLUGIN_DATA: dataDir, PLUGIN_ROOT: join(dir, 'plugin') }
    const token = randomUUID()
    if (hosted) env.ANTIGRAVITY_SIDECAR_UI_TOKEN = token
    const server = createPanelServer(env, { workbench: wb })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => server.close(resolve)))
    const origin = 'http://127.0.0.1:' + server.address().port
    const host = { 'X-Sidecar-Token': token }
    const local = { 'X-Agy-Bot-Local-Token': JSON.parse(text(join(dataDir, 'runtime.json'))).token }
    const page = await fetch(origin + '/sidebar')
    const Cookie = page.headers.get('set-cookie').split(';')[0]
    const session = { Cookie, 'X-Agy-Bot-Csrf': (await page.text()).match(/name="agy-bot-csrf" content="([^"]+)"/)[1] }
    const file = '/file?root=home&path=SOUL.md'
    const request = (suffix, headers, content, revision) => fetch(origin + '/api/bots/' + id + suffix, {
      method: content === undefined ? 'GET' : 'PUT', headers, body: content === undefined ? undefined : JSON.stringify({ content, revision })
    })
    for (const suffix of ['/files', file]) {
      assert.equal((await request(suffix, {})).status, 401)
      assert.equal((await request(suffix, { ...session, Origin: 'https://example.org' })).status, 403)
      assert.equal((await request(suffix, host)).status, hosted ? 200 : 401)
      assert.equal((await request(suffix, { Cookie })).status, 200)
    }
    assert.equal((await request(file, { Cookie }, '拦截')).status, 401)
    assert.equal((await request(file, { ...session, Origin: 'https://example.org' }, '拦截')).status, 403)
    const tree = await (await request('/files', local)).json()
    assert.equal(tree.roots[0].root, 'home')
    for (const headers of [session, local, ...(hosted ? [host] : [])]) {
      const saved = await request(file, headers, '已保存')
      assert.equal(saved.status, 200)
      assert.equal(saved.headers.get('cache-control'), 'no-store, max-age=0')
      assert.equal((await saved.json()).content, '已保存')
    }
    const { revision } = await (await request(file, session)).json()
    assert.equal((await request(file, session, '已保存', revision)).status, 200)
    assert.equal((await request(file, session, '不能写', revision)).status, 409)
    for (const invalid of [42, {}, null]) {
      assert.equal((await request(file, session, '不能写', invalid)).status, 400)
      assert.throws(() => wb.writeFile(id, 'home', 'SOUL.md', '不能写', invalid), { status: 400 })
    }
    const escaped = await request('/file?root=home&path=..%2F..%2FUSER.md', session, '越界')
    assert.equal(escaped.status, 403)
    assert.ok(!(await escaped.text()).includes(dir))
    assert.equal((await request(file, session, 'a'.repeat(limit + 1))).status, 413)
    assert.equal((await request(file, local, 'x\0y')).status, 415)
    assert.equal(text(join(home, 'SOUL.md')), '已保存')
  })
}

test('配置读取和格式化后的最终文件也受体积限制，失败不改原件', t => {
  const { wb, home } = fixture(t)
  const config = join(home, 'bot.json')
  const plans = join(home, 'schedules.json')
  const original = text(plans)
  const compact = JSON.stringify(Array.from({ length: 2400 }, (_, i) => ({ id: 'job-' + i, cron: '0 9 * * *', name: '测试' })))
  assert.ok(Buffer.byteLength(compact) < limit)
  assert.throws(() => wb.writeFile(id, 'home', 'schedules.json', compact), { status: 413 })
  assert.equal(text(plans), original)
  writeFileSync(config, 'a'.repeat(limit + 1))
  assert.throws(() => wb.readFile(id, 'home', 'bot.json'), { status: 413 })
})

test('普通文件读取拒绝凭据，写入时不覆盖或泄露原文', t => {
  const { wb, workspace } = fixture(t)
  wb.updateBot(id, { defaultCwd: workspace })
  const target = join(workspace, 'notes.txt')
  const marker = randomUUID()
  writeFileSync(target, 'token=' + marker)
  assert.throws(() => wb.readFile(id, 'workspace', 'notes.txt'), error =>
    error.status === 403 && !error.message.includes(marker))
  writeFileSync(target, '原文')
  assert.throws(() => wb.writeFile(id, 'workspace', 'notes.txt', 'password=' + marker), error =>
    error.status === 400 && !error.message.includes(marker))
  assert.equal(text(target), '原文')
})
