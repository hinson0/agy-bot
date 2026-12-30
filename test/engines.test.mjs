import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store/index.mjs'
import { cliDriver, createEngineRuntime } from '../src/engines/index.mjs'
import { createPanelServer } from '../src/server/index.mjs'
import { createWorkbench } from '../src/workbench/index.mjs'
import { internalMarker } from '../src/host-sync/internal.mjs'

// 桩只记录隔离目录内的合成输入与参数，绝不转发到真实引擎。
const stub = `#!/usr/bin/env node
import { basename, join } from 'node:path'
import { writeFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const id = basename(process.argv[1])
const send = data => console.log(JSON.stringify(data))
if (args[0] === '--version') {
  if (process.env.SLOW) await new Promise(resolve => setTimeout(resolve, 60000))
  console.log(id + ' 1.2.3')
} else if (args[0] === 'login') {
  if (process.env.LOGGED_OUT) process.exit(1)
} else if (args[0] === 'debug') {
  if (process.env.NO_MODELS) process.exit(1)
  send({ models: [{ slug: 'model-a' }] })
} else {
  const input = readFileSync(0, 'utf8').trim()
  const record = { cwd: process.cwd(), args, input, pid: process.pid,
    internal: process.env.AGY_BOT_INTERNAL,
    leaked: Boolean(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.ANTIGRAVITY_LS_ADDRESS) }
  writeFileSync(join(process.env.TEST_DIR, id + '.json'), JSON.stringify(record))
  const agy = id === 'agy.mjs'
  if (process.env.FAIL) {
    console.error('x'.repeat(2500))
    console.error('诊断 token=' + process.env.FAIL)
    process.exit(2)
  }
  if (process.env.PLAIN) {
    process.stdout.write('纯文本')
    process.exit(0)
  }
  if (process.env.FINAL_ONLY) {
    if (agy) send({conversation_id:'one',response:'完整回复'})
    else send({type:'item.completed',item:{type:'agent_message',text:'完整回复'}})
    process.exit(0)
  }
  if (process.env.STRUCTURED_ERROR) {
    send({ event: 'result', result: { status: 'ERROR', error: process.env.STRUCTURED_ERROR } })
    process.exit(0)
  }
  const wait = input.includes('等待')
  if (wait) process.on('SIGTERM', () => {})
  if (agy) {
    send({event:'init', conversation_id:'agy-session'})
    send({event:'assistant', message:{content:[null,{type:'text',text:42}]}})
    send({event:'step_update', step_update:{step_type:'tool',text_delta:'内部输出'}})
    send({event:'step_update', step_update:{step_type:'agent_response',text_delta:'你'}})
  } else {
    send({type:'thread.started', thread_id:'codex-session'})
    send({type:'item.completed',item:{type:'command_execution',text:'内部输出'}})
    send({type:'agent_message.delta',delta:'你'})
  }
  await new Promise(resolve => setTimeout(resolve, wait ? 60000 : 15))
  if (agy) {
    send({event:'step_update', step_update:{step_type:'agent_response',text_delta:'好'}})
    send({event:'result', result:{status:'SUCCESS',response:'你好',conversation_id:{}}})
  } else {
    send({type:'delta', delta:{text:'好'}})
    send({type:'item.completed',item:{type:'agent_message',text:'你好'}})
    send({type:'turn.completed'})
  }
}
`

function fixture(t, runtimeOptions) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-engines-')))
  const env = {
    TEST_DIR: dir, PLUGIN_DATA: dir, PLUGIN_ROOT: join(dir, 'plugin'),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: randomUUID(), ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:9999'
  }
  for (const id of ['agy', 'codex', 'demo']) {
    const path = join(dir, id + '.mjs')
    writeFileSync(path, stub, { mode: 0o700 })
    env[id.toUpperCase() + '_BIN'] = path
  }
  const store = new Store(dir)
  const runtime = createEngineRuntime(runtimeOptions)
  const bot = store.updateBot('ci-bot', { defaultCwd: dir, model: 'model-a', effort: 'high' })
  store.userProfile('喜欢短句')
  store.createSkill(bot.id, { name: 'inspect', content: '# 仔细核对' })
  store.updateBot(bot.id, { mountedSkills: ['inspect'] })
  t.after(async () => {
    await runtime.abortAll()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, env, store, runtime, bot, record: id => JSON.parse(readFileSync(join(dir, id + '.mjs.json'), 'utf8')) }
}

