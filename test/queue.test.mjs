import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorkbench } from '../src/workbench/index.mjs'
import { createEngineRuntime } from '../src/engines/index.mjs'
import { Store } from '../src/store/index.mjs'

const id = 'ci-bot'
const message = content => ({ content, stream: true })

function fixture(t, driver = {}, routineIo) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-queue-'))
  const turns = []
  const ports = { routineIo, drivers: [{
    id: 'agy', probe: async () => ({ available: true }), listModels: async () => [], abortTurn() {},
    runTurn(ctx) {
      const pending = Promise.withResolvers()
      ctx.signal.addEventListener('abort', () => pending.reject(ctx.signal.reason), { once: true })
      turns.push({ ...ctx, finish: text => pending.resolve({ text }), fail: pending.reject })
      return pending.promise
    }, ...driver
  }] }
  const open = () => createWorkbench({ dataDir, syncRoot: join(dataDir, 'plugin'), ports })
  let wb = open()
  t.after(async () => {
    await wb.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { wb, dataDir, turns, async reopen() { await wb.close(); wb = open(); return wb } }
}

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail('等待队列状态超时')
}

test('忙时原回合继续，队列脱敏、分身隔离、重启保留，删除分身同步清理', async t => {
  const { wb, dataDir, reopen, turns } = fixture(t)
  wb.createBot({ id: 'other', name: '其他' })
  await wb.postMessage(id, message('先执行'))
  const secret = randomUUID()
  const first = await wb.postMessage(id, {
    content: 'token=' + secret,
    mentions: [{ type: 'bot', id: 'other', mode: 'relay', relayMessage: '转达' }]
  })
  assert.equal(first.status, 'queued')
  assert.equal(first.queued, true)
  assert.equal(first.item.content, 'token=[REDACTED]')
  assert.equal(first.item.mentions[0].relayMessage, '转达')
  const second = await wb.postMessage(id, message('第二条'))
  assert.ok(first.item.seq < second.item.seq)
  assert.deepEqual(second.queue, [first.item, second.item])
  assert.deepEqual(wb.subscribe(id, () => {}).snapshot.queue, second.queue)
  assert.deepEqual(wb.listQueue('other'), [])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].signal.aborted, false)
  assert.throws(() => wb.deleteBot(id), { status: 409 })
  for (const file of readdirSync(dataDir).filter(file => file.startsWith('memory.sqlite'))) {
    assert.ok(!readFileSync(join(dataDir, file)).includes(secret))
  }
  const next = await reopen()
  assert.deepEqual(next.listQueue(id), second.queue)
  next.deleteBot(id)
  next.createBot({ id, name: '同名新分身' })
  assert.deepEqual(next.listQueue(id), [])
})

test('完成、异常和停止都按 FIFO 继续，引用到执行时才读取，仅完整后台回复计未读', async t => {
  const { wb, turns } = fixture(t)
  t.mock.method(console, 'warn', () => {})
  wb.createBot({ id: 'other', name: '来源' })
  await wb.postMessage(id, message('开头'))
  const a = await wb.postMessage(id, message('一'))
  const b = await wb.postMessage(id, message('二'))
  const c = await wb.postMessage(id, message('三'))
  const d = await wb.postMessage(id, message('四'))
  wb.editQueuedMessage(id, a.item.id, { content: '先读', mentions: [{ type: 'bot', id: 'other', mode: 'read' }] })
  wb.removeQueuedMessage(id, b.item.id)
  await wb.postMessage('other', { content: '后来补充' })
  turns[0].finish('第一轮')
  await until(() => turns.length === 2)
  assert.match(turns[1].context, /后来补充/)
  assert.throws(() => wb.editQueuedMessage(id, a.item.id, { content: '已出队' }), { status: 404 })
  assert.deepEqual(wb.listQueue(id), [c.item, d.item])
  turns[1].fail(new Error('模拟引擎失败'))
  await until(() => turns.length === 3)
  wb.abortTurn(id)
  await until(() => turns.length === 4)
  turns[3].finish('最后一轮')
  await until(() => wb.getBot(id).unreadCount === 2)
  assert.deepEqual(turns.map(turn => turn.prompt), ['开头', '先读', '三', '四'])
  assert.deepEqual(wb.listQueue(id), [])
})

