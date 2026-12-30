import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventHub } from '../src/workbench/event-hub.mjs'
import { createWorkbench } from '../src/workbench/index.mjs'
import { createEngineRuntime } from '../src/engines/index.mjs'
import { createPanelServer } from '../src/server/index.mjs'
import { createInMemoryWakeAdapter, sendBotSignal } from '../src/host-sync/signal.mjs'
import { once } from 'node:events'

function makeSandbox(t, prefix = 'agy-wb-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const dataDir = join(root, 'data')
  const syncRoot = join(root, 'plugin')
  const brainDirs = [join(root, 'brain')]
  const env = { PLUGIN_DATA: dataDir, PLUGIN_ROOT: syncRoot, HOME: root, PATH: process.env.PATH }
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, dataDir, syncRoot, brainDirs, env }
}

function controlledDriver(id, handler) {
  return {
    id,
    label: '桩-' + id,
    presets: ['stub-model'],
    probe: async () => ({ available: true, version: '1.0.0' }),
    listModels: async () => ['stub-model'],
    runTurn: handler,
    abortTurn() {}
  }
}

test('后台对话与传话的助手回复逐条累计未读，重开保留，回执不计入', async t => {
  const options = { ...makeSandbox(t), ports: { drivers: [controlledDriver('agy', async () => ({ text: '收到' }))] } }
  const wb = createWorkbench(options)
  t.after(() => wb.close())
  wb.createBot({ id: 'sender', name: '发信人' })
  await wb.postMessage('ci-bot', { content: '检查', stream: true })
  assert.equal(wb.listMessages('ci-bot').at(-1).role, 'assistant')
  assert.equal(wb.getBot('ci-bot').unreadCount, 1)
  const receipt = await wb.postMessage('sender', { content: '@bot:ci-bot', relayMessage: '再查一次' })
  assert.equal(receipt.receipts[0].status, 'awakened')
  assert.equal(wb.getBot('sender').unreadCount, 0)
  assert.equal(wb.getBot('ci-bot').unreadCount, 2)
  await wb.close()
  const reopened = createWorkbench(options)
  t.after(() => reopened.close())
  assert.equal(reopened.getBot('ci-bot').unreadCount, 2)
  reopened.deleteBot('ci-bot')
  reopened.createBot({ id: 'ci-bot', name: '新分身' })
  assert.equal(reopened.getBot('ci-bot').unreadCount, 0)
})

test('传话按回复完成时的查看者判断未读，最后一个订阅退出后才累计', async t => {
  let reply
  const wb = createWorkbench({
    ...makeSandbox(t),
    ports: { drivers: [controlledDriver('agy', () => reply.promise)] }
  })
  t.after(async () => {
    reply?.resolve({ text: '结束' })
    await wb.close()
  })
  function relay() {
    reply = Promise.withResolvers()
    return wb.sendToTarget({ targetType: 'bot', targetId: 'ci-bot', message: '检查', wait: true })
  }

  const first = relay()
  const viewer = wb.subscribe('ci-bot', () => {})
  assert.equal(viewer.snapshot.status, 'running')
  const another = wb.subscribe('ci-bot', () => {})
  viewer.unsubscribe()
  reply.resolve({ text: '仍有人查看' })
  assert.equal((await first).status, 'awakened')
  assert.equal(wb.getBot('ci-bot').unreadCount, 0)

  const second = relay()
  another.unsubscribe()
  reply.resolve({ text: '已全部切走' })
  assert.equal((await second).status, 'awakened')
  assert.equal(wb.getBot('ci-bot').unreadCount, 1)
})

