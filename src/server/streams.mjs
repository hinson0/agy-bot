import { startBotTurn, currentTurn, abortBotTurn } from '../engines/index.mjs'
import { redactSecrets } from '../store/index.mjs'
import { check } from '../store/files.mjs'

function send(res, event) {
  if (res.destroyed || res.writableEnded) return
  if (res.writableLength > 1024 * 1024) return res.destroy()
  res.write(event ? 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n' : ': keep-alive\n\n')
}

export function createStreams(store, env) {
  const listeners = new Map()
  const runs = new Set()
  const lastErrors = new Map()
  let closing = false

  function publish(event) {
    if (event.type === 'status') lastErrors.delete(event.botId)
    if (event.type === 'error') lastErrors.set(event.botId, redactSecrets(event.error))
    for (const res of listeners.get(event.botId) ?? []) send(res, event)
  }

  function notifyRoutine(botId, run) {
    const { unreadCount } = store.getBot(botId)
    for (const [id, clients] of listeners) {
      const event = { type: 'routine', botId, unreadCount, run: id === botId ? run : undefined }
      for (const res of clients) send(res, event)
    }
  }

  function subscribe(id, res) {
    check(!closing, '工作台正在关闭', 503)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive'
    })
    if (!listeners.has(id)) listeners.set(id, new Set())
    const clients = listeners.get(id)
    clients.add(res)
    const heartbeat = setInterval(() => send(res), 15000)
    function cleanup() {
      clearInterval(heartbeat)
      clients.delete(res)
      if (!clients.size && listeners.get(id) === clients) listeners.delete(id)
    }
    res.once('close', cleanup)
    res.on('error', cleanup)
    const run = currentTurn(id, store)
    // 断线重连或切回分身时，以服务端状态恢复输出，不重复启动回合。
    send(res, {
      type: 'status', botId: id, status: run ? 'running' : 'idle', runId: run?.runId,
      userMessage: run?.userMessage, partial: redactSecrets(run?.text ?? ''),
      activity: run ? redactSecrets(run.activity || '思考中…') : undefined,
      startedAt: run?.startedAt, messages: store.messages(id),
      error: lastErrors.get(id)
    })
  }

  function runBotTurn({ bot, prompt, additionalContext, userMessage }) {
    check(!closing, '工作台正在关闭', 503)
    const run = startBotTurn({ store, bot, prompt, additionalContext, userMessage, env, onEvent: publish })
    runs.add(run)
    run.completed.catch(error => {
      if (error.name === 'AbortError') return
      console.warn('[Agy Bot] 异步回合失败', bot.id, run.runId, redactSecrets(String(error.code ?? error.name)),
        redactSecrets(error.diagnostic || '').replace(/[\r\n]+/g, ' '))
    }).finally(() => runs.delete(run))
    return run
  }

  function start(bot, prompt, options) {
    const run = runBotTurn({ bot, prompt, ...options })
    return { userMessage: run.userMessage, runId: run.runId, status: 'running' }
  }

  function closeBot(id) {
    lastErrors.delete(id)
    for (const res of listeners.get(id) ?? []) res.end()
    listeners.delete(id)
  }

  function close() {
    closing = true
    for (const id of listeners.keys()) closeBot(id)
    for (const run of runs) abortBotTurn(run.runId)
    return Promise.allSettled([...runs].map(run => run.completed))
  }

  return { subscribe, start, runBotTurn, publish, notifyRoutine, closeBot, close }
}