for (const engine of ['agy', 'codex']) {
  test(engine + ' 增量、上下文、三档权限、重启续聊与删除清理', async t => {
    const { dir, env, store, runtime, bot, record } = fixture(t)
    const modes = ['read-only', 'workspace-write', 'full-access']
    bot.engine = engine
    for (const [index, permissionMode] of modes.entries()) {
      const chunks = []
      const db = new Store(dir)
      try {
        const result = await runtime.runTurn({
          store: db, bot, permissionMode, prompt: '巡检', env,
          onDelta(chunk) {
            assert.equal(db.messages(bot.id).at(-1).role, 'user')
            chunks.push(chunk)
          }
        })
        assert.equal(result.text, '你好')
        assert.equal(result.engineSessionId, engine + '-session')
        assert.deepEqual(chunks, ['你', '好'])
      } finally {
        db.close()
      }
      const { cwd, args, input, internal, leaked } = record(engine)
      assert.equal(cwd, dir)
      assert.equal(leaked, false)
      assert.equal(internal, '1')
      assert.equal(args[args.indexOf('--model') + 1], 'model-a')
      assert.ok(!args.includes('agentapi'))
      for (const text of ['喜欢短句', '只读检查', '巡检报告', '仔细核对', '用户消息']) assert.ok(input.includes(text))
      if (engine === 'agy') {
        const data = JSON.parse(input)
        assert.equal(data.event, 'user')
        assert.ok(data.message.content.startsWith(internalMarker))
        assert.ok(data.message.content.endsWith('巡检'))
        assert.ok(!args.includes('--print'))
        assert.deepEqual(args.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json'])
        assert.equal(args[args.indexOf('--mode') + 1], ['plan', 'accept-edits', 'auto'][index])
        assert.equal(args.includes('--sandbox'), index < 2)
        assert.equal(args.includes('--dangerously-skip-permissions'), index === 2)
        assert.equal(args[args.indexOf('--effort') + 1], 'high')
        assert.equal(args.includes('--conversation'), index > 0)
        if (index) assert.equal(args[args.indexOf('--conversation') + 1], 'agy-session')
      } else {
        assert.equal(args[0], 'exec')
        assert.ok(args.includes('--json'))
        assert.equal(args[args.indexOf('-C') + 1], dir)
        assert.equal(args[args.indexOf('--sandbox') + 1], ['read-only', 'workspace-write', 'danger-full-access'][index])
        assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort=high')
        assert.equal(args.includes('resume'), index > 0)
        if (index) {
          assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'))
          assert.equal(args.at(-2), 'codex-session')
        }
      }
    }
    assert.deepEqual(store.messages(bot.id).map(m => m.role), Array(3).fill(['user', 'assistant']).flat())
    store.deleteBot(bot.id)
    assert.equal(store.engineSessionId(bot.id, engine, dir), undefined)
  })

  test(engine + ' 停止忽略 SIGTERM 的子进程，清理后允许新一轮', { timeout: 6000 }, async t => {
    const { bot, store, runtime, env, record } = fixture(t)
    bot.engine = engine
    const events = []
    const controller = new AbortController()
    let runId
    const running = runtime.runTurn({
      store, bot, env, prompt: '等待', signal: controller.signal,
      onEvent(event) { events.push(event.type); runId = event.runId },
      onDelta() {
        if (engine === 'agy') assert.ok(runtime.abortTurn(runId))
        else controller.abort()
      }
    })
    await assert.rejects(running, { name: 'AbortError' })
    assert.equal(events.at(-1), 'done')
    assert.equal(runtime.abortTurn(bot.id), false)
    assert.throws(() => process.kill(record(engine).pid, 0), { code: 'ESRCH' })
    assert.deepEqual(store.messages(bot.id).map(m => m.role), ['user'])
    const reply = await runtime.runTurn({ store, bot, env, prompt: '继续' })
    assert.equal(reply.message.content, '你好')
  })
}

test('实例化 EngineRuntime 注册自定义驱动、助手脱敏且实例间不串状态', async t => {
  const { store, runtime, bot, env, record } = fixture(t)
  const sample = randomUUID()
  const demo = cliDriver({
    id: 'demo', label: '本地示例', login: ['login'], presets: ['mini'],
    command: ({ input }) => ({ args: ['run'], input }),
    parse: data => {
      if (data.type === 'thread.started') return { delta: '回复 token=' }
      if (data.type === 'turn.completed') return { delta: sample, session: 'demo-session' }
    }
  })
  runtime.registerDriver('demo', demo)
  assert.equal(runtime.getDriver('demo').label, '本地示例')
  assert.ok(runtime.listDrivers().some(d => d.id === 'demo'))
  // 另一个 EngineRuntime 实例不共享自定义驱动注册表
  const isolated = createEngineRuntime()
  assert.equal(isolated.getDriver('demo'), undefined)

  const chunks = []
  const result = await runtime.runTurn({
    store, bot: { ...bot, engine: 'demo' }, prompt: '测试', env,
    onDelta: text => chunks.push(text)
  })
  assert.ok(!chunks.join('').includes(sample))
  assert.ok(record('demo').input.includes('测试'))
  assert.match(result.text, /REDACTED/)
  assert.ok(!JSON.stringify(store.messages(bot.id)).includes(sample))
  await runtime.runTurn({ store, bot, prompt: '测试', env: { ...env, PLAIN: '1' } })
  assert.ok(!record('agy').args.includes('--conversation'))
  assert.equal(store.messages(bot.id).at(-1).content, '纯文本')
})

test('引擎缺失、未登录和超时均返回中文诊断，不阻塞其他驱动', async t => {
  const { env, dir, runtime } = fixture(t)
  for (const [extra, timeout, pattern] of [
    [{ AGY_BIN: join(dir, 'missing') }, 3000, /未找到/],
    [{ LOGGED_OUT: '1' }, 3000, /登录/],
    [{ SLOW: '1' }, 120, /超时/]
  ]) {
    const catalog = await runtime.probeEngines({ ...env, ...extra }, timeout)
    const item = catalog.find(driver => driver.id === 'agy')
    assert.equal(item.available, false)
    assert.match(item.diagnostic, pattern)
    if (extra.AGY_BIN) assert.ok(catalog.find(driver => driver.id === 'codex').available)
  }
})

async function streamReader(response) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-accel-buffering'), 'no')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async expected => {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read()
        assert.ok(!done, '事件流提前关闭')
        buffer += value
      }
      const end = buffer.indexOf('\n\n')
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (frame.startsWith(':')) continue
      const [event, data] = frame.split('\n')
      assert.equal(event, 'event: ' + expected)
      return JSON.parse(data.slice(6))
    }
  }
}

