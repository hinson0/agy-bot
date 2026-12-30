import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileBotContext, redactSecrets } from '../store/index.mjs'
import { check, directory, slug } from '../store/files.mjs'
import { agyDriver } from './agy-driver.mjs'
import { codexDriver } from './codex-driver.mjs'
import { internalMarker } from '../host-sync/internal.mjs'

const drivers = new Map()
const active = new Map()
const efforts = ['low', 'medium', 'high', 'xhigh']

/**
 * 仅由本机代码注册，不从请求读取可执行命令。
 * probe({ env, signal }) 返回 { available, version, diagnostic }，listModels 返回模型 ID 数组。
 * runTurn({ runId, bot, prompt, context, input, cwd, model, effort, permissionMode,
 *   engineSessionId, env, signal, onDelta }) 推送文本增量，返回 { text, engineSessionId }。
 * abortTurn(runId) 负责终止对应任务，runTurn 须等进程清理完成才结束。
 */
export function registerCliDriver(id, adapter) {
  slug(id)
  check(!drivers.has(id), '引擎已注册')
  const driver = { id, label: adapter.label || id, presets: adapter.presets ?? [] }
  for (const method of ['probe', 'listModels', 'runTurn', 'abortTurn']) {
    check(typeof adapter[method] === 'function', '驱动缺少 ' + method)
    driver[method] = adapter[method].bind(adapter)
  }
  drivers.set(id, driver)
  return driver
}

export function listDrivers() { return [...drivers.values()] }
export function getDriver(id) { return drivers.get(id) }

registerCliDriver('agy', agyDriver)
registerCliDriver('codex', codexDriver)

export async function probeEngines(env = process.env, timeout = 4500) {
  return Promise.all(listDrivers().map(async driver => {
    const { id, label } = driver
    const info = { id, label, efforts, models: [], available: false, version: '', diagnostic: '' }
    const controller = new AbortController()
    const options = { env, signal: controller.signal }
    let timer
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('超时'))
      }, timeout)
    })
    try {
      const status = await Promise.race([driver.probe(options), expired])
      info.version = status.version ?? ''
      if (!status.available) {
        info.diagnostic = redactSecrets(status.diagnostic || '引擎不可用，请检查安装和登录状态')
        return info
      }
      info.available = true
      const models = await Promise.race([driver.listModels(options), expired])
      check(Array.isArray(models), '模型目录无效')
      info.models = models
    } catch {
      if (info.available) {
        info.models = driver.presets
        info.diagnostic = '引擎可用，模型目录读取失败，可使用默认模型或手动输入'
      } else {
        info.diagnostic = controller.signal.aborted ? '引擎探测超时，请检查网络连接' : '引擎不可用，请检查安装、登录和网络连接'
      }
    } finally {
      clearTimeout(timer)
    }
    return info
  }))
}

export function currentTurn(botId, store) {
  return [...active.values()].find(run => run.botId === botId && run.root === resolve(store.root))
}

export function abortBotTurn(botIdOrRunId) {
  let run = active.get(botIdOrRunId)
  if (!run) {
    const matching = [...active.values()].filter(item => item.botId === botIdOrRunId)
    if (matching.length === 1) run = matching[0]
  }
  if (!run) return false
  run.controller.abort()
  return true
}

export function workDir(store, bot, cwd) {
  const path = cwd || bot.defaultCwd
  if (!path) return resolve(directory(store.path(bot.id, 'workspace')))
  const absolute = resolve(path)
  check(statSync(absolute, { throwIfNoEntry: false })?.isDirectory(), '默认工作目录不存在，请修改分身设置')
  return absolute
}

// 同步占用分身并落盘，HTTP 可立即返回。直接调用 runBotTurn 则等待整轮结束。
export function startBotTurn({ store, bot, prompt, cwd, permissionMode = bot.permissionMode,
  additionalContext = '', userMessage: savedMessage, onDelta = () => {}, onEvent = () => {}, signal, env = process.env }) {
  signal?.throwIfAborted()
  check(!currentTurn(bot.id, store), '该分身正在回复，请先停止当前回合', 409)
  const driver = getDriver(bot.engine)
  check(driver, '尚未注册该执行引擎')
  check(['read-only', 'workspace-write', 'full-access'].includes(permissionMode), '权限档位无效')
  const model = bot.model === 'default' ? undefined : bot.model
  const effort = bot.effort === 'default' ? undefined : bot.effort
  check(!model || !/^-|[\r\n\0]/.test(model), '模型标识无效')
  check(!effort || efforts.includes(effort), '思考档位无效')
  cwd = workDir(store, bot, cwd)
  const userMessage = savedMessage ?? store.addMessage(bot.id, prompt)
  const controller = new AbortController()
  const runId = 'run:' + randomUUID()
  const run = { runId, botId: bot.id, root: resolve(store.root), userMessage, controller, text: '', activity: '思考中…', startedAt: Date.now(), hasText: false }
  active.set(runId, run)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  controller.signal.addEventListener('abort', () => driver.abortTurn(runId), { once: true })
  const event = (type, fields) => onEvent({ type, botId: bot.id, runId, ...fields })

  async function execute() {
    let status = 'completed'
    try {
      event('status', { status: 'running', userMessage, activity: run.activity, startedAt: run.startedAt })
      const baseContext = compileBotContext({ store, botId: bot.id, query: userMessage.content.slice(0, 2048) })
      const context = [baseContext, additionalContext].filter(Boolean).join('\n\n')
      const input = internalMarker + '\n' + context + '\n\n## 用户消息\n' + userMessage.content
      let masked = false
      const result = await driver.runTurn({
        runId, bot, model, effort, permissionMode, cwd, env: { ...env, AGY_BOT_INTERNAL: '1' },
        context, input, prompt: userMessage.content,
        engineSessionId: store.engineSessionId(bot.id, driver.id, cwd), signal: controller.signal,
        onActivity(label) {
          if (controller.signal.aborted || !active.has(runId)) return
          const clean = redactSecrets(String(label ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120)
          if (!clean || clean === run.activity) return
          run.activity = clean
          event('activity', { activity: clean, startedAt: run.startedAt })
        },
        onDelta(chunk) {
          if (controller.signal.aborted || !active.has(runId) || !chunk) return
          if (!run.hasText) {
            run.hasText = true
            run.activity = '正在生成回复…'
          }
          // 凭据可能跨多个 delta。命中后停止展示后续原始片段，等完整回复脱敏后替换。
          const window = masked ? '' : run.text.slice(-4096) + chunk
          run.text += chunk
          if (masked) return
          masked = redactSecrets(window) !== window
          const delta = masked ? '[REDACTED]' : chunk
          onDelta(delta)
          event('delta', { delta })
        }
      })
      controller.signal.throwIfAborted()
      const text = result?.text || run.text
      check(text.trim(), '引擎没有返回文本，请检查模型和登录状态')
      const session = result?.engineSessionId
      const engineSessionId = typeof session === 'string' && /^[\w][\w.:-]{0,255}$/.test(session) &&
        session === redactSecrets(session) ? session : undefined
      const message = store.saveReply(bot.id, text, { engine: driver.id, cwd, engineSessionId })
      event('message', { message })
      return { runId, userMessage, message, engineSessionId, text: message.content }
    } catch (error) {
      status = controller.signal.aborted ? 'aborted' : 'error'
      if (status === 'error') event('error', { error: redactSecrets(error.message || '执行失败') })
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
      active.delete(runId)
      event('done', { status })
    }
  }
  run.completed = execute()
  return run
}

export async function runBotTurn(options) {
  return startBotTurn(options).completed
}
