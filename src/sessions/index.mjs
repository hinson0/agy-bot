import { check, redactSecrets, string } from '../store/files.mjs'
import { readTargetContext, validateTarget } from './targets.mjs'
import { hopLimit } from './relay.mjs'

export { listMentionTargets, readTargetContext } from './targets.mjs'
export { sendToTarget, formatRelayPrompt } from './relay.mjs'
export { createAgentApiHostSessionPort } from './host-session.mjs'

function parseMentions(body, sourceBotId, explicitOnly = false) {
  const targets = new Map()
  function add(type, id, mode, relayMessage) {
    validateTarget(type, id)
    check(mode === undefined || mode === 'read' || mode === 'relay', '引用模式无效')
    check(type !== 'bot' || id !== sourceBotId, '不能引用当前分身')
    const key = type + ':' + id
    if (relayMessage !== undefined) string(relayMessage, true)
    if (!targets.has(key)) targets.set(key, { targetType: type, targetId: id, mode, relayMessage })
    check(targets.size <= 8, '一次最多引用 8 个目标')
  }
  const mentions = body.mentions ?? []
  check(Array.isArray(mentions), '引用目标应为数组')
  for (const item of mentions) {
    check(item && typeof item === 'object', '引用目标无效')
    add(item.targetType ?? item.type, item.targetId ?? item.id, item.mode, item.relayMessage)
  }
  const explicit = [...targets.values()]
  for (const match of string(body.content, true).matchAll(/(?<![\w@])@(bot|session):([\w-]+)(?![\w/\\-]|\.[\w-])/g)) {
    add(match[1], match[2])
  }
  if (body.relayMessage !== undefined) {
    check(targets.size === 1, '请明确指定一个传话目标')
    targets.values().next().value.relayMessage = string(body.relayMessage, true)
  }
  return explicitOnly && body.relayMessage === undefined ? explicit : [...targets.values()]
}

// 只保存显式引用。正文内的 @ 在出队时重新解析，避免编辑后继续引用已删的目标。
export function queuedMessage(body, botId) {
  const { hopCount = 0 } = body
  check(Number.isSafeInteger(hopCount) && hopCount >= 0, '传话跳数无效')
  const content = redactSecrets(string(body.content, true))
  const mentions = parseMentions({ ...body, content }, botId, true)
  return { content, mentions, hopCount, stream: body.stream === true }
}

// 只有显式选择传话的目标才接收正文。引用内容、模型回复和嵌套 @ 都不会自动转发。
export async function postMessage({
  store, bot, env, brainDirs, body, startTurn, emit, relay, acceptMessage
}) {
  const targets = parseMentions(body, bot.id)
  if (!targets.length) {
    if (body.stream === true) return startTurn(bot, body.content)
    const message = acceptMessage?.() ?? store.addMessage(bot.id, body.content)
    if (acceptMessage) emit({ type: 'receipt', botId: bot.id, message })
    return { message }
  }
  const references = []
  const deliveries = []
  for (const target of targets) {
    const { targetType, targetId, mode, relayMessage } = target
    const isRelay = mode === 'relay' || relayMessage !== undefined
    if (isRelay) deliveries.push({ targetType, targetId, message: string(relayMessage ?? body.content, true) })
    else references.push(readTargetContext({ store, brainDirs, env, targetType, targetId }).context)
  }
  const turn = references.length
    ? await startTurn(bot, body.content, { additionalContext: references.join('\n\n') })
    : { userMessage: acceptMessage?.() ?? store.addMessage(bot.id, body.content) }
  if (!turn.runId) emit({ type: 'receipt', botId: bot.id, message: turn.userMessage })
  const settled = await Promise.allSettled(deliveries.map(async delivery => {
    const blocked = hopLimit(body.hopCount)
    if (blocked) return blocked
    let read
    try {
      read = readTargetContext({ store, brainDirs, env, ...delivery })
    } catch (error) {
      if (delivery.targetType !== 'session' || error.status !== 404) throw error
    }
    const result = await relay({ ...delivery, sourceBotId: bot.id, hopCount: body.hopCount })
    // 围栏文本只随回执返回给发起方，不转发给目标，也不复制进主线程。
    const hasContext = Boolean(read?.summary)
    return {
      ...result,
      context: hasContext ? read.context : null,
      reason: (hasContext ? '已读取目标上下文' : '暂无可读消息') + ' · ' + result.reason
    }
  }))
  const receipts = settled.map((entry, index) => {
    const { targetType, targetId } = deliveries[index]
    if (entry.status === 'rejected') {
      console.warn('[Agy Bot] 跨会话传话投递失败', redactSecrets(JSON.stringify({
        sourceBotId: bot.id,
        targetType,
        targetId,
        code: entry.reason?.status ?? entry.reason?.code ?? entry.reason?.name ?? 'Error'
      })))
    }
    const result = entry.status === 'fulfilled' ? entry.value :
      { ok: false, status: 'delivery_failed', reason: '目标读取或投递失败，请核实目标与送达情况' }
    const message = store.addReceipt(bot.id, `@${targetType}:${targetId} · ${result.reason}`)
    emit({ type: 'receipt', botId: bot.id, message })
    return { targetType, targetId, ...result }
  })
  const status = turn.status ?? (receipts.every(r => r.status === receipts[0].status) ? receipts[0].status : 'mixed')
  return { ...turn, status, receipts }
}