test('SSE 只广播其他分身的运行态与计数，重连补齐，标为已读后同步清零', { timeout: 10000 }, async t => {
  const { env, store } = fixture(t)
  store.createBot({ id: 'other', name: '另一个分身' })
  const server = createPanelServer(env)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/api/bots/'
  const options = { headers: { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }, signal: AbortSignal.timeout(8000) }
  const stream = async id => streamReader(await fetch(base + id + '/stream', options))
  async function post(path, body) {
    const response = await fetch(base + 'ci-bot/' + path, { ...options, method: 'POST', body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return response.json()
  }
  const other = await stream('other')
  const state = (status, unreadCount) => ({ botId: 'ci-bot', status, unreadCount })
  const initial = await other('status')
  assert.deepEqual(initial.botStates.find(row => row.botId === 'ci-bot'), state('idle', 0))
  await post('messages', { content: '检查', stream: true })
  assert.deepEqual(await other('bot-state'), { type: 'bot-state', ...state('running', 0) })
  assert.deepEqual(await other('bot-state'), { type: 'bot-state', ...state('idle', 1) })
  const current = await stream('ci-bot')
  const snapshot = await current('status')
  assert.deepEqual(snapshot.botStates.find(row => row.botId === 'ci-bot'), state('idle', 1))
  assert.equal(snapshot.messages.at(-1).content, '你好')
  assert.equal((await post('mark-read')).bot.unreadCount, 0)
  for (const next of [other, current]) {
    assert.deepEqual(await next('bot-state'), { type: 'bot-state', ...state('idle', 0) })
  }
  await post('messages', { content: '再查', stream: true })
  assert.equal((await other('bot-state')).status, 'running')
  assert.deepEqual(await other('bot-state'), { type: 'bot-state', ...state('idle', 0) })
  assert.equal(store.getBot('ci-bot').unreadCount, 0)
})

test('回环 HTTP + SSE 的鉴权、409、停止、断线恢复和正常收尾', { timeout: 12000 }, async t => {
  const { env, store, bot } = fixture(t)
  const server = createPanelServer(env)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const base = origin + '/api/bots/' + bot.id
  const signal = AbortSignal.timeout(10000)
  const headers = { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }
  const post = (path, body, auth = headers) => fetch(base + path, {
    method: 'POST', headers: auth, body: JSON.stringify(body), signal
  })
  const send = content => post('/messages', { content, stream: true })
  try {
    const catalog = await fetch(origin + '/api/engines', { headers, signal }).then(r => r.json())
    for (const engine of catalog.engines) {
      assert.ok(engine.available)
      assert.equal(engine.version, '1.2.3')
      assert.ok(engine.models.length)
      assert.deepEqual(engine.efforts, ['low', 'medium', 'high', 'xhigh'])
    }
    assert.equal((await fetch(base + '/stream')).status, 401)
    const page = await fetch(origin + '/')
    const Cookie = page.headers.get('set-cookie').split(';')[0]
    const csrf = (await page.text()).match(/name="agy-bot-csrf" content="([^"]+)"/)[1]
    const next = await streamReader(await fetch(base + '/stream', { headers: { Cookie }, signal }))
    assert.equal((await next('status')).status, 'idle')
    const first = await (await send('等待')).json()
    assert.equal(first.status, 'running')
    assert.equal(first.userMessage.content, '等待')
    assert.equal((await next('status')).runId, first.runId)
    const firstActivity = await next('activity')
    assert.match(firstActivity.activity, /调用工具/)
    assert.ok(!firstActivity.activity.includes('内部输出'))
    assert.equal((await next('delta')).delta, '你')
    const queued = await (await send('待修改')).json()
    assert.equal(queued.status, 'queued')
    assert.deepEqual((await next('queue')).queue, [queued.item])
    const itemUrl = base + '/queue/' + queued.item.id
    const modify = (method, auth, data) => fetch(itemUrl, {
      method, headers: auth, body: JSON.stringify(data), signal
    })
    assert.equal((await fetch(base + '/queue')).status, 401)
    assert.equal((await modify('PATCH', {}, { content: '替换' })).status, 401)
    assert.equal((await modify('DELETE', { Cookie })).status, 401)
    assert.equal((await modify('PATCH', { ...headers, Origin: 'https://example.org' }, {})).status, 403)
    const edited = await (await modify('PATCH', { Cookie, 'X-Agy-Bot-Csrf': csrf }, {
      content: '改后', updatedAt: queued.item.updatedAt, mentions: [{ type: 'session', id: 'session-1', mode: 'read' }]
    })).json()
    assert.equal((await modify('PATCH', headers, { content: '过期', updatedAt: queued.item.updatedAt })).status, 409)
    assert.equal(edited.item.id, queued.item.id)
    assert.equal(edited.item.seq, queued.item.seq)
    assert.equal(edited.item.createdAt, queued.item.createdAt)
    assert.ok(edited.item.updatedAt > queued.item.updatedAt)
    assert.equal(edited.item.content, '改后')
    assert.equal(edited.item.mentions[0].targetId, 'session-1')
    assert.deepEqual((await next('queue')).queue, [edited.item])
    assert.deepEqual((await (await fetch(base + '/queue', { headers })).json()).queue, [edited.item])
    assert.equal((await fetch(base, { method: 'DELETE', headers })).status, 409)
    assert.equal(store.messages(bot.id).length, 1)
    const second = await streamReader(await fetch(base + '/stream', { headers, signal }))
    const snapshot = await second('status')
    assert.deepEqual(snapshot.queue, [edited.item])
    assert.equal((await modify('DELETE', headers)).status, 200)
    assert.deepEqual((await next('queue')).queue, [])
    assert.deepEqual((await second('queue')).queue, [])
    assert.equal((await modify('PATCH', headers, { content: '过期' })).status, 404)
    assert.equal(snapshot.runId, first.runId)
    assert.equal(snapshot.partial, '你')
    assert.equal(snapshot.activity, '正在生成回复…')
    assert.equal(typeof snapshot.startedAt, 'number')
    assert.equal((await post('/abort', {}, {})).status, 401)
    assert.equal((await post('/abort', {}, { ...headers, Origin: 'https://example.org' })).status, 403)
    assert.equal((await post('/abort', { runId: 'outdated' })).status, 409)
    const stopped = await post('/abort', { runId: first.runId }, { Cookie, 'X-Agy-Bot-Csrf': csrf })
    assert.equal(stopped.status, 200)
    assert.equal((await next('done')).status, 'aborted')
    assert.equal((await second('done')).status, 'aborted')
    const turn = await (await send('巡检')).json()
    assert.equal((await next('status')).runId, turn.runId)
    assert.match((await next('activity')).activity, /调用工具/)
    assert.equal((await next('delta')).delta, '你')
    assert.equal((await next('delta')).delta, '好')
    assert.equal((await next('message')).message.content, '你好')
    assert.equal((await next('done')).status, 'completed')
    assert.deepEqual(store.messages(bot.id).map(m => m.content), ['等待', '巡检', '你好'])
    const warning = t.mock.method(console, 'warn', () => {})
    env.FAIL = randomUUID()
    await send('失败')
    await next('status')
    const error = await next('error')
    assert.ok(!error.error.includes(env.FAIL))
    assert.equal((await next('done')).status, 'error')
    const reconnect = await streamReader(await fetch(base + '/stream', { headers, signal }))
    assert.equal((await reconnect('status')).error, error.error)
    const diagnostics = warning.mock.calls.map(call => call.arguments.join(' ')).join('\n')
    assert.match(diagnostics, /异步回合失败.*诊断 token=\[REDACTED\]/)
    assert.ok(!diagnostics.includes(env.FAIL))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('仅输出完整条目时仍推送正文，变更工作目录不串用原线程', async t => {
  const { store, runtime, env, bot, record } = fixture(t)
  for (const engine of ['codex', 'agy']) {
    bot.engine = engine
    const chunks = []
    await runtime.runTurn({
      store, bot, env: { ...env, FINAL_ONLY: '1' }, prompt: '完整条目',
      onDelta: text => chunks.push(text)
    })
    assert.deepEqual(chunks, ['完整回复'])
    const cwd = store.path(bot.id, 'skills')
    await runtime.runTurn({ store, bot, env, cwd, prompt: '换目录' })
    assert.equal(record(engine).cwd, cwd)
    assert.ok(!record(engine).args.some(arg => arg === '--conversation' || arg === 'resume'))
  }
})

test('两个独立 EngineRuntime 实例的同名分身互不干扰，按分身标识中止只作用于所属实例', async t => {
  const a = fixture(t)
  const b = fixture(t)
  const first = a.runtime.runTurn({ store: a.store, bot: a.bot, env: a.env, prompt: '等待' })
  const second = b.runtime.runTurn({ store: b.store, bot: b.bot, env: b.env, prompt: '巡检' })
  assert.ok(a.runtime.abortTurn(a.bot.id))
  await assert.rejects(first, { name: 'AbortError' })
  const { text } = await second
  assert.equal(text, '你好')
})

test('模型目录失败保留可用状态，驱动拒绝原型属性，异常诊断只保留脱敏尾部', async t => {
  const { env, bot, store, runtime } = fixture(t)
  const warnings = t.mock.method(console, 'warn', () => {})
  const catalog = await runtime.probeEngines({ ...env, NO_MODELS: '1' })
  assert.ok(warnings.mock.calls.some(call => call.arguments.includes('codex') && /模型目录/.test(call.arguments[0])))
  const item = catalog.find(driver => driver.id === 'codex')
  assert.equal(item.available, true)
  assert.match(item.diagnostic, /模型目录/)
  for (const id of ['agy', 'codex']) {
    for (const permissionMode of ['constructor', ['full-access']]) {
      await assert.rejects(runtime.getDriver(id).runTurn({ env, permissionMode }), /权限档位/)
    }
  }
  await assert.rejects(runtime.getDriver('agy').runTurn({
    env, permissionMode: 'read-only', cwd: join(env.TEST_DIR, 'missing'), input: '启动检查'
  }), { code: 'ENOENT' })
  const FAIL = randomUUID()
  await assert.rejects(runtime.runTurn({ store, bot, prompt: '诊断', env: { ...env, FAIL } }), error => {
    assert.equal(error.code, 2)
    assert.ok(Buffer.byteLength(error.diagnostic) <= 2048)
    assert.match(error.diagnostic, /诊断 token=\[REDACTED\]/)
    assert.ok(!error.diagnostic.includes(FAIL))
    return true
  })
})

test('长 PEM 分片在 SSE 增量、未闭合时重连快照和最终回复中都脱敏', { timeout: 6000 }, async t => {
  const { env, store, bot } = fixture(t)
  const release = Promise.withResolvers()
  const sample = randomUUID()
  const fragmentsDriver = {
    id: 'fragments',
    label: '分片桩',
    presets: [],
    probe: () => ({ available: true }),
    listModels: () => [],
    async runTurn({ onDelta }) {
      onDelta('说明\n-----BEGIN PRIVATE KEY-----\n')
      for (let i = 0; i < 12; i++) onDelta('A'.repeat(500) + '\n')
      onDelta(sample)
      await release.promise
      onDelta('\n-----END PRIVATE KEY-----\n结束')
    },
    abortTurn: release.resolve
  }
  store.updateBot(bot.id, { engine: 'fragments' })
  const server = createPanelServer(env, { ports: { drivers: [fragmentsDriver] } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/bots/' + bot.id
  const options = { signal: AbortSignal.timeout(5000), headers: { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN } }
  try {
    const next = await streamReader(await fetch(base + '/stream', options))
    await next('status')
    const response = await fetch(base + '/messages', {
      ...options, method: 'POST', body: JSON.stringify({ content: '检查', stream: true })
    })
    assert.equal(response.status, 200)
    assert.equal((await next('status')).status, 'running')
    assert.equal((await next('delta')).delta, '[REDACTED]')
    const reconnect = await streamReader(await fetch(base + '/stream', options))
    assert.equal((await reconnect('status')).partial, '说明\n[REDACTED]')
    release.resolve()
    for (const read of [next, reconnect]) {
      assert.equal((await read('message')).message.content, '说明\n[REDACTED]\n结束')
      assert.equal((await read('done')).status, 'completed')
    }
    assert.ok(!JSON.stringify(store.messages(bot.id)).includes(sample))
  } finally {
    release.resolve()
    await new Promise(resolve => server.close(resolve))
  }
})

test('agy 模型与思考档位正交规范化，且透传脱敏后的结构化错误', async t => {
  const { store, runtime, bot, env, record } = fixture(t)
  store.updateBot(bot.id, { engine: 'agy', model: 'gemini-4-carbon-medium', effort: 'high' })
  await runtime.runTurn({ store, bot: store.getBot(bot.id), prompt: '测试正交', env })
  let args = record('agy').args
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.ok(!args.includes('--print'))

  store.updateBot(bot.id, { model: 'gemini-4-carbon-medium', effort: 'default' })
  await runtime.runTurn({ store, bot: store.getBot(bot.id), prompt: '保留后缀', env })
  args = record('agy').args
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon-medium')
  assert.ok(!args.includes('--effort'))

  store.updateBot(bot.id, { model: 'gemini-pro-orchestrator', effort: 'high' })
  await runtime.runTurn({ store, bot: store.getBot(bot.id), prompt: '忽略思考档位', env })
  args = record('agy').args
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-pro-orchestrator')
  assert.ok(!args.includes('--effort'))

  const secret = randomUUID()
  await assert.rejects(
    runtime.runTurn({
      store, bot: store.getBot(bot.id), prompt: '触发结构化错误',
      env: { ...env, STRUCTURED_ERROR: 'invalid model token=' + secret }
    }),
    error => {
      assert.match(error.message, /引擎执行失败：invalid model token=\[REDACTED\]/)
      assert.ok(!error.message.includes(secret))
      return true
    }
  )
})

test('agy 与 codex 驱动正确解析思考中与工具步骤活动文案', async () => {
  const runtime = createEngineRuntime()
  assert.equal(runtime.getDriver('agy').id, 'agy')
  assert.equal(runtime.getDriver('codex').id, 'codex')
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-activity-')))
  const store = new Store(dir)
  try {
    const agyStub = join(dir, 'agy.mjs')
    writeFileSync(agyStub, `#!/usr/bin/env node
const send = data => console.log(JSON.stringify(data))
send({ event: 'init', conversation_id: 's1' })
send({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'search_web', tool_info: { parameters: { query: 'AI news' } } } })
send({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/demo/README.md' } } } })
send({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'read_file' } })
send({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '完成' } })
send({ event: 'result', result: { status: 'SUCCESS', response: '完成' } })
`, { mode: 0o700 })
    const codexStub = join(dir, 'codex.mjs')
    writeFileSync(codexStub, `#!/usr/bin/env node
const send = data => console.log(JSON.stringify(data))
send({ type: 'thread.started', thread_id: 't1' })
send({ type: 'item.started', item: { type: 'reasoning' } })
send({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } })
send({ type: 'item.completed', item: { type: 'agent_message', text: '通过' } })
send({ type: 'turn.completed' })
`, { mode: 0o700 })
    const agyEvents = []
    await runtime.runTurn({
      store, bot: { ...store.getBot('ci-bot'), engine: 'agy', defaultCwd: dir }, prompt: '查新闻',
      env: { AGY_BIN: agyStub }, onEvent: event => { if (event.type === 'activity') agyEvents.push(event.activity) }
    })
    assert.ok(agyEvents.some(text => text === '正在搜索网页：AI news'))
    assert.ok(agyEvents.some(text => text === '正在读取文件：README.md'))
    assert.ok(agyEvents.at(-1) === '思考中…')

    const codexEvents = []
    await runtime.runTurn({
      store, bot: { ...store.getBot('ci-bot'), engine: 'codex', defaultCwd: dir }, prompt: '跑测试',
      env: { CODEX_BIN: codexStub }, onEvent: event => { if (event.type === 'activity') codexEvents.push(event.activity) }
    })
    assert.ok(codexEvents.includes('正在执行命令：npm test'))

    const multiStepStub = join(dir, 'agy-multi.mjs')
    writeFileSync(multiStepStub, `#!/usr/bin/env node
const send = data => console.log(JSON.stringify(data))
send({ event: 'init', conversation_id: 's-multi' })
send({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: '先查一下。' } })
send({ event: 'step_update', step_update: { step_index: 3, step_type: 'tool', tool_name: 'search_web', tool_info: { parameters: { query: 'test' } } } })
send({ event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', text_delta: '最终正文' } })
send({ event: 'result', result: { status: 'SUCCESS', response: '最终正文' } })
`, { mode: 0o700 })
    const deltas = []
    const multiResult = await runtime.runTurn({
      store, bot: { ...store.getBot('ci-bot'), engine: 'agy', defaultCwd: dir }, prompt: '整理早报',
      env: { AGY_BIN: multiStepStub }, onDelta: chunk => deltas.push(chunk)
    })
    assert.equal(deltas.join(''), '先查一下。\n\n最终正文')
    assert.equal(multiResult.text, '最终正文')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI 加塞等待旧进程退出，归档片段并用本轮会话续接指定项，剩余项按序执行', { timeout: 12000 }, async t => {
  const { env, store, record } = fixture(t)
  const server = createPanelServer(env)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/api/bots/ci-bot'
  const signal = AbortSignal.timeout(10000)
  const headers = { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }
  const post = (path, body, auth = headers) => fetch(base + path, {
    method: 'POST', headers: auth, body: JSON.stringify(body), signal
  })
  const send = async content => (await post('/messages', { content, stream: true })).json()
  const next = await streamReader(await fetch(base + '/stream', { headers, signal }))
  await next('status')
  const active = await send('等待')
  await next('status')
  await next('activity')
  await next('delta')
  const old = record('agy').pid
  const a = await send('一')
  const b = await send('二')
  const c = await send('三')
  for (const n of [1, 2, 3]) assert.equal((await next('queue')).queue.length, n)
  assert.doesNotThrow(() => process.kill(old, 0))
  const path = '/queue/' + b.item.id + '/steer'
  assert.equal((await post(path, {}, {})).status, 401)
  const page = await fetch(base.split('/api/')[0])
  const Cookie = page.headers.get('set-cookie').split(';')[0]
  assert.equal((await post(path, {}, { Cookie })).status, 401)
  const response = await post(path, {})
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.notEqual(result.runId, active.runId)
  assert.deepEqual(result.queue, [a.item, c.item])
  assert.throws(() => process.kill(old, 0), { code: 'ESRCH' })
  const partial = (await next('message')).message
  assert.equal(partial.content, '你')
  assert.equal(partial.interrupted, true)
  assert.equal(store.messages('ci-bot')[1].interrupted, true)
  assert.equal((await next('done')).status, 'aborted')
  for (const content of ['二', '一', '三']) {
    await next('queue')
    assert.equal((await next('status')).userMessage.content, content)
    await next('activity')
    const { args } = record('agy')
    assert.equal(args[args.indexOf('--conversation') + 1], 'agy-session')
    await next('delta')
    await next('delta')
    await next('message')
    assert.equal((await next('done')).status, 'completed')
  }
  assert.deepEqual(store.messages('ci-bot').filter(m => m.role === 'user').map(m => m.content), ['等待', '二', '一', '三'])
  assert.equal(store.getBot('ci-bot').unreadCount, 0)
})

test('Codex stdio 保持同一线程与回合加塞，沿用权限和思考档位，完成后回收进程', { timeout: 9000 }, async t => {
  const { env, store, dir } = fixture(t)
  const path = join(dir, 'codex.mjs')
  writeFileSync(path, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const args = process.argv.slice(2)
if (args.includes('--help')) { console.log('app-server --listen stdio://'); process.exit() }
assert.equal(args[0], 'app-server')
assert.ok(!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN)
const send = obj => console.log(JSON.stringify(obj))
const threadId = 'thread-1', turnId = 'turn-1'
const progress = delta => send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'reply', delta } })
const complete = () => send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
let resume = false
for await (const line of createInterface({input:process.stdin})) {
  const {id, method, params} = JSON.parse(line)
  const reply = result => send({id, result})
  switch(method) {
    case 'initialize': reply({}); break
    case 'initialized': break
    case 'thread/resume':
    case 'thread/start':
      assert.equal(params.sandbox, 'read-only')
      assert.equal(params.approvalPolicy, 'never')
      assert.equal(params.model, 'model-a')
      resume = method === 'thread/resume'
      if (resume) assert.equal(params.threadId, threadId)
      reply({thread:{id:threadId}}); break
    case 'turn/start':
      assert.equal(params.threadId, threadId)
      assert.equal(params.effort, 'high')
      assert.ok(params.input[0].text.includes('用户消息'))
      writeFileSync('pid', String(process.pid))
      reply({turn:{id:turnId}})
      send({ method:'item/started', params:{ threadId,turnId,item:{type:'commandExecution',command:'npm test'} } })
      progress(resume ? '续聊' : '开始')
      if (resume) complete()
      break
    case 'turn/steer':
      assert.equal(params.expectedTurnId, turnId)
      assert.equal(params.threadId, threadId)
      assert.match(params.input[0].text, /优先/)
      // 强制确认与首段输出共用一次写入，覆盖同一批次解析时的事件顺序。
      process.stdout.write([
        {id, result:{turnId}},
        {method:'item/agentMessage/delta', params:{threadId,turnId,itemId:'reply',delta:'收到'}}
      ].map(value => JSON.stringify(value)).join('\\n') + '\\n')
      complete()
      break
    default: process.exit(1)
  }
}
`, { mode: 0o700 })
  store.updateBot('ci-bot', { engine: 'codex' })
  const server = createPanelServer(env)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/api/bots/ci-bot'
  const options = { signal: AbortSignal.timeout(7000), headers: { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN } }
  const next = await streamReader(await fetch(base + '/stream', options))
  const post = async (path, content) => (await fetch(base + path, {
    ...options, method: 'POST', body: JSON.stringify({ content, stream: true })
  })).json()
  await next('status')
  const active = await post('/messages', '开始')
  await next('status')
  assert.match((await next('activity')).activity, /npm test/)
  assert.equal((await next('delta')).delta, '开始')
  const pid = Number(readFileSync(join(dir, 'pid')))
  const { item } = await post('/messages', '优先')
  await next('queue')
  assert.equal((await post('/queue/' + item.id + '/steer')).runId, active.runId)
  await next('queue')
  assert.equal((await next('receipt')).message.content, '优先')
  assert.equal((await next('delta')).delta, '收到')
  assert.equal((await next('message')).message.content, '开始收到')
  await next('done')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await post('/messages', '再来')
  await next('status')
  await next('activity')
  assert.equal((await next('delta')).delta, '续聊')
  await next('message')
  await next('done')
  assert.deepEqual(store.messages('ci-bot').map(m => m.content), ['开始', '优先', '开始收到', '再来', '续聊'])
})

test('Sidecar 正在运行时关停，重启后只恢复待发项，后台逐条计未读', { timeout: 12000 }, async t => {
  const { env, store } = fixture(t)
  const signal = AbortSignal.timeout(10000)
  const headers = { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }
  let server
  async function open() {
    server = createPanelServer(env)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port + '/api/bots/ci-bot'
  }
  const close = () => new Promise(resolve => server.close(resolve))
  t.after(() => server.listening && close())
  const base = await open()
  const post = async content => (await fetch(base + '/messages', {
    method: 'POST', headers, signal, body: JSON.stringify({ content, stream: true })
  })).json()
  const next = await streamReader(await fetch(base + '/stream', { signal, headers }))
  await next('status')
  await post('等待')
  await next('status')
  await next('activity')
  await next('delta')
  await post('一')
  await post('二')
  await next('queue')
  assert.equal((await next('queue')).queue.length, 2)
  await close()
  assert.equal(store.messages('ci-bot').length, 1)
  const restarted = await open()
  for (let n = 0; n < 100 && store.getBot('ci-bot').unreadCount < 2; n++) {
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.deepEqual((await (await fetch(restarted + '/queue', { headers, signal })).json()).queue, [])
  assert.deepEqual(store.messages('ci-bot').map(m => m.content), ['等待', '一', '你好', '二', '你好'])
  assert.equal(store.getBot('ci-bot').unreadCount, 2)
})

test('Codex 握手失败时收束进程，用户消息仅交给兼容命令一次', async t => {
  const { store, bot, runtime, env, dir } = fixture(t)
  writeFileSync(join(dir, 'codex.mjs'), `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--help')) console.log('--listen stdio://')
else if (args[0] === 'app-server') {
  writeFileSync('failed-pid', String(process.pid))
  for await (const line of createInterface({ input: process.stdin })) {
    const { id } = JSON.parse(line)
    console.log(JSON.stringify({ id, error: { code: -32601, message: '不支持' } }))
  }
} else {
  if (!readFileSync(0, 'utf8').includes('兼容测试')) process.exit(1)
  writeFileSync('executed', '1', { flag: 'wx' })
  console.log(JSON.stringify({ type: 'agent_message', text: '兼容执行完成' }))
}
`, { mode: 0o700 })
  const result = await runtime.runTurn({ store, bot: { ...bot, engine: 'codex' }, env, prompt: '兼容测试' })
  assert.equal(result.text, '兼容执行完成')
  const pid = Number(readFileSync(join(dir, 'failed-pid')))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual(store.messages(bot.id).map(m => m.content), ['兼容测试', '兼容执行完成'])
})

function rpcDriver(t, mode) {
  const { runtime, env, dir } = fixture(t)
  const driver = runtime.getDriver('codex')
  const ready = Promise.withResolvers()
  const completed = t.mock.fn()
  const runId = randomUUID()
  const marker = randomUUID()
  writeFileSync(join(dir, 'codex.mjs'), `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
const mode = ${JSON.stringify(mode)}
const error = { code: -32000, message: '权限不足 token=' + ${JSON.stringify(marker)} }
const args = process.argv.slice(2)
if (args.includes('--help')) { console.log('--listen stdio://'); process.exit() }
if (args[0] !== 'app-server') { writeFileSync('unexpected-exec', '1'); process.exit(2) }
const send = value => console.log(JSON.stringify(value))
const threadId = 'thread', turnId = 'turn'
function finish(status = 'completed') {
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, error: status === 'failed' ? error : null } } })
}
for await (const line of createInterface({input:process.stdin})) {
  const msg = JSON.parse(line)
  const {id, method} = msg
  if (method === 'initialize') {
    if (mode === 'timeout') continue
    if (mode === 'invalid') { console.log('null'); continue }
    send({ id, result: {} })
  }
  if (method === 'thread/start') send({id, result:{thread:{id:threadId}}})
  if (method === 'turn/start') {
    if (mode === 'crash') process.exit(3)
    if (mode === 'rpc') { send({ id, error }); continue }
    send({id,result:{turn:{id:turnId}}})
    if (mode === 'failed') { finish('failed'); continue }
    send({id:'server-request',method:'approval',params:{}})
  }
  if (id === 'server-request') {
    if (msg.error?.code !== -32601) process.exit(4)
    send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'r',delta:'已拒绝请求'}})
  }
  if (method === 'turn/steer') {
    if (mode === 'exit') process.exit(5)
    if (mode === 'cancel' && msg.params.input[0].text === '取消') continue
    if (mode === 'reject') send({id,error})
    else send({id,result:{turnId}})
    finish()
  }
}
`, { mode: 0o700 })
  const run = driver.runTurn({ runId, env, cwd: dir, signal: AbortSignal.timeout(20000), permissionMode: 'read-only',
    input: '测试', onDelta: ready.resolve, onTurnComplete: completed })
  return { run, ready: ready.promise, completed, marker, dir,
    steer: (content, signal) => driver.steerTurn(runId, { content, signal }) }
}

test('Codex 拒绝服务端请求，加塞 RPC 错误脱敏告警，不传 signal 也返回明确布尔值', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { run, ready, completed, marker, steer } = rpcDriver(t, 'reject')
  assert.equal(await ready, '已拒绝请求')
  assert.equal(await steer('加塞'), false)
  assert.equal((await run).text, '已拒绝请求')
  assert.equal(completed.mock.callCount(), 1)
  const logs = JSON.stringify(warn.mock.calls.map(c => c.arguments))
  assert.match(logs, /turn\/steer/)
  assert.match(logs, /-32000/)
  assert.ok(!logs.includes(marker))
})

test('Codex 握手协议错误以及提交后的异常均不重发，保留脱敏 RPC 与回合错误', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  for (const mode of ['invalid', 'crash', 'rpc', 'failed']) {
    const { run, completed, marker, dir } = rpcDriver(t, mode)
    await assert.rejects(run, error => {
      if (mode === 'rpc' || mode === 'failed') {
        assert.match(error.message, /权限不足/)
        assert.equal(error.code, -32000)
        assert.ok(!error.message.includes(marker))
      }
      return true
    })
    assert.throws(() => readFileSync(join(dir, 'unexpected-exec')), { code: 'ENOENT' })
    assert.equal(completed.mock.callCount(), 0)
    assert.ok(!JSON.stringify(warn.mock.calls.map(c => c.arguments)).includes(marker))
  }
  assert.ok(warn.mock.callCount())
})

test('Codex 加塞挂起时进程退出或请求中止均返回 false，未退出的会话可再次加塞', { timeout: 5000 }, async t => {
  t.mock.method(console, 'warn', () => {})
  const ended = rpcDriver(t, 'exit')
  await ended.ready
  await Promise.all([assert.rejects(ended.run), ended.steer('加塞', AbortSignal.timeout(2000)).then(ok => assert.equal(ok, false))])
  assert.equal(await ended.steer('结束后'), false)
  const active = rpcDriver(t, 'cancel')
  await active.ready
  const controller = new AbortController()
  const pending = active.steer('取消', controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  assert.equal(await pending, false)
  assert.equal(await active.steer('继续'), true)
  await active.run
})

test('Codex 握手 15 秒超时明确失败并回收进程，不改用兼容命令', { timeout: 23000 }, async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { run, dir, completed } = rpcDriver(t, 'timeout')
  await assert.rejects(run, /握手超时/)
  assert.equal(completed.mock.callCount(), 0)
  assert.ok(warn.mock.callCount())
  assert.throws(() => readFileSync(join(dir, 'unexpected-exec')), { code: 'ENOENT' })
})

test('关闭工作台会回收正在整理的 CLI 桩进程及临时目录', { timeout: 7500 }, async t => {
  const { env, dir, bot, record } = fixture(t)
  const wb = createWorkbench({ env })
  t.after(() => wb.close())
  const warn = t.mock.method(console, 'warn', () => {})
  await wb.postMessage(bot.id, { content: '等待关闭' })
  const pending = wb.runTidyUp(bot.id)
  const interrupted = assert.rejects(pending, { name: 'AbortError' })
  for (let i = 0; i < 100 && !existsSync(join(dir, 'agy.mjs.json')); i++) {
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  const { internal, cwd, pid, args } = record('agy')
  assert.equal(internal, '1')
  assert.ok(args.includes('--sandbox'))
  assert.notEqual(cwd, dir)
  await wb.close()
  await interrupted
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(existsSync(cwd), false)
  assert.ok(warn.mock.calls.some(call => call.arguments.includes(bot.id) && call.arguments.includes('agy')))
})