test('同进程并发运行两个 Workbench 实例，驱动注册、活跃回合与中止完全隔离', async t => {
  const boxA = makeSandbox(t, 'agy-wb-a-')
  const boxB = makeSandbox(t, 'agy-wb-b-')
  const startedA = Promise.withResolvers()
  const startedB = Promise.withResolvers()
  const releaseB = Promise.withResolvers()
  let abortedA = false
  let abortedB = false

  const wbA = createWorkbench({
    dataDir: boxA.dataDir, syncRoot: boxA.syncRoot, env: boxA.env,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ signal, onDelta }) => {
          onDelta('A-片段')
          startedA.resolve()
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              abortedA = true
              reject(new DOMException('已停止', 'AbortError'))
            }, { once: true })
          })
        }),
        controlledDriver('only-a', async () => ({ text: '来自A专属驱动' }))
      ]
    }
  })
  const wbB = createWorkbench({
    dataDir: boxB.dataDir, syncRoot: boxB.syncRoot, env: boxB.env,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ signal, onDelta }) => {
          signal.addEventListener('abort', () => { abortedB = true }, { once: true })
          onDelta('B-片段')
          startedB.resolve()
          await releaseB.promise
          return { text: 'B-完整回复' }
        })
      ]
    }
  })
  t.after(async () => {
    releaseB.resolve()
    await Promise.all([wbA.close(), wbB.close()])
  })

  const enginesA = await wbA.probeEngines()
  const enginesB = await wbB.probeEngines()
  assert.ok(enginesA.some(item => item.id === 'only-a'))
  assert.ok(!enginesB.some(item => item.id === 'only-a'))

  const doneA = Promise.withResolvers()
  const doneB = Promise.withResolvers()
  wbA.subscribe('ci-bot', event => { if (event.type === 'done') doneA.resolve(event) })
  wbB.subscribe('ci-bot', event => { if (event.type === 'done') doneB.resolve(event) })

  const turnA = await wbA.postMessage('ci-bot', { content: '任务A', stream: true })
  const turnB = await wbB.postMessage('ci-bot', { content: '任务B', stream: true })
  await Promise.all([startedA.promise, startedB.promise])
  assert.notEqual(turnA.runId, turnB.runId)

  // 中止 A 的 ci-bot 不影响 B 的同名 ci-bot
  const stopping = wbA.abortTurn('ci-bot', turnA.runId)
  assert.equal(stopping.status, 'stopping')
  assert.equal((await doneA.promise).status, 'aborted')
  assert.equal(abortedA, true)
  assert.equal(abortedB, false)
  assert.equal(wbB.subscribe('ci-bot', () => {}).snapshot.status, 'running')

  releaseB.resolve()
  assert.equal((await doneB.promise).status, 'completed')
  assert.equal(wbB.listMessages('ci-bot').at(-1).content, 'B-完整回复')
  assert.equal(wbA.listMessages('ci-bot').length, 1)
})

test('deleteBot 在回合运行中、定时巡检中与 Webhook 在途中均返回 409；空闲后删库、关订阅、清错并同步宿主', async t => {
  const box = makeSandbox(t)
  const turnStarted = Promise.withResolvers()
  const turnRelease = Promise.withResolvers()
  const precheckStarted = Promise.withResolvers()
  const precheckRelease = Promise.withResolvers()
  const webhookStarted = Promise.withResolvers()
  const webhookRelease = Promise.withResolvers()
  const webhookDone = Promise.withResolvers()
  let shouldFailTurn = false

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    allowLoopbackWebhook: true,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ prompt }) => {
          if (shouldFailTurn) {
            shouldFailTurn = false
            throw new Error('模拟失败 token=' + randomUUID())
          }
          if (prompt.includes('阻塞回合')) {
            turnStarted.resolve()
            await turnRelease.promise
          }
          return { text: '完成' }
        })
      ],
      routineIo: {
        now: () => Date.parse('2026-12-27T16:00:00Z'),
        execFile: async () => {
          precheckStarted.resolve()
          return precheckRelease.promise
        },
        fetch: async () => {
          webhookStarted.resolve()
          await webhookRelease.promise
          return { ok: true, status: 200, body: { cancel: async () => {} } }
        }
      }
    }
  })
  t.after(async () => {
    turnRelease.resolve()
    precheckRelease.resolve({ code: 0, stdout: '' })
    webhookRelease.resolve()
    await wb.close()
  })

  wb.createBot({ id: 'worker', name: '业务分身' })
  assert.ok(existsSync(join(box.syncRoot, 'agents', 'bot-worker.md')))

  // 1) 回合运行中删除 -> 409
  const turnDone = Promise.withResolvers()
  let subClosed = false
  const received = []
  const sub = wb.subscribe('worker', event => {
    received.push(event)
    if (event.type === 'done') turnDone.resolve(event)
    if (event.type === 'routine' && event.run?.webhookStatus === 'success') webhookDone.resolve()
  }, { onClose: () => { subClosed = true } })

  await wb.postMessage('worker', { content: '阻塞回合', stream: true })
  await turnStarted.promise
  assert.throws(() => wb.deleteBot('worker'), { status: 409 })
  turnRelease.resolve()
  await turnDone.promise

  // 2) 巡检前置检查执行中删除 -> 409
  wb.schedules('worker', [{
    id: 'check', name: '巡检', enabled: true, cron: '* * * * *', timezone: 'UTC',
    precheck: { command: 'echo ok', triggerOn: 'exit_nonzero' },
    prompt: '核查状态', webhookUrl: 'http://127.0.0.1:43210/hook'
  }])
  const runningRoutine = wb.runScheduleNow('worker', 'check')
  await precheckStarted.promise
  assert.throws(() => wb.deleteBot('worker'), { status: 409 })

  // 3) 前置检查触发引擎完成、Webhook 在途中删除 -> 409
  precheckRelease.resolve({ code: 1, stdout: 'changed' })
  assert.equal((await runningRoutine).status, 'success')
  await webhookStarted.promise
  assert.throws(() => wb.deleteBot('worker'), { status: 409 })
  webhookRelease.resolve()
  await webhookDone.promise

  // 4) 先制造一次错误进入 lastError，再验证空闲删除会关闭订阅、清理错误缓存并同步宿主
  t.mock.method(console, 'warn', () => {})
  const errDone = Promise.withResolvers()
  wb.subscribe('worker', event => { if (event.type === 'done') errDone.resolve(event) })
  shouldFailTurn = true
  await wb.postMessage('worker', { content: '触发错误', stream: true })
  await errDone.promise
  assert.match(wb.subscribe('worker', () => {}).snapshot.lastError, /REDACTED/)

  const deleted = wb.deleteBot('worker')
  assert.equal(deleted.ok, true)
  assert.equal(deleted.sync.ok, true)
  assert.equal(subClosed, true)
  assert.ok(!existsSync(join(box.syncRoot, 'agents', 'bot-worker.md')))
  sub.unsubscribe()

  // 重建同名分身后不应残留旧错误缓存或收到旧订阅推送
  const countBefore = received.length
  wb.createBot({ id: 'worker', name: '新分身' })
  const freshSnap = wb.subscribe('worker', () => {}).snapshot
  assert.equal(freshSnap.lastError, undefined)
  assert.equal(freshSnap.messages.length, 0)
  const freshDone = Promise.withResolvers()
  wb.subscribe('worker', event => { if (event.type === 'done') freshDone.resolve(event) })
  await wb.postMessage('worker', { content: '新消息', stream: true })
  assert.equal((await freshDone.promise).status, 'completed')
  assert.equal(received.length, countBefore)
})

