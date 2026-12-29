import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import * as gateway from '../engines/index.mjs'
import { check, redactSecrets, string } from '../store/files.mjs'
import { validateTarget } from './targets.mjs'

export function hopLimit(hopCount = 0, maxHops = 1) {
  const count = Number(hopCount)
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(maxHops) || count >= maxHops) {
    return { ok: false, status: 'blocked_max_hops', reason: '已达跳数上限，已拦截传话' }
  }
}

function safeArgument(value) {
  const text = redactSecrets(string(value, true).replaceAll('\0', '').trim())
  check(text, '传话内容不能为空')
  return text.startsWith('-') ? ' ' + text : text
}

export async function sendToTarget({
  store, engineGateway = gateway, sourceBotId, targetType, targetId, message, title,
  hopCount = 0, maxHops = 1, env = process.env, execFileFn = execFile
}) {
  const blocked = hopLimit(hopCount, maxHops)
  if (blocked) return blocked
  validateTarget(targetType, targetId)
  const source = sourceBotId == null ? '工作台' : '分身 ' + store.getBot(sourceBotId).id
  const next = Number(hopCount) + 1
  const body = safeArgument(message)
  if (targetType === 'bot') {
    check(targetId !== sourceBotId, '不能给当前分身传话')
    const bot = store.getBot(targetId)
    const currentTurn = engineGateway.currentTurn ?? gateway.currentTurn
    if (currentTurn(bot.id, store)) return { ok: false, status: 'busy', reason: '目标分身正在回复，请稍后重试' }
    const prompt = `【来自${source}的传话 · hopCount=${next}】\n${body}`
    // 来信直接进入引擎，不再经过工作台的 @ 解析器。保留来信，即使引擎启动失败。
    const userMessage = store.addMessage(bot.id, prompt)
    try {
      const run = engineGateway.runBotTurn({ store, bot, prompt, userMessage, hopCount: next, env })
      Promise.resolve(run).catch(() => console.warn('[Agy Bot] 传话回合执行失败，来信已保留'))
      return { ok: true, status: 'awakened', reason: '已唤醒目标分身', hopCount: next, runId: run?.runId }
    } catch {
      return { ok: false, status: 'wake_failed', reason: '来信已保存，目标分身启动失败，请检查引擎与工作目录' }
    }
  }

  const safeTitle = safeArgument(title || 'Agy Bot · 来自' + source).replace(/[\r\n]+/g, ' ').slice(0, 120)
  function queue(reason) {
    const queueId = store.queueRelay({ sourceBotId, targetType, targetId, title: safeTitle, message: body, hopCount: next })
    return { ok: false, status: 'queued_offline', reason, queueId, hopCount: next }
  }
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE
  if (!exe || !env.ANTIGRAVITY_LS_ADDRESS) {
    return queue('当前环境未注入 agentapi，无法直接唤醒普通会话，消息已留存待发队列')
  }

  // 宿主 SDK 注入语言服务器路径，需要 agentapi 子命令。独立 agentapi 则直接运行。
  const args = ['send-message', '--title', safeTitle, targetId, body]
  if (!/^agentapi(?:\.exe)?$/i.test(basename(exe))) args.unshift('agentapi')
  const run = execFileFn === execFile || execFileFn.length >= 4 ? promisify(execFileFn) : execFileFn
  try {
    const hostEnv = { ...env }
    delete hostEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN
    const result = await run(exe, args, { env: hostEnv, shell: false, windowsHide: true, timeout: 10000, encoding: 'utf8' })
    const raw = result?.stdout ?? result
    const response = typeof raw === 'string' && raw.trim().startsWith('{') ? JSON.parse(raw) : raw
    if (response?.error || response?.ok === false || response?.success === false) {
      return queue('宿主拒绝投递，消息已留存待发队列')
    }
    return { ok: true, status: 'awakened', reason: '已唤醒目标会话', hopCount: next }
  } catch {
    return queue('无法确认宿主投递结果，消息已留存待发队列，请核实后再重发')
  }
}