test('关闭期间不出队，重新启动后继续剩余消息，纯传话不会卡住后续回合', async t => {
  const { wb, reopen, turns } = fixture(t)
  wb.createBot({ id: 'other', name: '收信人' })
  await wb.postMessage(id, message('当前'))
  await wb.postMessage(id, { content: '传话', mentions: [{ type: 'bot', id: 'other', mode: 'relay' }] })
  await wb.postMessage(id, message('继续'))
  const next = await reopen()
  assert.equal(turns.length, 1)
  next.start()
  await until(() => turns.length === 3)
  assert.deepEqual(turns.map(turn => turn.bot.id), [id, 'other', id])
  assert.match(turns[1].prompt, /传话/)
  assert.equal(turns[2].prompt, '继续')
  assert.deepEqual(next.listQueue(id), [])
})

test('巡检前置检查期间入队，跳过巡检也会恢复发送', async t => {
  const gate = Promise.withResolvers()
  const { wb, turns } = fixture(t, {}, { execFile: () => gate.promise })
  t.after(() => gate.resolve({ code: 0, stdout: '' }))
  wb.schedules(id, [{ id: 'check', name: '前置', enabled: false, cron: '* * * * *', prompt: '检查',
    precheck: { command: 'echo ok', triggerOn: 'exit_nonzero' } }])
  const job = wb.runScheduleNow(id, 'check')
  const queued = await wb.postMessage(id, message('稍后执行'))
  gate.resolve({ code: 0, stdout: '' })
  assert.equal(queued.status, 'queued')
  assert.equal((await job).status, 'skipped_precheck')
  await until(() => turns.length === 1)
  assert.equal(turns[0].prompt, '稍后执行')
})

test('原生加塞只注入指定消息及引用，回合与剩余顺序不变，重复点击不重发', async t => {
  const injected = []
  const ack = Promise.withResolvers()
  const { wb, turns } = fixture(t, {
    steerTurn(runId, { content, context }) {
      injected.push({ runId, content, context })
      return ack.promise
    }
  })
  wb.createBot({ id: 'other', name: '来源' })
  await wb.postMessage('other', { content: '参考信息' })
  const active = await wb.postMessage(id, message('原始任务'))
  const a = await wb.postMessage(id, message('一'))
  const b = await wb.postMessage(id, { ...message('二'), mentions: [{ type: 'bot', id: 'other' }] })
  const c = await wb.postMessage(id, message('三'))
  const pending = wb.steerQueuedMessage(id, b.item.id)
  await assert.rejects(async () => wb.steerQueuedMessage(id, b.item.id), { status: 409 })
  assert.throws(() => wb.removeQueuedMessage(id, b.item.id), { status: 409 })
  assert.equal(injected.length, 1)
  assert.equal(injected[0].runId, active.runId)
  assert.equal(injected[0].content, '二')
  assert.match(injected[0].context, /参考信息/)
  ack.resolve({ ok: true })
  const result = await pending
  assert.equal(result.runId, active.runId)
  assert.deepEqual(result.queue, [a.item, c.item])
  assert.equal(turns[0].signal.aborted, false)
  assert.deepEqual(wb.listMessages(id).map(row => row.content), ['原始任务', '二'])
  turns[0].finish('已完成')
  await until(() => turns.length === 2)
  turns[1].finish('第一条')
  await until(() => turns.length === 3)
  assert.deepEqual(turns.map(turn => turn.prompt), ['原始任务', '一', '三'])
})