test('subscribe 同步返回准确重连快照（脱敏增量 + 活动文案 + 历史消息 + 最近错误），新回合自动清错', async t => {
  const box = makeSandbox(t)
  const secret = randomUUID()
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  let mode = 'stream'

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ onActivity, onDelta }) => {
          if (mode === 'error') throw new Error('执行报错 api_key=' + secret)
          onActivity('正在检索 token=' + secret)
          onDelta('前缀 ')
          onDelta('token=' + secret)
          paused.resolve()
          await release.promise
          return { text: '前缀 token=' + secret + ' 结束' }
        })
      ]
    }
  })
  t.after(() => wb.close())

  const done1 = Promise.withResolvers()
  wb.subscribe('ci-bot', event => { if (event.type === 'done') done1.resolve(event) })
  const run = await wb.postMessage('ci-bot', { content: '第一轮', stream: true })
  await paused.promise

  const reconnect = wb.subscribe('ci-bot', () => {})
  assert.equal(reconnect.snapshot.status, 'running')
  assert.equal(reconnect.snapshot.runId, run.runId)
  assert.equal(reconnect.snapshot.userMessage.content, '第一轮')
  assert.equal(reconnect.snapshot.partial, '前缀 token=[REDACTED]')
  assert.ok(!reconnect.snapshot.partial.includes(secret))
  assert.equal(reconnect.snapshot.activity, '正在生成回复…')
  assert.equal(typeof reconnect.snapshot.startedAt, 'number')
  assert.equal(reconnect.snapshot.messages.length, 1)
  assert.equal(reconnect.snapshot.lastError, undefined)
  reconnect.unsubscribe()

  release.resolve()
  assert.equal((await done1.promise).status, 'completed')

  // 制造一次错误，检查重连快照包含脱敏后的 lastError
  t.mock.method(console, 'warn', () => {})
  mode = 'error'
  const done2 = Promise.withResolvers()
  wb.subscribe('ci-bot', event => { if (event.type === 'done') done2.resolve(event) })
  await wb.postMessage('ci-bot', { content: '第二轮', stream: true })
  assert.equal((await done2.promise).status, 'error')

  const afterError = wb.subscribe('ci-bot', () => {})
  assert.equal(afterError.snapshot.status, 'idle')
  assert.match(afterError.snapshot.lastError, /api_key=\[REDACTED\]/)
  assert.ok(!afterError.snapshot.lastError.includes(secret))
  afterError.unsubscribe()

  // 开启新一轮立即自动清除 lastError
  mode = 'ok'
  const done3 = Promise.withResolvers()
  wb.subscribe('ci-bot', event => { if (event.type === 'done') done3.resolve(event) })
  const okTurn = await wb.postMessage('ci-bot', { content: '第三轮', stream: true })
  assert.equal(okTurn.status, 'running')
  assert.equal(wb.subscribe('ci-bot', () => {}).snapshot.lastError, undefined)
  await done3.promise
  assert.equal(wb.subscribe('ci-bot', () => {}).snapshot.lastError, undefined)

  // markRead 通过订阅广播未读归零
  const states = []
  wb.subscribe('ci-bot', event => { if (event.type === 'bot-state') states.push(event) })
  wb.markRead('ci-bot')
  assert.equal(states.length, 1)
  assert.equal(states[0].unreadCount, 0)
})

