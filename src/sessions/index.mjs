import { check, string } from '../store/files.mjs'
import { readTargetContext, validateTarget } from './targets.mjs'
import { hopLimit, sendToTarget } from './relay.mjs'

export { listMentionTargets, readTargetContext } from './targets.mjs'
export { sendToTarget } from './relay.mjs'

function parseMentions(body, sourceBotId) {
  const targets = new Map()
  function add(type, id, mode, relayMessage) {
    validateTarget(type, id)
    check(type !== 'bot' || id !== sourceBotId, '不能引用当前分身')
    const key = type + ':' + id
    if (!targets.has(key)) targets.set(key, { targetType: type, targetId: id, mode, relayMessage })
    check(targets.size <= 8, '一次最多引用 8 个目标')
  }
  const mentions = body.mentions ?? []
  check(Array.isArray(mentions), '引用目标应为数组')
  for (const item of mentions) {
    check(item && typeof item === 'object', '引用目标无效')
    add(item.targetType ?? item.type, item.targetId ?? item.id, item.mode, item.relayMessage)
  }
  for (const match of string(body.content, true).matchAll(/(?<![\w@])@(bot|session):([\w-]+)(?![\w/\\-]|\.[\w-])/g)) {
    add(match[1], match[2])
  }
  if (body.relayMessage !== undefined) {
    check(targets.size === 1, '请明确指定一个传话目标')
    targets.values().next().value.relayMessage = string(body.relayMessage, true)
  }
  return [...targets.values()]
}

// 只有显式选择传话的目标才接收正文。引用内容、模型回复和嵌套 @ 都不会自动转发。
export async function postMessage({ store, bot, streams, env, body }) {
  const targets = parseMentions(body, bot.id)
  if (!targets.length) {
    if (body.stream === true) return streams.start(bot, body.content)
    return { message: store.addMessage(bot.id, body.content) }
  }
  const references = []
  const deliveries = []
  for (const target of targets) {
    const { targetType, targetId, mode, relayMessage } = target
    const relay = mode === 'relay' || relayMessage !== undefined
    const blocked = relay && hopLimit(body.hopCount)
    if (!blocked) {
      const read = readTargetContext({ store, env, targetType, targetId })
      if (!relay) references.push(read.context)
    }
    if (relay) deliveries.push({ targetType, targetId, message: string(relayMessage ?? body.content, true) })
  }
  const turn = references.length
    ? streams.start(bot, body.content, { additionalContext: references.join('\n\n') })
    : { userMessage: store.addMessage(bot.id, body.content) }
  if (!turn.runId) streams.publish({ type: 'receipt', botId: bot.id, message: turn.userMessage })
  const receipts = await Promise.all(deliveries.map(async delivery => {
    const result = await sendToTarget({
      ...delivery, sourceBotId: bot.id, hopCount: body.hopCount, store, env, engineGateway: streams
    })
    const { targetType, targetId } = delivery
    const message = store.addReceipt(bot.id, `@${targetType}:${targetId} · ${result.reason}`)
    streams.publish({ type: 'receipt', botId: bot.id, message })
    return { targetType, targetId, ...result }
  }))
  const status = turn.status ?? (receipts.every(r => r.status === receipts[0].status) ? receipts[0].status : 'mixed')
  return { ...turn, status, receipts }
}