test('回合刚结束时加塞直接启动新回合，排在自动出队前且不重复', async t => {
  const { wb, turns } = fixture(t)
  const done = Promise.withResolvers()
  wb.subscribe(id, event => { if (event.type === 'done') done.resolve() })
  await wb.postMessage(id, message('开头'))
  const a = await wb.postMessage(id, message('一'))
  const b = await wb.postMessage(id, message('二'))
  turns[0].finish('原回合正常结束')
  await done.promise
  const result = await wb.steerQueuedMessage(id, b.item.id)
  assert.deepEqual(result.queue, [a.item])
  assert.equal(turns[1].prompt, '二')
  await assert.rejects(async () => wb.steerQueuedMessage(id, b.item.id), { status: 404 })
  turns[1].finish('已加塞')
  await until(() => turns.length === 3)
  assert.deepEqual(turns.map(turn => turn.prompt), ['开头', '二', '一'])
})

test('驱动拒绝热注入时续接已知会话，片段脱敏且不计为完整未读回复', async t => {
  const { wb, turns } = fixture(t, { async steerTurn() { throw new Error('暂不可注入') } })
  await wb.postMessage(id, message('原始任务'))
  turns[0].onSession('session-1')
  turns[0].onDelta('片段 token=' + randomUUID())
  const b = await wb.postMessage(id, message('优先'))
  await wb.steerQueuedMessage(id, b.item.id)
  assert.equal(turns[0].signal.aborted, true)
  assert.equal(turns[1].engineSessionId, 'session-1')
  assert.equal(turns[1].prompt, '优先')
  assert.equal(wb.listMessages(id)[1].content, '片段 token=[REDACTED]')
  assert.equal(wb.listMessages(id)[1].interrupted, true)
  assert.equal(wb.getBot(id).unreadCount, 0)
})

test('加塞确认返回前原回合自然结束，拒绝注入后保留原终稿并只启动一次新回合', async t => {
  const ack = Promise.withResolvers()
  const { wb, turns } = fixture(t, { steerTurn: () => ack.promise })
  await wb.postMessage(id, message('原始任务'))
  const a = await wb.postMessage(id, message('稍后执行'))
  const b = await wb.postMessage(id, message('优先执行'))
  const pending = wb.steerQueuedMessage(id, b.item.id)
  turns[0].finish('正常终稿')
  await delay(10)
  ack.resolve(false)
  const result = await pending
  assert.deepEqual(result.queue, [a.item])
  assert.equal(turns[0].signal.aborted, false)
  assert.equal(turns[1].prompt, '优先执行')
  assert.deepEqual(wb.listMessages(id).map(m => m.content), ['原始任务', '正常终稿', '优先执行'])
  assert.equal(wb.getBot(id).unreadCount, 1)
})

test('出队前引用失效保留原项，修正引用后自动继续', async t => {
  const { wb, turns } = fixture(t)
  const failed = Promise.withResolvers()
  wb.subscribe(id, e => { if (e.type === 'queue' && e.error) failed.resolve(e.queue) })
  await wb.postMessage(id, message('开头'))
  const item = await wb.postMessage(id, message('查看 @bot:missing'))
  turns[0].finish('完成')
  assert.deepEqual(await failed.promise, [item.item])
  wb.editQueuedMessage(id, item.item.id, { content: '已修正' })
  await until(() => turns.length === 2)
  assert.equal(turns[1].prompt, '已修正')
  assert.equal(wb.listQueue(id).length, 0)
})