test('HostSessionPort 覆盖成功、未确认与离线入队全分支，WakePort 内存适配器与 sendToTarget(wait: true) 一致', async t => {
  const box = makeSandbox(t)
  const delivered = []
  let nextOutcome = { ok: true, status: 'awakened', reason: '宿主已送达' }

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, brainDirs: box.brainDirs, env: box.env,
    ports: {
      drivers: [controlledDriver('agy', async ({ prompt }) => ({ text: '已处理：' + prompt.split('\n').at(-1) }))],
      hostSession: {
        async deliver(req) {
          delivered.push(req)
          if (nextOutcome instanceof Error) throw nextOutcome
          return nextOutcome
        }
      }
    }
  })
  t.after(() => wb.close())

  // 1) HostSessionPort 成功
  const okRes = await wb.sendToTarget({
    sourceBotId: 'ci-bot', targetType: 'session', targetId: 'chat-a', message: '请核对'
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.status, 'awakened')
  assert.equal(delivered.length, 1)
  assert.equal(wb.listOutbox().length, 0)

  // 2) HostSessionPort 未确认（不重复入队）
  nextOutcome = { ok: false, status: 'delivery_unconfirmed', reason: '回执无法解析' }
  const unconfirmed = await wb.sendToTarget({
    sourceBotId: 'ci-bot', targetType: 'session', targetId: 'chat-a', message: '二次核对'
  })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.status, 'delivery_unconfirmed')
  assert.equal(wb.listOutbox().length, 0)

  // 3) HostSessionPort 离线/异常 -> 脱敏入队
  const secret = randomUUID()
  nextOutcome = new Error('连接断开')
  const queued = await wb.sendToTarget({
    sourceBotId: 'ci-bot', targetType: 'session', targetId: 'chat-a', message: '离线 token=' + secret
  })
  assert.equal(queued.ok, false)
  assert.equal(queued.status, 'queued_offline')
  assert.equal(wb.listOutbox().length, 1)
  assert.equal(wb.listOutbox()[0].message, '离线 token=[REDACTED]')

  // 4) WakePort 内存直连适配器复用 sendToTarget(wait: true)
  const wakePort = createInMemoryWakeAdapter(wb, { wait: true })
  const wakeRes = await sendBotSignal({ botId: 'ci-bot', message: '执行自检', wakePort })
  assert.equal(wakeRes.ok, true)
  assert.equal(wakeRes.status, 'awakened')
  assert.equal(wakeRes.via, 'memory')
  assert.equal(wakeRes.botName, '巡检助手')
  const msgs = wb.listMessages('ci-bot')
  assert.equal(msgs[0].role, 'user')
  assert.equal(msgs[0].content, '【来自工作台的传话 · hopCount=1】\n执行自检')
  assert.equal(msgs[1].role, 'assistant')
  assert.equal(msgs[1].content, '已处理：执行自检')
})

