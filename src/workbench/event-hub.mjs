import { check, errorCode, redactSecrets } from '../store/files.mjs'

const botEventTypes = new Set(['status', 'activity', 'delta', 'message', 'receipt', 'routine',
  'bot-state', 'queue', 'tidy-up', 'error', 'done'])
const globalEventTypes = new Set(['plugin-update'])

/**
 * 纯内存事件广播与重连快照中心，由 Workbench 内部私有持有。
 * 完全与 HTTP/SSE 传输层解耦。
 */
export function createEventHub({ store, engine, tidyStatus, updateStatus }) {
  const listeners = new Map()
  const lastErrors = new Map()

  function hasViewers(botId) {
    return listeners.has(botId)
  }

  function dispatch(subscribers, event) {
    if (!subscribers?.size) return
    for (const entry of [...subscribers]) {
      try {
        entry.listener(event)
      } catch (error) {
        console.warn('[Agy Bot] 订阅事件派发异常', event.botId, event.type, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
      }
    }
  }

  function botState({ id, unreadCount }) {
    return { botId: id, status: engine.currentTurn(id) ? 'running' : 'idle', unreadCount }
  }

  // 每条分身流同时接收通讯录摘要。只有当前分身的订阅者能收到对话和巡检详情。
  function notifyState(bot, { skipViewers = false, run } = {}) {
    const summary = { type: 'bot-state', ...botState(bot) }
    for (const [id, subscribers] of [...listeners]) {
      if (skipViewers && id === bot.id) continue
      dispatch(subscribers, run && id === bot.id ? { ...summary, type: 'routine', run } : summary)
    }
  }

  function refreshState(botId, options) {
    let bot
    try {
      bot = store.getBot(botId)
    } catch (error) {
      // 配置损坏不能阻断回合收尾和待发队列交接。
      console.warn('[Agy Bot] 无法刷新分身状态', redactSecrets(botId), errorCode(error))
      return
    }
    notifyState(bot, options)
  }

  function emit(event) {
    check(event && typeof event === 'object', '事件对象无效')
    check(botEventTypes.has(event.type), '事件类型无效')
    check(typeof event.botId === 'string' && event.botId.trim(), '事件缺少分身标识')
    if (event.type === 'status') lastErrors.delete(event.botId)
    if (event.type === 'error') lastErrors.set(event.botId, redactSecrets(String(event.error ?? '执行失败')))
    dispatch(listeners.get(event.botId), event)
    if (listeners.size && (event.type === 'status' || event.type === 'done')) {
      refreshState(event.botId, { skipViewers: true })
    }
  }

  function snapshot(botId) {
    store.getBot(botId)
    const run = engine.currentTurn(botId)
    return {
      botId,
      status: run ? 'running' : 'idle',
      runId: run?.runId,
      userMessage: run?.userMessage,
      partial: run?.partial ?? '',
      activity: run?.activity,
      startedAt: run?.startedAt,
      messages: store.messages(botId),
      queue: store.queue.list(botId),
      tidyUpStatus: tidyStatus(botId),
      update: updateStatus?.(),
      botStates: store.listBots().map(botState),
      lastError: lastErrors.get(botId)
    }
  }

  function subscribe(botId, listener, { onClose } = {}) {
    check(typeof listener === 'function', '订阅监听函数无效')
    const current = snapshot(botId)
    if (!listeners.has(botId)) listeners.set(botId, new Set())
    const subscribers = listeners.get(botId)
    const entry = { listener, onClose }
    subscribers.add(entry)
    let removed = false
    function unsubscribe() {
      if (removed) return
      removed = true
      subscribers.delete(entry)
      if (!subscribers.size && listeners.get(botId) === subscribers) listeners.delete(botId)
    }
    return { snapshot: current, unsubscribe }
  }

  function closeBot(botId) {
    lastErrors.delete(botId)
    const subscribers = listeners.get(botId)
    listeners.delete(botId)
    if (!subscribers?.size) return
    for (const entry of [...subscribers]) {
      try {
        entry.onClose?.()
      } catch (error) {
        console.warn('[Agy Bot] 关闭订阅回调异常', botId, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
      }
    }
  }

  function broadcastGlobal(event) {
    check(event && typeof event === 'object', '事件对象无效')
    check(globalEventTypes.has(event.type), '事件类型无效')
    for (const subscribers of [...listeners.values()]) {
      dispatch(subscribers, event)
    }
  }

  function close() {
    for (const botId of [...listeners.keys()]) closeBot(botId)
    lastErrors.clear()
  }

  return Object.freeze({ emit, broadcastGlobal, notifyState, refreshState, hasViewers, snapshot, subscribe, closeBot, close })
}
