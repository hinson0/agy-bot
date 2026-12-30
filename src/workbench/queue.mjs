import { check, errorCode, redactSecrets } from '../store/files.mjs'
import { queuedMessage } from '../sessions/index.mjs'

// 每个分身最多有一条消息正在交接。异步传话或加塞期间，其他项仍可入队、编辑和移除。
export function createQueueCoordinator({ store, eventHub, busy, deliver, assertOpen }) {
  const queue = store.queue
  const handingOff = new Map()
  const scheduled = new Map()
  let stopped = false

  function notify(botId, error) {
    const items = queue.list(botId)
    eventHub.emit({ type: 'queue', botId, queue: items, error })
    return items
  }

  function listQueue(botId) {
    assertOpen()
    store.getBot(botId)
    return queue.list(botId)
  }

  function enqueueIfBusy(botId, body) {
    if (!busy(botId) && !handingOff.has(botId) && !queue.first(botId)) return
    const item = queue.enqueue(botId, queuedMessage(body, botId))
    resume(botId)
    return { status: 'queued', queued: true, item, queue: notify(botId) }
  }

  function editable(botId, id) {
    assertOpen()
    check(handingOff.get(botId) !== id, '消息正在发送', 409)
    return queue.get(botId, id)
  }

  function editQueuedMessage(botId, id, patch) {
    const previous = editable(botId, id)
    check(patch && typeof patch === 'object' && !Array.isArray(patch), '请提供待发消息')
    check(patch.updatedAt === undefined || typeof patch.updatedAt === 'string', '请提供有效的消息版本')
    check(patch.updatedAt === undefined || patch.updatedAt === previous.updatedAt, '待发消息已被修改，请刷新后重试', 409)
    const body = queuedMessage({ ...previous, ...patch, hopCount: previous.hopCount }, botId)
    const item = queue.edit(botId, previous, body)
    resume(botId)
    return { item, queue: notify(botId) }
  }

  function removeQueuedMessage(botId, id) {
    editable(botId, id)
    queue.remove(botId, id)
    resume(botId)
    return { ok: true, queue: notify(botId) }
  }

  async function steerQueuedMessage(botId, id) {
    const item = editable(botId, id)
    check(!handingOff.has(botId), '正在发送上一条消息', 409)
    const result = await dispatch(botId, item, true)
    return { ...result, queue: queue.list(botId) }
  }

  async function dispatch(botId, item, steer = false) {
    handingOff.set(botId, item.id)
    let accepted = false
    function acceptMessage() {
      const message = queue.accept(botId, item)
      accepted = true
      notify(botId)
      return message
    }
    try {
      return await deliver(store.getBot(botId), item, acceptMessage, steer)
    } finally {
      handingOff.delete(botId)
      if (!stopped && (accepted || (steer && queue.first(botId)?.id !== item.id))) resume(botId)
    }
  }

  function resume(botId) {
    if (stopped || scheduled.has(botId) || handingOff.has(botId) || busy(botId)) return
    scheduled.set(botId, setImmediate(async () => {
      scheduled.delete(botId)
      if (stopped || handingOff.has(botId) || busy(botId)) return
      try {
        const item = queue.first(botId)
        if (item) await dispatch(botId, item)
      } catch (error) {
        // 引用失效或配置有误时保留未交接的消息，允许用户修正后继续。
        const reason = error?.status ? redactSecrets(error.message) : '待发消息未能发送，请检查引用和分身设置'
        console.warn('[Agy Bot] 待发消息未能发送', botId, errorCode(error), reason)
        if (!stopped) notify(botId, reason)
      }
    }))
  }

  function stop() {
    stopped = true
    for (const task of scheduled.values()) clearImmediate(task)
    scheduled.clear()
  }

  return { listQueue, enqueueIfBusy, editQueuedMessage, removeQueuedMessage, steerQueuedMessage, resume, stop }
}