test('close() 严格按序排空并在关闭期间对新回合、新订阅与写操作返回 503', async t => {
  const box = makeSandbox(t)
  const steps = []
  const turnStarted = Promise.withResolvers()
  const precheckStarted = Promise.withResolvers()
  let subClosed = false

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ signal }) => {
          turnStarted.resolve()
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              setTimeout(() => {
                steps.push('turn-aborted')
                reject(new DOMException('已停止', 'AbortError'))
              }, 30)
            }, { once: true })
          })
        })
      ],
      routineIo: {
        now: () => Date.parse('2026-12-27T16:00:00Z'),
        execFile: (_file, _args, { signal }) => {
          precheckStarted.resolve()
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              setTimeout(() => {
                steps.push('precheck-aborted')
                reject(signal.reason)
              }, 20)
            }, { once: true })
          })
        }
      }
    }
  })

  wb.createBot({ id: 'other', name: '巡检分身' })
  wb.schedules('other', [{
    id: 'job', name: '长检', enabled: true, cron: '* * * * *', timezone: 'UTC',
    precheck: { command: 'echo wait', triggerOn: 'exit_nonzero' }, prompt: '检查'
  }])

  wb.subscribe('ci-bot', () => {}, {
    onClose: () => {
      subClosed = true
      steps.push('sub-closed')
    }
  })

  await wb.postMessage('ci-bot', { content: '运行中', stream: true })
  const routinePending = wb.runScheduleNow('other', 'job')
  await Promise.all([turnStarted.promise, precheckStarted.promise])

  const closing1 = wb.close()
  const closing2 = wb.close()
  assert.equal(closing1, closing2)

  // 关闭期间：新回合、新订阅、只读与写操作均返回 503
  assert.throws(() => wb.subscribe('ci-bot', () => {}), { status: 503 })
  assert.throws(() => wb.listBots(), { status: 503 })
  assert.throws(() => wb.abortTurn('ci-bot'), { status: 503 })
  assert.throws(() => wb.createBot({ id: 'x', name: '新建' }), { status: 503 })
  assert.throws(() => wb.updateBot('ci-bot', { role: '改' }), { status: 503 })
  assert.throws(() => wb.deleteBot('ci-bot'), { status: 503 })
  assert.throws(() => wb.userProfile('改档案'), { status: 503 })
  assert.throws(() => wb.syncHost(), { status: 503 })
  assert.throws(() => wb.postMessage('ci-bot', { content: '新消息', stream: true }), { status: 503 })
  assert.throws(() => wb.sendToTarget({ targetType: 'bot', targetId: 'ci-bot', message: '传话' }), { status: 503 })
  assert.throws(() => wb.runScheduleNow('other', 'job'), { status: 503 })

  await closing1
  await routinePending
  assert.equal(subClosed, true)
  // 严格排空顺序：先停巡检 -> 再中止并等待运行中回合 -> 最后关闭订阅
  assert.deepEqual(steps, ['precheck-aborted', 'turn-aborted', 'sub-closed'])
})

test('聊天中巡检跳过且不提交前置哈希，巡检中聊天入队并在结束后执行', async t => {
  const box = makeSandbox(t)
  const chatStarted = Promise.withResolvers()
  const chatRelease = Promise.withResolvers()
  const routineStarted = Promise.withResolvers()
  const routineRelease = Promise.withResolvers()
  let calls = 0

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    ports: {
      drivers: [
        controlledDriver('agy', async ({ prompt }) => {
          calls++
          if (prompt.includes('聊天阻塞')) {
            chatStarted.resolve()
            await chatRelease.promise
            return { text: '聊天完成' }
          }
          if (prompt.includes('巡检阻塞')) {
            routineStarted.resolve()
            await routineRelease.promise
            return { text: '巡检完成' }
          }
          return { text: '正常完成' }
        })
      ],
      routineIo: {
        now: () => Date.parse('2026-12-27T16:00:00Z'),
        execFile: async () => ({ code: 0, stdout: 'v1' })
      }
    }
  })
  t.after(async () => {
    chatRelease.resolve()
    routineRelease.resolve()
    await wb.close()
  })

  wb.schedules('ci-bot', [{
    id: 'daily', name: '日检', enabled: true, cron: '* * * * *', timezone: 'UTC',
    precheck: { command: 'echo v1', triggerOn: 'stdout_changed' }, prompt: '巡检阻塞'
  }])

  // 1) 聊天占用分身 -> 巡检返回 skipped_busy 且不提交基准哈希
  const chatDone = Promise.withResolvers()
  wb.subscribe('ci-bot', event => { if (event.type === 'done') chatDone.resolve(event) })
  await wb.postMessage('ci-bot', { content: '聊天阻塞', stream: true })
  await chatStarted.promise

  const skipped = await wb.runScheduleNow('ci-bot', 'daily')
  assert.equal(skipped.status, 'skipped_busy')
  assert.equal(wb.getBot('ci-bot').unreadCount, 0)
  chatRelease.resolve()
  await chatDone.promise

  // 2) 聊天释放后，同一标准输出仍能触发巡检。用户消息排队，跨分身投递仍返回忙碌。
  const routinePending = wb.runScheduleNow('ci-bot', 'daily')
  await routineStarted.promise
  const queued = await wb.postMessage('ci-bot', { content: '排队', stream: true })
  assert.equal(queued.status, 'queued')
  const reply = Promise.withResolvers()
  wb.subscribe('ci-bot', event => {
    if (event.type === 'message' && event.message.content === '正常完成') reply.resolve()
  })
  const relayBusy = await wb.sendToTarget({ targetType: 'bot', targetId: 'ci-bot', message: '插队传话' })
  assert.equal(relayBusy.status, 'busy')

  routineRelease.resolve()
  const finished = await routinePending
  assert.equal(finished.status, 'success')
  assert.equal(wb.getBot('ci-bot').unreadCount, 1)
  await reply.promise
  assert.equal(calls, 3)
  assert.deepEqual(wb.listQueue('ci-bot'), [])
})

