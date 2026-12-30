import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { parseCron } from '../src/scheduler/index.mjs'
import { Store } from '../src/store/index.mjs'
import { createWorkbench } from '../src/workbench/index.mjs'
import { createPanelServer } from '../src/server/index.mjs'

const botId = 'ci-bot'
const plan = { id: 'daily', name: '日检', enabled: true, cron: '* * * * *', timezone: 'UTC', prompt: '检查运行结果' }
const checkOutput = { command: 'git status --porcelain', triggerOn: 'stdout_changed' }
const hook = fileURLToPath(new URL('../hooks/pre-invocation.mjs', import.meta.url))

function stubDriver(handler) {
  return {
    id: 'agy',
    label: '巡检桩',
    presets: ['stub'],
    probe: async () => ({ available: true, version: '1.0.0' }),
    listModels: async () => ['stub'],
    runTurn: handler,
    abortTurn() {}
  }
}

function fixture(t, { allowLoopbackWebhook = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-scheduler-')))
  const syncRoot = join(root, 'plugin')
  const env = { PLUGIN_DATA: root, PLUGIN_ROOT: syncRoot, PATH: process.env.PATH, HOME: root }
  const seedStore = new Store(root, { allowLoopbackWebhook })
  seedStore.updateBot(botId, { defaultCwd: root })
  seedStore.close()
  const calls = []
  const instances = []
  let time = Date.parse('2026-12-27T16:00:00Z')
  const nowFn = () => time
  const advance = ms => { time += ms }

  function workbench({ runTurnFn, execFileFn, fetchFn, onUpdate } = {}) {
    const driver = stubDriver(async ctx => {
      if (runTurnFn) {
        const res = await runTurnFn(ctx)
        return typeof res === 'string' ? { text: res } : res
      }
      calls.push(ctx)
      return { text: '巡检结果正常' }
    })
    const wb = createWorkbench({
      dataDir: root,
      syncRoot,
      env,
      allowLoopbackWebhook,
      ports: {
        drivers: [driver],
        routineIo: { now: nowFn, execFile: execFileFn, fetch: fetchFn }
      },
      schedulerOptions: onUpdate ? { onUpdate } : undefined
    })
    instances.push(wb)
    return wb
  }

  t.after(async () => {
    await Promise.all(instances.map(instance => instance.close()))
    rmSync(root, { recursive: true, force: true })
  })
  return { root, syncRoot, env, calls, nowFn, advance, workbench }
}

test('五段 Cron 支持步长、范围、列表、星期与跨日时区，拒绝秒级和无效表达式', () => {
  const date = new Date('2026-12-27T16:15:00Z')
  assert.ok(parseCron('*/15 * * * *').matches(date))
  assert.ok(!parseCron('*/15 * * * *').matches(new Date(+date + 60000)))
  assert.ok(parseCron('CRON_TZ=Asia/Shanghai 0,15,30 0 28 12 1-5').matches(date))
  assert.ok(parseCron('15 16 * * 7', 'UTC').matches(date))
  assert.ok(!parseCron('15 16 * * 1-5', 'UTC').matches(date))
  assert.ok(parseCron('15 16 1 * 0', 'UTC').matches(date))
  for (const invalid of ['* * * * * *', '*/0 * * * *', '61 * * * *', '0 24 * * *', '0 9 0 * *',
    '1, * * * *', '0 1 * 13 *', '* * * * 8', '0 3-1 * * *', 'CRON_TZ=Unknown/Zone 0 3 * * *']) {
    assert.throws(() => parseCron(invalid))
  }
})

test('自动巡检按实际时间至少间隔 60 秒，重启不重复，禁用后停止', async t => {
  const { workbench, advance, calls } = fixture(t)
  const first = workbench()
  first.schedules(botId, [{ ...plan, cron: '* 0 * * 1', timezone: 'Asia/Shanghai' }])
  advance(20000)
  await first.tick()
  await first.tick()
  await first.close()
  advance(40000)
  const next = workbench()
  await next.tick()
  assert.equal(calls.length, 1)
  advance(20000)
  await next.tick()
  assert.equal(calls.length, 2)
  next.schedules(botId, [{ ...plan, enabled: false }])
  advance(60000)
  await next.tick()
  assert.equal(calls.length, 2)
  assert.equal(next.scheduleHistory(botId, plan.id).length, 2)
})

test('标准输出变化才调用引擎，哈希跨实例，关联技能、未读、收件箱与 Hook 闭环', async t => {
  const { env, root, workbench, calls } = fixture(t)
  const secret = randomUUID()
  let value = '第一次'
  const options = {
    execFileFn: async (file, args, config) => {
      assert.equal(file, 'git')
      assert.deepEqual(args, ['status', '--porcelain'])
      assert.equal(config.cwd, root)
      assert.equal(config.shell, false)
      assert.equal(config.timeout, 15000)
      return { stdout: value + ' token=' + secret, code: 0 }
    }
  }
  const first = workbench(options)
  first.createSkill(botId, { name: 'review', content: '# 核验\n先读状态再查日志' })
  first.schedules(botId, [{ ...plan, precheck: checkOutput, skill: 'review' }])
  assert.equal((await first.runScheduleNow(botId, 'daily')).status, 'success')
  assert.match(calls[0].context, /先读状态再查日志/)
  assert.match(calls[0].prompt, /检查运行结果/)
  assert.match(calls[0].prompt, /第一次/)
  assert.ok(!calls[0].prompt.includes(secret))
  await first.close()

  const second = workbench(options)
  assert.equal((await second.runScheduleNow(botId, 'daily')).status, 'skipped_precheck')
  assert.equal(calls.length, 1)
  assert.equal(second.listMessages(botId).length, 2)
  assert.equal(second.getBot(botId).unreadCount, 1)
  const invoke = () => JSON.parse(execFileSync(process.execPath, [hook], {
    env, input: JSON.stringify({ invocationNum: 0, lastUserInput: '早上好' }), encoding: 'utf8'
  }))
  const hint = invoke().injectSteps[0].systemMessage.systemMessage
  assert.ok(hint.includes('[Agy Bot](sidecar://agy-bot/panel/)'))
  assert.match(hint, /巡检结果正常/)
  assert.deepEqual(invoke(), {})
  value = '发生变化'
  assert.equal((await second.runScheduleNow(botId, 'daily')).status, 'success')
  assert.equal(calls.length, 2)
  assert.equal(second.getBot(botId).unreadCount, 2)
  assert.equal(second.scheduleHistory(botId, 'daily').length, 3)
  assert.ok(!JSON.stringify(second.listMessages(botId)).includes(secret))
})

test('真实子进程的非零退出才唤醒，超时和命令缺失不误触发', async t => {
  const { workbench, calls, root } = fixture(t)
  const wb = workbench()
  const run = async (command, timeoutMs = 5000) => {
    wb.schedules(botId, [{ ...plan, precheck: { command, timeoutMs, triggerOn: 'exit_nonzero' } }])
    return wb.runScheduleNow(botId, plan.id)
  }
  const node = '"' + process.execPath + '"'
  assert.equal((await run(node + ' -e "process.exit(0)"')).status, 'skipped_precheck')
  assert.equal(calls.length, 0)
  assert.equal((await run(node + ' -e "process.exit(7)"')).status, 'success')
  assert.match(calls[0].prompt, /退出码 7/)
  assert.equal((await run(node + ' -e "setTimeout(() => {}, 60000)"', 50)).status, 'failed')
  assert.equal((await run(join(root, 'missing'))).status, 'failed')
  assert.equal(calls.length, 1)
})

test('并发触发同一计划只执行一次，记录重叠并释放忙碌锁', async t => {
  const { workbench } = fixture(t)
  const release = Promise.withResolvers()
  let count = 0
  const wb = workbench({ runTurnFn: async () => { count++; return release.promise } })
  wb.schedules(botId, [plan])
  const active = wb.runScheduleNow(botId, plan.id)
  const overlap = await wb.runScheduleNow(botId, plan.id)
  assert.throws(() => wb.deleteBot(botId), { status: 409 })
  release.resolve('完成')
  assert.equal(overlap.status, 'skipped_overlap')
  assert.equal((await active).status, 'success')
  assert.equal(count, 1)
  assert.deepEqual(wb.scheduleHistory(botId, plan.id).map(row => row.status), ['success', 'skipped_overlap'])
  // 忙碌锁释放后不再触发 skipped_overlap
  assert.equal((await wb.runScheduleNow(botId, plan.id)).status, 'success')
  assert.equal(count, 2)
})

test('Webhook 接收脱敏 JSON，网络失败独立记录，不阻塞巡检成功', async t => {
  const { workbench } = fixture(t, { allowLoopbackWebhook: true })
  const received = Promise.withResolvers()
  const listener = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    received.resolve({ method: req.method, type: req.headers['content-type'], body: JSON.parse(body) })
    res.end()
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => listener.close())

  const done = Promise.withResolvers()
  const secret = randomUUID()
  const wb = workbench({ runTurnFn: async () => '完成 token=' + secret })
  wb.schedules(botId, [{ ...plan, webhookUrl: 'http://127.0.0.1:' + listener.address().port + '/notify' }])
  wb.subscribe(botId, event => {
    if (event.type === 'routine' && event.run?.webhookStatus === 'success') done.resolve()
  })
  const run = await wb.runScheduleNow(botId, plan.id)
  const post = await received.promise
  assert.equal(post.method, 'POST')
  assert.equal(post.type, 'application/json')
  assert.deepEqual(post.body, {
    botId, botName: '巡检助手', scheduleId: 'daily', scheduleName: '日检',
    status: 'success', summary: '完成 token=[REDACTED]', timestamp: run.timestamp
  })
  await done.promise
  assert.equal(wb.scheduleHistory(botId, 'daily')[0].webhookStatus, 'success')
  assert.equal(wb.scheduleHistory(botId, 'daily')[0].webhookDetail, 'HTTP 200')
  await wb.close()

  const failed = Promise.withResolvers()
  const slow = Promise.withResolvers()
  const log = t.mock.method(console, 'warn', () => {})
  const other = workbench({ fetchFn: () => slow.promise })
  other.subscribe(botId, event => {
    if (event.type === 'routine' && event.run?.webhookStatus === 'failed') failed.resolve()
  })
  const success = await other.runScheduleNow(botId, plan.id)
  assert.equal(success.status, 'success')
  assert.throws(() => other.deleteBot(botId), { status: 409 })
  slow.reject(new Error('网络不可用'))
  await failed.promise
  const [latest] = other.scheduleHistory(botId, 'daily')
  assert.equal(latest.status, 'success')
  assert.equal(latest.webhookStatus, 'failed')
  assert.match(latest.webhookDetail, /网络错误/)
  assert.equal(log.mock.callCount(), 1)
})

