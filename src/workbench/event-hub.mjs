import { check, errorCode, redactSecrets } from '../store/files.mjs'

const botEventTypes = new Set(['status', 'activity', 'delta', 'message', 'receipt', 'routine',
  'bot-state', 'queue', 'tidy-up', 'error', 'done'])
const globalEventTypes = new Set(['plugin-update'])

/**
 * Workbench 的纯内存事件中心，支持固定分身订阅和可切换焦点的工作台订阅。
 * 跨分身广播通讯录摘要，按焦点派发详情并提供快照，不依赖 HTTP/SSE。
 */
export function createEventHub({ store, engine, tidyStatus, updateStatus }) {
  const listeners = new Set()
  const lastErrors = new Map()

  function hasViewers(botId) {
    for (const entry of listeners) {
      if (entry.botId && entry.botId === botId) return true
    }
    return false
  }

  function dispatch(entry, event) {
    try {
      entry.listener(event)
    } catch (error) {
      console.warn('[Agy Bot] 订阅事件派发异常', event.botId, event.type, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
    }
  }

  function botState({ id, unreadCount }) {
    return { botId: id, status: engine.currentTurn(id) ? 'running' : 'idle', unreadCount }
  }

  // 无焦点时仍接收通讯录摘要，巡检详情只给当前分身的查看者。
  function notifyState(bot, { skipViewers = false, run } = {}) {
    const summary = { type: 'bot-state', ...botState(bot) }
    for (const entry of [...listeners]) {
      const viewing = entry.botId === bot.id
      if (skipViewers && viewing) continue
      dispatch(entry, run && viewing ? { ...summary, type: 'routine', run } : summary)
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
    for (const entry of [...listeners]) {
      if (event.type === 'bot-state' || entry.botId === event.botId) dispatch(entry, event)
    }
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

  function register(listener, botId, onClose, switchable) {
    check(typeof listener === 'function', '订阅监听函数无效')
    check(onClose === undefined || typeof onClose === 'function', '订阅关闭回调无效')
    const entry = { listener, onClose, switchable }
    function setFocus(id) {
      check(typeof id === 'string' || (switchable && id == null), '分身标识无效')
      // 先完整读取快照，再一次性更换查看者归属。任何读取错误都保留原焦点。
      const current = switchable && (id == null || id === '') ? null : snapshot(id)
      entry.botId = current?.botId ?? null
      return current
    }
    const current = setFocus(botId)
    listeners.add(entry)
    function unsubscribe() {
      listeners.delete(entry)
    }
    function focus(id) {
      check(listeners.has(entry), '工作台订阅已关闭', 404)
      return setFocus(id)
    }
    return Object.freeze(switchable ? { snapshot: current, unsubscribe, focus } : { snapshot: current, unsubscribe })
  }

  function subscribe(botId, listener, { onClose } = {}) {
    return register(listener, botId, onClose, false)
  }

  function subscribeWorkbench(listener, { botId, onClose } = {}) {
    return register(listener, botId, onClose, true)
  }

  function closeEntry(entry) {
    if (!listeners.delete(entry)) return
    try {
      entry.onClose?.()
    } catch (error) {
      console.warn('[Agy Bot] 关闭订阅回调异常', entry.botId, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
    }
  }

  function closeBot(botId) {
    lastErrors.delete(botId)
    for (const entry of [...listeners]) {
      if (entry.botId !== botId) continue
      if (entry.switchable) entry.botId = null
      else closeEntry(entry)
    }
  }

  function broadcastGlobal(event) {
    check(event && typeof event === 'object', '事件对象无效')
    check(globalEventTypes.has(event.type), '事件类型无效')
    for (const entry of [...listeners]) {
      dispatch(entry, event)
    }
  }

  function close() {
    for (const entry of [...listeners]) closeEntry(entry)
    lastErrors.clear()
  }

  return Object.freeze({ emit, broadcastGlobal, notifyState, refreshState, hasViewers, snapshot, subscribe, subscribeWorkbench, closeBot, close })
}