test('外部注入 Workbench 到 createPanelServer 保持独立生命周期，删分身关闭 SSE，事件广播跨分身隔离', async t => {
  const box = makeSandbox(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    ports: {
      drivers: [controlledDriver('agy', async () => ({ text: '已收到' }))]
    }
  })
  t.after(() => wb.close())
  wb.createBot({ id: 'review', name: '核验助手' })

  // EventHub：跨分身巡检通知 仅给目标分身附带 run，且单订阅方抛错不影响其余订阅者
  const ciEvents = []
  const reviewEvents = []
  const receipts = []
  wb.subscribe('ci-bot', () => { throw new Error('bad-subscriber') })
  wb.subscribe('ci-bot', event => {
    if (event.type === 'routine') ciEvents.push(event)
    if (event.type === 'receipt') receipts.push(event)
  })
  wb.subscribe('review', event => reviewEvents.push(event))
  wb.schedules('ci-bot', [{ id: 'daily', name: '日检', enabled: true, cron: '* * * * *', timezone: 'UTC', prompt: '检' }])
  await wb.runScheduleNow('ci-bot', 'daily')
  assert.ok(ciEvents.some(e => e.botId === 'ci-bot' && e.run?.scheduleId === 'daily'))
  assert.ok(reviewEvents.some(e => e.type === 'bot-state' && e.botId === 'ci-bot' && e.unreadCount === 1))
  assert.ok(reviewEvents.every(e => e.type !== 'routine' && !e.run))
  assert.ok(warn.mock.callCount() >= 1)

  // postMessage 纯传话通过订阅发出 receipt 事件
  const relayRes = await wb.postMessage('ci-bot', { content: '@bot:review', relayMessage: '请核验' })
  assert.equal(relayRes.receipts[0].status, 'awakened')
  assert.equal(receipts.length, 2)
  assert.ok(receipts.some(e => e.message.role === 'receipt' && e.message.content.includes('@bot:review')))

  // 注入外部 workbench：不能同时传 ports
  assert.throws(() => createPanelServer(box.env, { workbench: wb, ports: {} }))

  const token = randomUUID()
  const server = createPanelServer({ ...box.env, ANTIGRAVITY_SIDECAR_UI_TOKEN: token }, { workbench: wb })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const headers = { 'X-Sidecar-Token': token }

  // 建立 SSE 流后删除空闲分身 -> 主动结束该 SSE 响应
  wb.createBot({ id: 'temp', name: '临时分身' })
  const tempStream = await fetch(origin + '/api/bots/temp/stream', { headers })
  const tempReader = tempStream.body.getReader()
  assert.equal((await tempReader.read()).done, false)
  assert.equal((await fetch(origin + '/api/bots/temp', { method: 'DELETE', headers })).status, 200)
  let closed = false
  for (let i = 0; i < 5; i++) {
    if ((await tempReader.read()).done) { closed = true; break }
  }
  assert.equal(closed, true)

  // 保持一个 ci-bot SSE 连接打开，关闭 HTTP 服务不挂起且不关闭外部 workbench
  const liveStream = await fetch(origin + '/api/bots/ci-bot/stream', { headers })
  const liveReader = liveStream.body.getReader()
  await liveReader.read()
  await new Promise(resolve => server.close(resolve))
  await liveReader.cancel()
  assert.ok(wb.listBots().some(bot => bot.id === 'ci-bot'))
  assert.equal(wb.userProfile('外部仍可用'), '外部仍可用')
})

