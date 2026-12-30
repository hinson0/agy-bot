import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileBotContext, redactSecrets } from '../store/index.mjs'
import { check, directory, errorCode, slug, string } from '../store/files.mjs'
import { createAgyDriver } from './agy-driver.mjs'
import { createCodexDriver } from './codex-driver.mjs'
import { cliDriver } from './cli.mjs'
import { internalMarker } from '../host-sync/internal.mjs'

export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh'])
export { cliDriver, createAgyDriver, createCodexDriver }

export function workDir(store, bot, cwd) {
  const path = cwd || bot.defaultCwd
  if (!path) return resolve(directory(store.path(bot.id, 'workspace')))
  const absolute = resolve(path)
  check(statSync(absolute, { throwIfNoEntry: false })?.isDirectory(), '默认工作目录不存在，请修改分身设置')
  return absolute
}

function normalizeDriver(id, adapter) {
  slug(id)
  check(adapter && typeof adapter === 'object', '驱动配置无效')
  const label = adapter.label === undefined ? id : adapter.label
  check(typeof label === 'string' && label.trim(), '驱动名称无效')
  const presets = adapter.presets ?? []
  check(Array.isArray(presets) && presets.every(item => typeof item === 'string'), '驱动预设模型列表无效')
  const driver = { id, label, presets: Object.freeze([...presets]) }
  for (const method of ['probe', 'listModels', 'runTurn', 'abortTurn']) {
    check(typeof adapter[method] === 'function', '驱动缺少 ' + method)
    driver[method] = adapter[method].bind(adapter)
  }
  if (adapter.steerTurn !== undefined) {
    check(typeof adapter.steerTurn === 'function', '驱动加塞接口无效')
    driver.steerTurn = adapter.steerTurn.bind(adapter)
  }
  return Object.freeze(driver)
}

function turnView(run) {
  return Object.freeze({
    runId: run.runId,
    botId: run.botId,
    kind: run.routine ? 'routine' : 'conversation',
    userMessage: run.userMessage,
    partial: redactSecrets(run.text),
    activity: redactSecrets(run.activity || '思考中…'),
    startedAt: run.startedAt
  })
}

/**
 * 实例化执行引擎运行态：每个实例独立持有驱动注册表与活跃回合表，零进程级全局可变单例。
 *
 * EngineDriverPort 契约：
 * - 必填：{ id, probe({ env, signal }), listModels({ env, signal }), runTurn(ctx), abortTurn(runId) }
 * - 可选：{ label?, presets?, steerTurn(runId, { content, context, signal }) }
 *   仅 true、{ accepted: true }、{ ok: true } 表示接收，其余结果均交由中断续接处理。
 * - 排空不变量：触发 abortTurn(runId) 或 signal 中止后，runTurn 须等待子进程清理完成再结束。
 */