test('引擎网关可独立加塞，未提供队列时也能保存用户消息并续接', async t => {
  const calls = []
  const runtime = createEngineRuntime({ drivers: [{
    id: 'agy', probe: async () => ({}), listModels: async () => [], abortTurn() {},
    runTurn({ prompt, signal, onSession, engineSessionId }) {
      calls.push({ prompt, engineSessionId })
      if (calls.length > 1) return { text: '已续接' }
      onSession('session-first')
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    }
  }] })
  const dir = mkdtempSync(join(tmpdir(), 'agy-steer-'))
  const store = new Store(dir)
  t.after(async () => {
    await runtime.abortAll()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = runtime.startTurn({ store, bot: store.getBot(id), prompt: '原始任务' })
  const stopped = assert.rejects(first.completed, { name: 'AbortError' })
  const second = await runtime.steerTurn(first.runId, { content: '新任务' })
  await stopped
  assert.equal((await second.completed).text, '已续接')
  assert.equal(calls[1].engineSessionId, 'session-first')
  assert.deepEqual(store.messages(id).map(m => m.content), ['原始任务', '新任务', '已续接'])
})

test('巡检前置检查和执行期间均拒绝加塞，私聊只在巡检结束后发送', async t => {
  const gate = Promise.withResolvers()
  const inject = t.mock.fn(() => true)
  const { wb, turns } = fixture(t, { steerTurn: inject }, { execFile: () => gate.promise })
  wb.schedules(id, [{ id: 'check', name: '前置', enabled: false, cron: '* * * * *', prompt: '检查',
    precheck: { command: 'echo ok', triggerOn: 'stdout_changed' } }])
  const job = wb.runScheduleNow(id, 'check')
  const { item } = await wb.postMessage(id, message('私聊'))
  try {
    await assert.rejects(wb.steerQueuedMessage(id, item.id), { status: 409, message: /巡检/ })
  } finally {
    gate.resolve({ code: 0, stdout: '已变化' })
  }
  await until(() => turns.length > 0)
  await assert.rejects(wb.steerQueuedMessage(id, item.id), { status: 409, message: /巡检/ })
  assert.equal(inject.mock.callCount(), 0)
  assert.equal(turns[0].signal.aborted, false)
  assert.deepEqual(wb.listQueue(id), [item])
  turns[0].finish('巡检摘要')
  assert.equal((await job).summary, '巡检摘要')
  await until(() => turns.length === 2)
  assert.equal(turns[1].prompt, '私聊')
})

test('引擎网关区分巡检和对话，不允许绕过工作台直接向巡检注入消息', async t => {
  const { dataDir } = fixture(t)
  const store = new Store(dataDir)
  t.after(() => store.close())
  const done = Promise.withResolvers()
  const runtime = createEngineRuntime({ drivers: [{
    id: 'agy', probe: async () => ({}), listModels: async () => [], abortTurn() {},
    runTurn: () => done.promise, steerTurn: () => true
  }] })
  const job = runtime.startTurn({ store, bot: store.getBot(id), prompt: '任务', routine: true })
  try {
    assert.equal(runtime.currentTurn(id).kind, 'routine')
    await assert.rejects(runtime.steerTurn(job.runId, { content: '私聊' }), { status: 409 })
  } finally {
    done.resolve({ text: '巡检报告' })
    await job.completed
  }
  const chat = runtime.startTurn({ store, bot: store.getBot(id), prompt: '私聊' })
  assert.equal(runtime.currentTurn(id).kind, 'conversation')
  await chat.completed
})

test('驱动未明确确认时零增量续接，保存会话且不写空片段', async t => {
  for (const response of [undefined, null, {}, { accepted: false }]) {
    const { wb, turns } = fixture(t, { steerTurn: () => response })
    await wb.postMessage(id, message('开头'))
    turns[0].onSession('known-thread')
    const { item } = await wb.postMessage(id, message('优先'))
    await wb.steerQueuedMessage(id, item.id)
    assert.equal(turns.length, 2)
    assert.equal(turns[1].engineSessionId, 'known-thread')
    assert.equal(turns[1].prompt, '优先')
    assert.deepEqual(wb.listMessages(id).map(m => m.content), ['开头', '优先'])
    assert.deepEqual(wb.listQueue(id), [])
  }
})

test('热注入确认与终稿同时到达，先入账用户消息再写终稿', async t => {
  const ack = Promise.withResolvers()
  const { wb, turns } = fixture(t, { steerTurn: () => ack.promise })
  await wb.postMessage(id, message('开头'))
  const { item } = await wb.postMessage(id, message('补充'))
  const pending = wb.steerQueuedMessage(id, item.id)
  turns[0].finish('终稿')
  ack.resolve({ accepted: true })
  await pending
  await until(() => wb.listMessages(id).length === 3)
  assert.deepEqual(wb.listMessages(id).map(m => m.content), ['开头', '补充', '终稿'])
  assert.equal(turns.length, 1)
})

test('加塞入账异常独立报错，不能吞掉已完成的原回合终稿', async t => {
  const { dataDir } = fixture(t)
  const store = new Store(dataDir)
  t.after(() => store.close())
  const warn = t.mock.method(console, 'warn', () => {})
  const done = Promise.withResolvers()
  const ack = Promise.withResolvers()
  const runtime = createEngineRuntime({ drivers: [{
    id: 'agy', probe: async () => ({}), listModels: async () => [], abortTurn() {},
    runTurn: () => done.promise, steerTurn: () => ack.promise
  }] })
  const job = runtime.startTurn({ store, bot: store.getBot(id), prompt: '开头' })
  const injection = runtime.steerTurn(job.runId, { content: '补充', acceptMessage() { throw new Error('入账异常') } })
  done.resolve({ text: '已完成' })
  ack.resolve(true)
  const [chat, steer] = await Promise.allSettled([job.completed, injection])
  assert.equal(steer.status, 'rejected')
  assert.equal(chat.status, 'fulfilled')
  assert.equal(store.messages(id).at(-1).content, '已完成')
  assert.ok(warn.mock.callCount())
})

test('原回合结束时非队首加塞引用失效，仍会唤醒队首并提示失败原因', async t => {
  const { wb, turns } = fixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const errors = []
  wb.subscribe(id, e => { if (e.type === 'queue' && e.error) errors.push(e.error) })
  await wb.postMessage(id, message('开头'))
  await wb.postMessage(id, message('队首'))
  const failed = await wb.postMessage(id, message('引用 @bot:missing'))
  turns[0].finish('终稿')
  await assert.rejects(wb.steerQueuedMessage(id, failed.item.id), { status: 404 })
  await until(() => turns.length === 2)
  assert.equal(turns[1].prompt, '队首')
  turns[1].finish('结束')
  await until(() => errors.length)
  assert.match(errors[0], /不存在/)
  assert.ok(warn.mock.callCount() >= 1)
  assert.deepEqual(wb.listQueue(id), [failed.item])
})

test('非流式消息入队后重启仍只落盘一次，编辑支持版本冲突提示', async t => {
  const { wb, reopen, turns } = fixture(t)
  await wb.postMessage(id, message('开头'))
  const { item } = await wb.postMessage(id, { content: '只保存' })
  const patch = { content: '已修改', updatedAt: item.updatedAt }
  const edited = wb.editQueuedMessage(id, item.id, patch)
  assert.notEqual(edited.item.updatedAt, item.updatedAt)
  assert.throws(() => wb.editQueuedMessage(id, item.id, patch), { status: 409 })
  const next = await reopen()
  next.start()
  await until(() => !next.listQueue(id).length)
  assert.deepEqual(next.listMessages(id).map(m => m.content), ['开头', '已修改'])
  assert.equal(turns.length, 1)
  assert.throws(() => next.editQueuedMessage(id, item.id, patch), { status: 404 })
})

test('队列拒绝含凭据的引用与无效元数据，存储层能区分过期版本和已出队', async t => {
  const { wb, dataDir } = fixture(t)
  await wb.postMessage(id, message('开头'))
  for (const ref of [{ id: 'sk-' + randomUUID() }, { id: 'other', relayMessage: 'token=' + randomUUID() }]) {
    assert.throws(() => wb.postMessage(id, { ...message('补充'), mentions: [{ type: 'bot', ...ref }] }), { status: 400 })
  }
  const store = new Store(dataDir)
  t.after(() => store.close())
  const data = { content: '有效项', mentions: [], hopCount: 0 }
  for (const invalid of [{ mentions: {} }, { hopCount: -1 }, { hopCount: 0.1 }]) {
    assert.throws(() => store.queue.enqueue(id, { ...data, ...invalid }), { status: 400 })
  }
  const original = store.queue.enqueue(id, data)
  store.queue.edit(id, original, data)
  assert.throws(() => store.queue.edit(id, original, data), { status: 409 })
  store.queue.remove(id, original.id)
  assert.throws(() => store.queue.edit(id, original, data), { status: 404 })
})