test('多并发活跃回合、在途 HostSessionPort 投递与端口契约 fail-fast 校验', async t => {
  const box = makeSandbox(t)
  // EngineRuntime 构造与注册契约校验
  const minimal = createEngineRuntime({ includeBuiltins: false })
  assert.deepEqual(minimal.listDrivers(), [])
  assert.throws(() => minimal.registerDriver('bad', { probe: () => {} }), /缺少/)
  const standard = createEngineRuntime()
  assert.throws(() => standard.registerDriver('agy', controlledDriver('agy', async () => ({ text: 'x' }))), /已注册/)
  // Workbench 构造期 fail-fast 校验无效 hostSession 与防旁路 runTurnFn
  assert.throws(() => createWorkbench({ dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env, ports: { hostSession: {} } }), /deliver/)

  const started = new Set()
  const aborted = new Set()
  const deliveryStarted = Promise.withResolvers()
  const deliveryAborted = Promise.withResolvers()
  let bypassed = false
  t.mock.method(console, 'warn', () => {})

  const wb = createWorkbench({
    dataDir: box.dataDir, syncRoot: box.syncRoot, env: box.env,
    schedulerOptions: { runTurnFn: () => { bypassed = true; return '旁路' } },
    ports: {
      drivers: [
        controlledDriver('agy', async ({ bot, signal }) => {
          started.add(bot.id)
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              aborted.add(bot.id)
              reject(new DOMException('已停止', 'AbortError'))
            }, { once: true })
          })
        })
      ],
      hostSession: {
        deliver({ signal }) {
          deliveryStarted.resolve()
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              deliveryAborted.resolve()
              reject(signal.reason)
            }, { once: true })
          })
        }
      }
    }
  })

  wb.createBot({ id: 'bot-b', name: '分身B' })
  wb.createBot({ id: 'sender', name: '发送方' })
  // 启动两个并发活跃回合 + 一个挂起的普通会话投递
  await wb.postMessage('ci-bot', { content: '长任务1', stream: true })
  await wb.postMessage('bot-b', { content: '长任务2', stream: true })
  const pendingSend = wb.sendToTarget({ sourceBotId: 'sender', targetType: 'session', targetId: 'chat-x', message: '外发' })
  await deliveryStarted.promise
  // 发送方在途投递期间不可删除（409）
  assert.throws(() => wb.deleteBot('sender'), { status: 409 })

  // close() 排空两个活跃回合与在途投递后才关闭 SQLite
  await wb.close()
  await deliveryAborted.promise
  const sendOutcome = await pendingSend
  assert.equal(sendOutcome.status, 'queued_offline')
  assert.deepEqual([...started].sort(), ['bot-b', 'ci-bot'])
  assert.deepEqual([...aborted].sort(), ['bot-b', 'ci-bot'])
  assert.equal(bypassed, false)
})

test('事件中心拒绝未知事件与空分身标识，配置损坏不阻断结束通知', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const bot = { id: 'test', unreadCount: 0 }
  const store = {
    getBot: () => bot, listBots: () => [bot], messages: () => [], queue: { list: () => [] }
  }
  const hub = createEventHub({ store, engine: { currentTurn() {} }, tidyStatus: () => ({}) })
  const received = []
  hub.subscribe(bot.id, event => received.push(event))
  for (const event of [{ type: 'unknown', botId: bot.id }, { type: 'done' }, { type: 'done', botId: ' ' }]) {
    assert.throws(() => hub.emit(event), { status: 400 })
  }
  store.getBot = () => { throw new SyntaxError('分身配置损坏') }
  hub.emit({ type: 'done', botId: bot.id })
  assert.deepEqual(received, [{ type: 'done', botId: bot.id }])
  assert.equal(warn.mock.callCount(), 1)
})