test('保存与运行时均拒绝危险 Webhook，旧版数据库可迁移', async t => {
  const { root, workbench } = fixture(t)
  const fetchFn = t.mock.fn()
  const wb = workbench({ fetchFn })
  for (const webhookUrl of ['file:///invalid', 'javascript:void(0)', 'http://user:pw@example.org', 'https://', 'not-a-url',
    'http://127.0.0.1:3333', 'http://localhost', 'http://[::1]', 'http://169.254.169.254',
    'https://metadata.google.internal./', 'http://[::ffff:a9fe:a9fe]/', 'http://0xa9fea9fe/']) {
    assert.throws(() => wb.schedules(botId, [{ ...plan, webhookUrl }]), /Webhook/)
  }
  writeFileSync(join(root, 'bots', botId, 'schedules.json'), JSON.stringify([{ ...plan, webhookUrl: 'file:///invalid' }]))
  assert.throws(() => wb.runScheduleNow(botId, plan.id), /Webhook/)
  assert.equal(fetchFn.mock.callCount(), 0)
  await wb.close()

  const db = new DatabaseSync(join(root, 'memory.sqlite'))
  db.exec("DROP TABLE routine_runs; CREATE TABLE routine_runs(id TEXT PRIMARY KEY,bot_id TEXT,schedule_id TEXT,result TEXT); INSERT INTO routine_runs VALUES('old','ci-bot','daily','旧记录')")
  db.close()
  const migrated = workbench()
  assert.equal(migrated.scheduleHistory(botId, plan.id)[0].summary, '旧记录')
})