export function createEngineRuntime({ drivers: extraDrivers = [], includeBuiltins = true } = {}) {
  const registry = new Map()
  const active = new Map()

  function registerDriver(idOrAdapter, maybeAdapter, { override = false } = {}) {
    const id = typeof idOrAdapter === 'string' ? idOrAdapter : idOrAdapter?.id
    const adapter = typeof idOrAdapter === 'string' ? maybeAdapter : idOrAdapter
    const driver = normalizeDriver(id, adapter)
    check(override || !registry.has(driver.id), '引擎已注册')
    registry.set(driver.id, driver)
    return driver
  }

  if (includeBuiltins) {
    registerDriver(createAgyDriver())
    registerDriver(createCodexDriver())
  }
  check(Array.isArray(extraDrivers), '驱动列表应为数组')
  for (const adapter of extraDrivers) {
    registerDriver(adapter, undefined, { override: true })
  }

  function listDrivers() { return [...registry.values()] }
  function getDriver(id) { return registry.get(id) }

  async function probeEngines(env = process.env, timeout = 4500) {
    check(Number.isFinite(timeout) && timeout > 0, '探测超时必须为正数')
    return Promise.all(listDrivers().map(async driver => {
      const { id, label } = driver
      const info = { id, label, efforts: [...efforts], models: [], available: false, version: '', diagnostic: '' }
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
        check(status && typeof status === 'object', '引擎探测结果无效')
        info.version = typeof status.version === 'string' ? status.version : ''
        if (!status.available) {
          info.diagnostic = redactSecrets(String(status.diagnostic || '引擎不可用，请检查安装和登录状态'))
          return info
        }
        info.available = true
        const models = await Promise.race([driver.listModels(options), expired])
        check(Array.isArray(models), '模型目录无效')
        info.models = models
      } catch (error) {
        if (!controller.signal.aborted && !info.available) {
          console.warn('[Agy Bot] 引擎探测异常', id, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
        }
        if (info.available) {
          console.warn('[Agy Bot] 模型目录读取失败，使用预设', id, errorCode(error))
          info.models = [...driver.presets]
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

  function findActiveByBot(botId) {
    return [...active.values()].find(run => run.botId === botId)
  }

  function currentTurn(botId) {
    const run = findActiveByBot(botId)
    return run ? turnView(run) : undefined
  }

  function abortTurn(botIdOrRunId) {
    const run = active.get(botIdOrRunId) ?? findActiveByBot(botIdOrRunId)
    if (!run) return false
    run.controller.abort()
    return true
  }

  async function steerTurn(runId, { content, context = '', acceptMessage, resume }) {
    content = redactSecrets(string(content, true))
    context = redactSecrets(string(context))
    const run = active.get(runId)
    check(run || resume, '当前没有对应的运行中回合', 409)
    if (!run) return resume()
    check(!run.routine, '巡检执行中，无法加塞', 409)
    check(!run.injection && !run.interrupted, '正在加塞，请稍后再试', 409)
    if (run.driver.steerTurn && !run.returned && !run.controller.signal.aborted) {
      const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(5000)])
      // 驱动可能在确认注入的同时结束回合。先把用户消息入账，再提交助手终稿。
      const inject = async () => {
        let result
        try {
          result = await Promise.race([
            run.driver.steerTurn(runId, { content, context, signal }),
            new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
          ])
        } catch (error) {
          console.warn('[Agy Bot] 驱动加塞失败，尝试续接', run.botId, run.driver.id, errorCode(error))
          return
        }
        const accepted = result === true || result?.accepted === true || result?.ok === true
        if (!accepted) return
        const userMessage = acceptMessage ? acceptMessage() : run.store.addMessage(run.botId, content)
        run.event('receipt', { message: userMessage })
        return { status: 'running', runId, userMessage }
      }
      // 同一批驱动输出可能同时含加塞确认和正文，须先完成队列变更与用户回执。
      const pending = run.pendingOutput = []
      run.injection = inject()
      try {
        const result = await run.injection
        if (result) return result
      } finally {
        run.injection = undefined
        run.pendingOutput = undefined
        for (const emit of pending) emit()
      }
    }
    // 回合可能在等待驱动确认时已自然结束，不能把正常终稿改写成中断片段。
    if (!run.returned && !run.controller.signal.aborted && active.has(runId)) {
      run.interrupted = true
      run.controller.abort()
    }
    try {
      await run.completed
    } catch (error) {
      if (run.interrupted && error?.name !== 'AbortError') throw error
    }
    return resume ? resume() : run.resume(content, context, acceptMessage)
  }

  async function abortAll() {
    const runs = [...active.values()]
    for (const run of runs) run.controller.abort()
    const settled = await Promise.allSettled(runs.map(run => run.completed))
    for (const item of settled) {
      if (item.status === 'rejected' && item.reason?.name !== 'AbortError') {
        console.warn('[Agy Bot] 排空回合异常', redactSecrets(String(item.reason?.code ?? item.reason?.name ?? 'Error')))
      }
    }
  }

  function executionOptions(bot, permissionMode) {
    const driver = getDriver(bot.engine)
    check(driver, '尚未注册该执行引擎')
    check(['read-only', 'workspace-write', 'full-access'].includes(permissionMode), '权限档位无效')
    const model = bot.model === 'default' ? undefined : bot.model
    const effort = bot.effort === 'default' ? undefined : bot.effort
    check(!model || !/^-|[\r\n\0]/.test(model), '模型标识无效')
    check(!effort || efforts.includes(effort), '思考档位无效')
    return { driver, model, effort }
  }

  // 整理只借用已注册驱动，不加载普通会话、不保存会话标识，也不转发模型输出。
  async function runTidyUp({ bot, prompt, env = process.env, signal: shutdown }) {
    shutdown?.throwIfAborted()
    const permissionMode = 'read-only'
    const { driver, model, effort } = executionOptions(bot, permissionMode)
    const runId = 'tidy:' + randomUUID()
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(300000)].filter(Boolean))
    const abort = () => {
      try { driver.abortTurn(runId) } catch (error) {
        console.warn('[Agy Bot] 整理中止回调异常', bot.id, driver.id, errorCode(error))
      }
    }
    const cwd = mkdtempSync(resolve(tmpdir(), 'agy-tidy-'))
    signal.addEventListener('abort', abort, { once: true })
    let text = ''
    try {
      const result = await driver.runTurn({
        runId, bot: { ...bot, permissionMode, defaultCwd: '' },
        permissionMode, cwd, env: { ...env, AGY_BOT_INTERNAL: '1' }, model, effort, signal, prompt, context: '',
        input: internalMarker + '\n' + prompt,
        onSession() {}, onActivity() {}, onTurnComplete() {},
        onDelta(chunk) { text += chunk }
      })
      signal.throwIfAborted()
      return result?.text || text
    } catch (error) {
      console.warn('[Agy Bot] 整理引擎调用未完成', bot.id, driver.id, errorCode(error))
      shutdown?.throwIfAborted()
      check(!signal.aborted, '记忆整理超时，请稍后重试', 504)
      check(false, '记忆整理失败，请检查引擎后重试', 502)
    } finally {
      signal.removeEventListener('abort', abort)
      rmSync(cwd, { recursive: true, force: true })
    }
  }

  // 同步占用分身并落盘，HTTP 可立即返回。调用方须消费或监听返回的 completed Promise。
  function startTurn({
    store, bot, prompt, cwd, permissionMode = bot.permissionMode,
    routine = false, additionalContext = '', userMessage: savedMessage, shouldMarkUnread, acceptMessage,
    onDelta = () => {}, onEvent = () => {}, signal, env = process.env
  }) {
    signal?.throwIfAborted()
    check(!findActiveByBot(bot.id), '该分身正在回复，请先停止当前回合', 409)
    const { driver, model, effort } = executionOptions(bot, permissionMode)
    cwd = workDir(store, bot, cwd)
    const userMessage = savedMessage ?? acceptMessage?.() ?? store.addMessage(bot.id, prompt, { routine })
    const controller = new AbortController()
    const runId = 'run:' + randomUUID()
    const run = {
      runId, botId: bot.id, routine, userMessage, controller, driver, store,
      resume: (prompt, additionalContext, acceptMessage) => startTurn({
        store, bot, prompt, additionalContext, acceptMessage, cwd, permissionMode, shouldMarkUnread,
        onDelta, onEvent, signal, env
      }),
      text: '', activity: '思考中…', startedAt: Date.now(), hasText: false
    }
    active.set(runId, run)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    controller.signal.addEventListener('abort', () => {
      try {
        driver.abortTurn(runId)
      } catch (error) {
        console.warn('[Agy Bot] 驱动中止回调异常', driver.id, runId, redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
      }
    }, { once: true })
    const event = (type, fields) => onEvent({ type, botId: bot.id, runId, ...fields })
    run.event = event
    let engineSessionId
    function onSession(session) {
      if (typeof session === 'string' && /^[\w][\w.:-]{0,255}$/.test(session) && session === redactSecrets(session)) {
        engineSessionId = session
      }
    }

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
          engineSessionId: store.engineSessionId(bot.id, driver.id, cwd), signal: controller.signal, onSession,
          onTurnComplete() { run.returned = true },
          onActivity(label) {
            if (controller.signal.aborted || !active.has(runId)) return
            const clean = redactSecrets(String(label ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120)
            if (!clean || clean === run.activity) return
            run.activity = clean
            event('activity', { activity: clean, startedAt: run.startedAt })
          },
          onDelta: function emitChunk(chunk) {
            if (controller.signal.aborted || !active.has(runId) || !chunk) return
            if (run.pendingOutput) {
              run.pendingOutput.push(() => emitChunk(chunk))
              return
            }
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
        run.returned = true
        onSession(result?.engineSessionId)
        if (run.injection) {
          try { await run.injection } catch (error) {
            // 加塞请求单独向调用方报错，原回合的终稿仍须入账。
            console.warn('[Agy Bot] 加塞消息入账失败', bot.id, runId, errorCode(error))
          }
        }
        controller.signal.throwIfAborted()
        const rawText = typeof result?.text === 'string' && result.text ? result.text : run.text
        check(typeof rawText === 'string' && rawText.trim(), '引擎没有返回文本，请检查模型和登录状态')
        const message = store.saveReply(bot.id, rawText, {
          engine: driver.id, cwd, engineSessionId, routine, unread: shouldMarkUnread?.(bot.id)
        })
        event('message', { message })
        return { runId, userMessage, message, engineSessionId, text: message.content }
      } catch (error) {
        status = controller.signal.aborted ? 'aborted' : 'error'
        if (run.interrupted && (error?.name === 'AbortError' || controller.signal.aborted)) {
          if (run.text.trim()) {
            const message = store.saveReply(bot.id, run.text, {
              engine: driver.id, cwd, engineSessionId, routine, interrupted: true
            })
            event('message', { message })
          } else if (engineSessionId) {
            store.saveEngineSession(bot.id, driver.id, cwd, engineSessionId)
          }
          throw controller.signal.reason
        }
        if (status === 'error') event('error', { error: redactSecrets(String(error?.message || '执行失败')) })
        throw error
      } finally {
        signal?.removeEventListener('abort', abort)
        active.delete(runId)
        event('done', { status })
      }
    }
    run.completed = execute()
    return Object.freeze({ runId, userMessage, completed: run.completed })
  }

  async function runTurn(options) {
    return startTurn(options).completed
  }

  return Object.freeze({
    registerDriver,
    listDrivers,
    getDriver,
    probeEngines,
    currentTurn,
    steerTurn,
    abortTurn,
    abortAll,
    startTurn,
    runTidyUp,
    runTurn
  })
}