test('工作台订阅可原子切焦点，空焦点只收摘要，删除分身只关闭单分身订阅', { timeout: 5000 }, async t => {
  const wb = createWorkbench({
    ...makeSandbox(t),
    ports: { drivers: [controlledDriver('agy', async () => {
      await new Promise(resolve => setImmediate(resolve))
      return { text: '收到' }
    })] }
  })
  t.after(() => wb.close())
  wb.createBot({ id: 'review', name: '核验' })
  const events = []
  const onClose = t.mock.fn()
  let completed
  const view = wb.subscribeWorkbench(event => {
    events.push(event)
    if (event.type === 'done' || (event.type === 'bot-state' && event.status === 'idle')) completed?.resolve()
  }, { botId: 'ci-bot', onClose })
  async function reply(content) {
    completed = Promise.withResolvers()
    await wb.postMessage('ci-bot', { content, stream: true })
    await completed.promise
    assert.equal(wb.listMessages('ci-bot').at(-1).role, 'assistant')
  }
  assert.ok(Object.isFrozen(view))
  assert.equal(view.snapshot.botId, 'ci-bot')
  assert.throws(() => view.focus('missing'), { status: 404 })
  await reply('仍在查看')
  assert.ok(events.some(e => e.type === 'message' && e.message.content === '收到'))
  assert.equal(wb.getBot('ci-bot').unreadCount, 0)

  for (const empty of ['', null, undefined]) {
    view.focus(empty)
    events.length = 0
    await reply('后台对话')
    assert.deepEqual(events.map(e => e.type), ['bot-state', 'bot-state'])
    assert.equal(events.at(-1).unreadCount, 1)
    const snapshot = view.focus('ci-bot')
    assert.deepEqual(snapshot.messages, wb.listMessages('ci-bot'))
    wb.markRead('ci-bot')
  }

  const legacyClose = t.mock.fn()
  wb.subscribe('ci-bot', () => {}, { onClose: legacyClose })
  wb.deleteBot('ci-bot')
  assert.equal(legacyClose.mock.callCount(), 1)
  assert.equal(onClose.mock.callCount(), 0)
  wb.createBot({ id: 'ci-bot', name: '重建' })
  await reply('重新开始')
  assert.equal(wb.getBot('ci-bot').unreadCount, 1)
  assert.equal(view.focus('review').botId, 'review')
  const closing = wb.close()
  assert.throws(() => view.focus('review'), { status: 503 })
  assert.throws(() => wb.subscribeWorkbench(() => {}), { status: 503 })
  await closing
  assert.equal(onClose.mock.callCount(), 1)
})

test('事件中心按当前焦点统计查看者，巡检、队列与整理详情只发给当前分身', () => {
  const bot = { id: 'review', unreadCount: 1 }
  const hub = createEventHub({
    store: { getBot: () => bot, listBots: () => [bot], messages: () => [], queue: { list: () => [] } },
    engine: { currentTurn() {} }, tidyStatus: () => ({})
  })
  const events = []
  const view = hub.subscribeWorkbench(event => events.push(event))
  assert.ok(Object.isFrozen(view))
  assert.throws(() => hub.subscribeWorkbench(() => {}, { onClose: null }), { status: 400 })
  assert.throws(() => hub.subscribe(bot.id, () => {}, { onClose: true }), { status: 400 })
  assert.throws(() => hub.subscribe(null, () => {}), { status: 400 })
  const run = { scheduleId: 'daily' }
  function publish() {
    events.length = 0
    hub.notifyState(bot, { run })
    for (const type of ['queue', 'tidy-up']) hub.emit({ type, botId: bot.id })
  }
  publish()
  assert.deepEqual(events, [{ type: 'bot-state', botId: bot.id, unreadCount: 1, status: 'idle' }])
  const summary = { type: 'bot-state', botId: bot.id, status: 'running', unreadCount: 2 }
  hub.emit(summary)
  assert.deepEqual(events.at(-1), summary)
  assert.equal(hub.hasViewers(bot.id), false)
  view.focus(bot.id)
  for (const id of [false, 0, {}, []]) assert.throws(() => view.focus(id), { status: 400 })
  assert.equal(hub.hasViewers(bot.id), true)
  publish()
  assert.deepEqual(events.map(e => e.type), ['routine', 'queue', 'tidy-up'])
  assert.equal(events[0].run, run)
  const other = hub.subscribe(bot.id, () => {})
  assert.ok(Object.isFrozen(other))
  view.focus(null)
  assert.equal(hub.hasViewers(bot.id), true)
  other.unsubscribe()
  assert.equal(hub.hasViewers(bot.id), false)
  view.focus(bot.id)
  view.unsubscribe()
  assert.equal(hub.hasViewers(bot.id), false)
  publish()
  assert.deepEqual(events, [])
})
