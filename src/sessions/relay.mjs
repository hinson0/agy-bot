import { check, redactSecrets, string } from '../store/files.mjs'
import { validateTarget } from './targets.mjs'
import { createAgentApiHostSessionPort } from './host-session.mjs'

const MAX_ALLOWED_HOPS = 5

export function hopLimit(hopCount = 0, maxHops = 1) {
  if (
    !Number.isSafeInteger(hopCount) || hopCount < 0 ||
    !Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > MAX_ALLOWED_HOPS ||
    hopCount >= maxHops
  ) {
    return { ok: false, status: 'blocked_max_hops', reason: '已达跳数上限，已拦截传话' }
  }
}

function safeArgument(value) {
  const text = redactSecrets(string(value, true).replaceAll('\0', '').trim())
  check(text, '传话内容不能为空')
  return text.startsWith('-') ? ' ' + text : text
}

export function formatRelayPrompt(source, hopCount, body) {
  return `【来自${source}的传话 · hopCount=${hopCount}】\n${body}`
}

export async function sendToTarget({
  store, engine, tidying, startTurn, hostSession, sourceBotId, targetType, targetId, message, title,
  hopCount = 0, maxHops = 1, wait = false, env = process.env, signal
}) {
  const blocked = hopLimit(hopCount, maxHops)
  if (blocked) return blocked
  validateTarget(targetType, targetId)
  const source = sourceBotId == null ? '工作台' : '分身 ' + store.getBot(sourceBotId).id
  const next = hopCount + 1
  const body = safeArgument(message)
  if (targetType === 'bot') {
    check(targetId !== sourceBotId, '不能给当前分身传话')
    const bot = store.getBot(targetId)
    if (tidying?.(bot.id)) return { ok: false, status: 'busy', reason: '目标分身正在整理记忆，请稍后重试' }
    if (engine?.currentTurn(bot.id)) {
      return { ok: false, status: 'busy', reason: '目标分身正在回复，请稍后重试' }
    }
    const prompt = formatRelayPrompt(source, next, body)
    // 来信直接进入引擎，不再经过工作台的 @ 解析器。保留来信，即使引擎启动失败。
    const userMessage = store.addMessage(bot.id, prompt)
    let runId
    const failed = error => console.warn('[Agy Bot] 传话回合失败', redactSecrets(JSON.stringify({
      sourceBotId: sourceBotId ?? null,
      targetId,
      runId: runId ?? null,
      code: error?.code ?? error?.name ?? 'Error',
      diagnostic: error?.diagnostic ? String(error.diagnostic).replace(/[\r\n]+/g, ' ').slice(0, 180) : undefined
    })))
    const invoke = startTurn ?? (opts => engine.startTurn(opts))
    let run
    try {
      run = invoke({ store, bot, prompt, userMessage, hopCount: next, env })
      runId = run?.runId ?? engine?.currentTurn(bot.id)?.runId
    } catch (error) {
      failed(error)
      return { ok: false, status: 'wake_failed', reason: '来信已保存，目标分身启动失败，请检查引擎与工作目录' }
    }
    const completion = Promise.resolve(run).then(started => {
      runId ??= started?.runId
      return started?.completed || started
    })
    if (!wait) {
      completion.catch(failed)
      return { ok: true, status: 'awakened', reason: '已唤醒目标分身', hopCount: next, runId }
    }
    try {
      const finished = await completion
      return {
        ok: true, status: 'awakened', reason: '已唤醒目标分身', hopCount: next, runId,
        message: finished?.message, text: finished?.text
      }
    } catch (error) {
      failed(error)
      return { ok: false, status: 'wake_failed', reason: '来信已保存，目标分身执行失败，请检查引擎与工作目录', hopCount: next, runId }
    }
  }

  const safeTitle = safeArgument(title || 'Agy Bot · 来自' + source).replace(/[\r\n]+/g, ' ').slice(0, 120)
  function queue(reason) {
    const cleanReason = redactSecrets(String(reason || '消息已存入离线发件箱'))
    const queueId = store.queueRelay({ sourceBotId, targetType, targetId, title: safeTitle, message: body, hopCount: next })
    return { ok: false, status: 'queued_offline', reason: cleanReason, queueId, hopCount: next }
  }

  const port = hostSession ?? createAgentApiHostSessionPort()
  check(typeof port?.deliver === 'function', 'HostSessionPort 缺少 deliver 方法')
  let outcome
  try {
    outcome = await port.deliver({ targetId, title: safeTitle, message: body, env, signal })
  } catch (error) {
    console.warn('[Agy Bot] 普通会话传话端口异常', redactSecrets(JSON.stringify({
      sourceBotId: sourceBotId ?? null, targetId, code: error?.code ?? error?.name ?? 'Error'
    })))
    return queue('无法确认宿主投递结果，消息已存入离线发件箱，请核实后再重发')
  }
  if (outcome?.ok === true && (outcome.status === undefined || outcome.status === 'awakened')) {
    return {
      ok: true,
      status: 'awakened',
      reason: redactSecrets(String(outcome.reason || '已唤醒目标会话')),
      hopCount: next
    }
  }
  if (outcome?.status === 'delivery_unconfirmed') {
    return {
      ok: false,
      status: 'delivery_unconfirmed',
      reason: redactSecrets(String(outcome.reason || '宿主回执无法确认，未重复入队，请核实送达情况'))
    }
  }
  return queue(outcome?.reason || '宿主拒绝投递，消息已存入离线发件箱')
}
