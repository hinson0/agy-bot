import { startBotTurn, currentTurn, abortBotTurn } from '../engines/index.mjs'
import { redactSecrets } from '../store/index.mjs'
import { check } from '../store/files.mjs'

function send(res, event) {
  if (res.destroyed || res.writableEnded) return
  if (res.writableLength > 1024 * 1024) return res.destroy()
  res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
}

export function createStreams(store, env) {
  const listeners = new Map()
  const runs = new Set()
  let closing = false

  function publish(event) {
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
    const run = currentTurn(id, store)
    // 断线重连或切回分身时，以服务端状态恢复输出，不重复启动回合。
    send(res, {
      type: 'status', botId: id, status: run ? 'running' : 'idle', runId: run?.runId,
      userMessage: run?.userMessage, partial: redactSecrets(run?.text ?? ''), messages: store.messages(id)
    })
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000)
    res.on('close', () => {
      clearInterval(heartbeat)
      clients.delete(res)
      if (!clients.size) listeners.delete(id)
    })
  }

  function start(bot, prompt, { additionalContext, userMessage } = {}) {
    check(!closing, '工作台正在关闭', 503)
    const run = startBotTurn({ store, bot, prompt, additionalContext, userMessage, env, onEvent: publish })
    runs.add(run)
    // 错误已通过 SSE 通知订阅者。
    run.completed.then(() => runs.delete(run), () => runs.delete(run))
    return { userMessage: run.userMessage, runId: run.runId, status: 'running' }
  }

  function closeBot(id) {
    for (const res of listeners.get(id) ?? []) res.end()
    listeners.delete(id)
  }

  function close() {
    closing = true
    for (const id of listeners.keys()) closeBot(id)
    for (const run of runs) abortBotTurn(run.runId)
    return Promise.allSettled([...runs].map(run => run.completed))
  }

  function runBotTurn(options) {
    return start(options.bot, options.prompt, options)
  }

  return { subscribe, start, runBotTurn, publish, notifyRoutine, closeBot, close }
}