test('HTTP 立即运行与历史沿用鉴权，按需跳过检查并写入真实主线程', async t => {
  const { root, env, nowFn } = fixture(t)
  env.ANTIGRAVITY_SIDECAR_UI_TOKEN = randomUUID()
  env.AGY_BIN = join(root, 'fake.mjs')
  writeFileSync(env.AGY_BIN, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
if (!input.message.content.includes('检查运行结果')) process.exit(2)
console.log(JSON.stringify({ event: 'result', result: { response: '巡检已归档' } }))
`, { mode: 0o700 })
  const store = new Store(root)
  store.schedules(botId, [{ ...plan, enabled: false, precheck: { command: 'check', triggerOn: 'exit_nonzero' } }])
  store.close()
  const execFileFn = t.mock.fn(async () => ({ code: 0, stdout: '' }))
  const server = createPanelServer(env, { ports: { routineIo: { now: nowFn, execFile: execFileFn } } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const base = origin + '/api/bots/ci-bot/schedules/daily'
  const headers = { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }
  const post = (body, auth = headers) => fetch(base + '/run', { method: 'POST', headers: auth, body: JSON.stringify(body) })
  try {
    assert.equal((await post({}, {})).status, 401)
    assert.equal((await post({}, { ...headers, Origin: 'https://example.org' })).status, 403)
    assert.equal((await fetch(base + '/runs')).status, 401)
    assert.equal((await (await post({})).json()).run.status, 'skipped_precheck')
    assert.equal((await (await fetch(origin + '/api/bots/ci-bot/messages', { headers })).json()).messages.length, 0)
    assert.equal((await (await post({ skipPrecheck: true })).json()).run.status, 'success')
    assert.equal(execFileFn.mock.callCount(), 1)
    const { messages } = await (await fetch(origin + '/api/bots/ci-bot/messages', { headers })).json()
    assert.deepEqual(messages.map(row => row.role), ['user', 'assistant'])
    assert.equal(messages.at(-1).content, '巡检已归档')
    const { runs } = await (await fetch(base + '/runs', { headers })).json()
    assert.deepEqual(runs.map(row => row.status), ['success', 'skipped_precheck'])
    const detail = await (await fetch(origin + '/api/bots/ci-bot', { headers })).json()
    assert.equal(detail.bot.unreadCount, 1)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('同一分身同时到期的计划串行归档，不被后续轮询抢跑', async t => {
  const { workbench, advance } = fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const order = []
  const wb = workbench({
    runTurnFn: async ({ prompt }) => {
      order.push(prompt.split('\n')[0])
      if (order.length === 1) {
        started.resolve()
        await release.promise
      }
      return '完成'
    }
  })
  wb.schedules(botId, [plan, { ...plan, id: 'next', name: '复核' }])
  const initial = wb.tick()
  await started.promise
  advance(5000)
  await wb.tick()
  const activeCount = order.length
  release.resolve()
  await initial
  assert.equal(activeCount, 1)
  assert.deepEqual(order, ['定时巡检 · 日检', '定时巡检 · 复核'])
  assert.equal(wb.getBot(botId).unreadCount, 2)
  advance(55000)
  await wb.tick()
  assert.equal(wb.scheduleHistory(botId, 'next').length, 1)
  advance(5000)
  await wb.tick()
  assert.equal(wb.scheduleHistory(botId, 'next').length, 2)
})

test('首次引擎失败后不丢失输出变化，下一轮仍可重试', async t => {
  const { workbench } = fixture(t)
  let attempts = 0
  const wb = workbench({
    execFileFn: async () => ({ stdout: 'stable' }),
    runTurnFn: async () => {
      if (++attempts === 1) throw new Error('临时不可用')
      return '重试成功'
    }
  })
  wb.schedules(botId, [{ ...plan, precheck: checkOutput }])
  const statuses = []
  for (let i = 0; i < 3; i++) statuses.push((await wb.runScheduleNow(botId, plan.id)).status)
  assert.deepEqual(statuses, ['failed', 'success', 'skipped_precheck'])
  assert.equal(attempts, 2)
})

test('关闭工作台会撤销运行中的前置检查，此后不再触发', async t => {
  const { workbench, calls, advance } = fixture(t)
  const started = Promise.withResolvers()
  const wb = workbench({
    execFileFn: (_file, _args, { signal }) => {
      started.resolve(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    }
  })
  wb.schedules(botId, [{ ...plan, precheck: checkOutput }])
  wb.start()
  const signal = await started.promise
  await wb.close()
  assert.equal(signal.aborted, true)
  advance(60000)
  await wb.tick()
  const reopened = workbench()
  assert.equal(reopened.scheduleHistory(botId, plan.id).length, 1)
  assert.equal(reopened.scheduleHistory(botId, plan.id)[0].status, 'cancelled')
  assert.equal(calls.length, 0)
})

test('输出变化模式遇非零退出不触发、不更新基准，检查摘要保留脱敏后的 stderr', async t => {
  const { workbench, calls } = fixture(t)
  const sample = randomUUID()
  const output = { code: 7, stdout: '相同内容', stderr: '错误 token=' + sample }
  const wb = workbench({ execFileFn: async () => output })
  wb.schedules(botId, [{ ...plan, precheck: checkOutput }])
  const failed = await wb.runScheduleNow(botId, plan.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.summary, /退出码 7/)
  assert.match(failed.summary, /stderr · 错误 token=\[REDACTED\]/)
  assert.equal(calls.length, 0)
  output.code = 0
  assert.equal((await wb.runScheduleNow(botId, plan.id)).status, 'success')
  output.stdout = ''
  await wb.runScheduleNow(botId, plan.id)
  assert.match(calls[1].prompt, /stderr · 错误/)
  wb.schedules(botId, [{ ...plan, precheck: { ...checkOutput, triggerOn: 'exit_nonzero' } }])
  output.code = 2
  output.stdout = '检查结束'
  await wb.runScheduleNow(botId, plan.id)
  assert.match(calls[2].prompt, /检查结束[\s\S]*stderr · 错误/)
  assert.ok(!JSON.stringify(wb.listMessages(botId)).includes(sample))
  assert.equal(wb.scheduleHistory(botId, plan.id, -1).length, 1)
})

test('HTTP 前置检查正在运行时拒绝删除分身，结束后解锁', { timeout: 6000 }, async t => {
  const { root, env } = fixture(t)
  env.ANTIGRAVITY_SIDECAR_UI_TOKEN = randomUUID()
  const store = new Store(root)
  store.schedules(botId, [{ ...plan, enabled: false, precheck: { command: 'check', triggerOn: 'exit_nonzero' } }])
  store.close()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const server = createPanelServer(env, {
    ports: { routineIo: { execFile: () => { entered.resolve(); return release.promise } } }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/bots/' + botId
  const headers = { 'X-Sidecar-Token': env.ANTIGRAVITY_SIDECAR_UI_TOKEN }
  const remove = () => fetch(base, { method: 'DELETE', headers })
  try {
    const pending = fetch(base + '/schedules/daily/run', { method: 'POST', headers })
    await entered.promise
    assert.equal((await remove()).status, 409)
    release.resolve({ code: 0 })
    assert.equal((await (await pending).json()).run.status, 'skipped_precheck')
    assert.equal((await remove()).status, 200)
  } finally {
    release.resolve({ code: 0 })
    await new Promise(resolve => server.close(resolve))
  }
})

test('损坏的分身配置不阻断其他分身，串行任务前一项报错后继续执行', async t => {
  const { root, workbench, calls } = fixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const wb = workbench({
    onUpdate(run) {
      if (run.scheduleId === plan.id) throw new Error('模拟通知异常')
    }
  })
  wb.createBot({ id: 'broken', name: '异常分身' })
  writeFileSync(join(root, 'bots', 'broken', 'bot.json'), '{')
  wb.schedules(botId, [plan, { ...plan, id: 'next' }])
  await wb.tick()
  assert.equal(calls.length, 2)
  assert.equal(wb.scheduleHistory(botId, 'next')[0].status, 'success')
  assert.equal(warn.mock.callCount(), 2)
})
