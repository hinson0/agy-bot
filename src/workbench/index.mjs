import { Store, getDataDir, redactSecrets } from '../store/index.mjs'
import { check, save, string } from '../store/files.mjs'
import { createEngineRuntime } from '../engines/index.mjs'
import { getSyncRoot, syncHost as syncHostFiles } from '../host-sync/sync.mjs'
import { createScheduler } from '../scheduler/index.mjs'
import {
  createAgentApiHostSessionPort,
  listMentionTargets as listTargetsImpl,
  postMessage as postMessageImpl,
  readTargetContext as readTargetContextImpl,
  sendToTarget as sendToTargetImpl
} from '../sessions/index.mjs'
import { createQueueCoordinator } from './queue.mjs'
import { listBotFiles, maxFileBytes, openBotFile, validateText } from '../store/bot-files.mjs'
import { createTidyUp } from './tidy-up.mjs'
import { createEventHub } from './event-hub.mjs'

function cloneSyncStatus(status) {
  return {
    ...status,
    companions: { ...status.companions },
    errors: [...status.errors]
  }
}

/**
 * Workbench 单一深模块外部接缝：
 * 私有持有 Store、EngineRuntime、EventHub、HostSessionPort 与 Scheduler，并协调单源 Relay 传话；
 * 集中收口常驻分身生命周期不变量、宿主同步、重连快照与优雅关闭排空顺序。
 */
export function createWorkbench({
  dataDir,
  env = process.env,
  syncRoot,
  brainDirs,
  initialize = true,
  autoStart = false,
  allowLoopbackWebhook = false,
  ports = {},
  schedulerOptions = {}
} = {}) {
  check(ports && typeof ports === 'object' && !Array.isArray(ports), 'ports 配置无效')
  check(schedulerOptions && typeof schedulerOptions === 'object' && !Array.isArray(schedulerOptions), 'schedulerOptions 配置无效')
  check(schedulerOptions.onUpdate === undefined || typeof schedulerOptions.onUpdate === 'function', 'schedulerOptions.onUpdate 必须为函数')

  const resolvedDataDir = dataDir ?? getDataDir(env)
  const resolvedSyncRoot = syncRoot ?? getSyncRoot(env)
  const now = ports.routineIo?.now ?? schedulerOptions.nowFn
  const store = new Store(resolvedDataDir, { initialize, allowLoopbackWebhook, now })

  let engine
  let eventHub
  let scheduler
  let hostSession
  try {
    engine = createEngineRuntime({ drivers: ports.drivers ?? [] })
    eventHub = createEventHub({ store, engine, tidyStatus: id => tidy.status(id) })
    hostSession = ports.hostSession === undefined ? createAgentApiHostSessionPort() : ports.hostSession
    check(typeof hostSession?.deliver === 'function', 'HostSessionPort 缺少 deliver 方法')
    const routineIo = {
      now,
      execFile: ports.routineIo?.execFile ?? schedulerOptions.execFileFn,
      fetch: ports.routineIo?.fetch ?? schedulerOptions.fetchFn
    }
    const onRoutineUpdate = schedulerOptions.onUpdate
    scheduler = createScheduler({
      store,
      engine,
      env,
      routineIo,
      tidying: id => tidy.busy(id),
      onIdleTick: (bot, date) => tidy.tick(bot, date),
      onEvent: eventHub.emit,
      onIdle: id => coordinator.resume(id),
      onUpdate: run => {
        eventHub.notifyState(store.getBot(run.botId), { run })
        onRoutineUpdate?.(run)
      }
    })
  } catch (error) {
    try {
      store.close()
    } catch (closeError) {
      console.warn('[Agy Bot] 工作台初始化失败后关闭存储异常', redactSecrets(String(closeError?.code ?? closeError?.name ?? 'Error')))
    }
    throw error
  }

  let closing = false
  let closePromise
  const shutdownController = new AbortController()
  const inflightDeliveries = new Map()
  let syncStatus = { ok: true, written: 0, removed: 0, companions: { written: 0, removed: 0 }, errors: [] }

  function assertOpen() {
    check(!closing, '工作台正在关闭', 503)
  }

  function hasInflightDelivery(botId) {
    return [...inflightDeliveries.values()].includes(botId)
  }

  function trackDelivery(botId, promise) {
    const tracked = Promise.resolve(promise)
    inflightDeliveries.set(tracked, botId)
    const cleanup = () => { inflightDeliveries.delete(tracked) }
    tracked.then(cleanup, cleanup)
    return tracked
  }

  function performSyncHost() {
    syncStatus = syncHostFiles({ store, env, syncRoot: resolvedSyncRoot })
    return cloneSyncStatus(syncStatus)
  }

  if (initialize) performSyncHost()

  // 对话与传话在回复落盘时判断是否有人查看。巡检告警随巡检记录单独入账。
  function startConversation({ bot, prompt, userMessage, additionalContext, acceptMessage }) {
    assertOpen()
    return engine.startTurn({
      store, bot, prompt, userMessage, additionalContext, acceptMessage, env,
      shouldMarkUnread: id => !eventHub.hasViewers(id),
      onEvent(event) {
        eventHub.emit(event)
        if (initialize && event.type === 'done') coordinator.resume(event.botId)
      }
    })
  }

  function startPanelTurn(bot, prompt, options = {}) {
    const run = startConversation({ bot, prompt, ...options })
    run.completed.catch(error => {
      if (error?.name === 'AbortError') return
      console.warn(
        '[Agy Bot] 异步回合失败',
        bot.id,
        run.runId,
        redactSecrets(String(error?.code ?? error?.name ?? 'Error')),
        redactSecrets(String(error?.diagnostic || '')).replace(/[\r\n]+/g, ' ')
      )
    })
    return { userMessage: run.userMessage, runId: run.runId, status: 'running' }
  }

  function start() {
    if (closing) return
    if (initialize) for (const id of store.queue.pendingBots()) coordinator.resume(id)
    scheduler.start()
  }

  // 严格按序排空并保持幂等：置 closing(503) → 停巡检并等待在途巡检与记忆整理 → 中止并等待全部回合
  // → 等待在途跨会话投递收尾 → 关闭所有事件订阅 → 关闭 SQLite；单步失败不阻断后续清理。
  function close() {
    if (closePromise) return closePromise
    closing = true
    coordinator.stop()
    shutdownController.abort()
    closePromise = (async () => {
      const failures = []
      const runStep = async fn => {
        try {
          await fn()
        } catch (error) {
          failures.push(error)
        }
      }
      await runStep(() => scheduler.stop())
      await runStep(() => tidy.drain())
      await runStep(() => engine.abortAll())
      await runStep(() => Promise.allSettled([...inflightDeliveries.keys()]))
      await runStep(() => eventHub.close())
      await runStep(() => store.close())
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, '工作台关闭过程中发生多项异常')
    })()
    return closePromise
  }

  function bootstrap() {
    assertOpen()
    const bots = store.listBots()
    const availableSkills = bots.flatMap(bot => store.skills(bot.id).map(skill => ({ botId: bot.id, ...skill })))
    return { userProfile: store.userProfile(), bots, availableSkills, sync: cloneSyncStatus(syncStatus) }
  }

  function syncHost() {
    assertOpen()
    return performSyncHost()
  }

  function getSyncStatus() {
    return cloneSyncStatus(syncStatus)
  }

  function probeEngines(timeout) {
    assertOpen()
    return engine.probeEngines(env, timeout)
  }

  function userProfile(content) {
    assertOpen()
    if (content !== undefined) return store.userProfile(string(content))
    return store.userProfile()
  }

  function listOutbox() {
    assertOpen()
    return store.listOutbox()
  }

  function deleteOutbox(id) {
    assertOpen()
    store.deleteOutbox(id)
    return { ok: true }
  }

  function listBots() {
    assertOpen()
    return store.listBots()
  }

  function getBot(id) {
    assertOpen()
    return store.getBot(id)
  }

  function getBotDetail(id) {
    assertOpen()
    const bot = store.getBot(id)
    return { bot, tidyUpStatus: tidy.status(id), soul: store.soul(id), memoryDoc: store.memoryDoc(id) }
  }

  function createBot(input) {
    assertOpen()
    const bot = store.createBot(input)
    return { bot, sync: performSyncHost() }
  }

  function updateBot(id, patch, maxBytes) {
    assertOpen()
    const bot = store.updateBot(id, patch, maxBytes)
    coordinator.resume(id)
    return { bot, sync: performSyncHost() }
  }

  function deleteBot(id) {
    assertOpen()
    store.getBot(id)
    check(!tidy.busy(id), '记忆整理中，请稍后再删除分身', 409)
    check(!scheduler.busy(id), '巡检正在运行，请稍后再删除分身', 409)
    check(!engine.currentTurn(id), '请先停止当前回合再删除分身', 409)
    check(!hasInflightDelivery(id), '跨会话传话正在投递，请稍后再删除分身', 409)
    store.deleteBot(id)
    eventHub.closeBot(id)
    return { ok: true, sync: performSyncHost() }
  }

  function updateSoul(id, content) {
    assertOpen()
    const soul = store.soul(id, string(content))
    return { soul, sync: performSyncHost() }
  }

  function updateMemoryDoc(id, content) {
    assertOpen()
    return { memoryDoc: store.memoryDoc(id, string(content)) }
  }

  function listMemories(id, query = '') {
    assertOpen()
    return store.memories(id, query)
  }

  function addMemory(id, content) {
    assertOpen()
    return store.addMemory(id, content)
  }

  function deleteMemory(id, memoryId) {
    assertOpen()
    store.deleteMemory(id, memoryId)
    return { ok: true }
  }

  function listSkills(id) {
    assertOpen()
    const bot = store.getBot(id)
    return { skills: store.skills(id), mountedSkills: bot.mountedSkills }
  }

  function createSkill(id, input) {
    assertOpen()
    return store.createSkill(id, input)
  }

  function mountSkills(id, mountedSkills) {
    assertOpen()
    check(Array.isArray(mountedSkills), '请提供挂载列表')
    const bot = store.updateBot(id, { mountedSkills })
    return { bot, sync: performSyncHost() }
  }

  function markRead(id) {
    assertOpen()
    const bot = store.markRead(id)
    eventHub.notifyState(bot)
    return { bot }
  }

  function listMessages(id) {
    assertOpen()
    return store.messages(id)
  }

  function listFiles(id, root, path) {
    assertOpen()
    return listBotFiles(store, id, root, path)
  }

  function readFile(id, root, path) {
    assertOpen()
    const { content, revision } = openBotFile(store, id, root, path)
    return { root, path, content, revision }
  }

  function writeFile(id, root, path, content, revision) {
    assertOpen()
    validateText(content)
    const file = openBotFile(store, id, root, path)
    check(revision === undefined || file.revision === revision, '文件或目录已变更，请重新打开', 409)
    let effects
    switch (root === 'home' && path) {
      case 'bot.json':
      case 'schedules.json': {
        let config
        try { config = JSON.parse(content) } catch { check(false, '请输入合法的 JSON') }
        check(redactSecrets(content) === content, '配置中疑似包含凭据，请移除后保存')
        if (path === 'bot.json') {
          const current = store.getBot(id)
          check(config && typeof config === 'object' && !Array.isArray(config) && Object.keys(config).length &&
            Object.keys(config).every(key => Object.hasOwn(current, key)), '分身配置字段无效')
          effects = updateBot(id, config, maxFileBytes)
        } else {
          // 调度器每轮都从 Store 读取计划，无需重启或立即触发巡检。
          check(Array.isArray(config), '巡检计划应为数组')
          effects = schedules(id, config, maxFileBytes)
        }
        break
      }
      case 'SOUL.md':
      case 'MEMORY.md': {
        const clean = redactSecrets(content)
        validateText(clean)
        if (path === 'SOUL.md') effects = { sync: updateSoul(id, clean).sync }
        else updateMemoryDoc(id, clean)
        break
      }
      default:
        check(redactSecrets(content) === content, '内容疑似包含凭据，请移除后保存')
        save(file.target, content, file.mode)
    }
    return { ...readFile(id, root, path), ...effects }
  }

  const tidy = createTidyUp({
    store, engine, env, eventHub, assertOpen, now: scheduler.now,
    occupied: id => engine.currentTurn(id) || scheduler.busy(id) || hasInflightDelivery(id) || store.queue.first(id),
    onIdle: id => coordinator.resume(id)
  })

  const coordinator = createQueueCoordinator({
    store, eventHub, assertOpen, deliver,
    busy: id => Boolean(engine.currentTurn(id)) || scheduler.busy(id) || tidy.busy(id)
  })

  function deliver(bot, body, acceptMessage, steer = false) {
    check(!tidy.busy(bot.id), '记忆整理中，请稍后再加塞', 409)
    function startTurn(bot, prompt, options) {
      const resume = () => startPanelTurn(bot, prompt, { ...options, acceptMessage })
      const run = steer && engine.currentTurn(bot.id)
      if (!run) return resume()
      return engine.steerTurn(run.runId, {
        content: prompt, context: options?.additionalContext, acceptMessage, resume
      })
    }
    return trackDelivery(bot.id, postMessageImpl({
      store, bot, env, brainDirs, body, acceptMessage, startTurn,
      emit: eventHub.emit,
      relay: sendToTarget
    }))
  }

  function postMessage(botId, body) {
    assertOpen()
    check(body && typeof body === 'object' && !Array.isArray(body), '请提供有效消息对象')
    const bot = store.getBot(botId)
    const queued = coordinator.enqueueIfBusy(botId, body)
    return queued ? Promise.resolve(queued) : deliver(bot, body)
  }

  function abortTurn(botId, runId) {
    assertOpen()
    store.getBot(botId)
    const run = engine.currentTurn(botId)
    check(run && (!runId || runId === run.runId), '当前没有对应的运行中回合', 409)
    engine.abortTurn(run.runId)
    return { runId: run.runId, status: 'stopping' }
  }

  function listMentionTargets({ currentBotId, query = '' } = {}) {
    assertOpen()
    return listTargetsImpl({ store, brainDirs, env, currentBotId, query })
  }

  function readTargetContext({ targetType, targetId, maxTurns, maxChars } = {}) {
    assertOpen()
    return readTargetContextImpl({ store, brainDirs, env, targetType, targetId, maxTurns, maxChars })
  }

  function sendToTarget(req) {
    assertOpen()
    check(req && typeof req === 'object' && !Array.isArray(req), '请提供有效传话参数')
    return trackDelivery(req.sourceBotId ?? null, sendToTargetImpl({
      store,
      engine,
      tidying: tidy.busy,
      startTurn: startConversation,
      hostSession,
      env,
      signal: shutdownController.signal,
      sourceBotId: req.sourceBotId,
      targetType: req.targetType,
      targetId: req.targetId,
      message: req.message,
      title: req.title,
      hopCount: req.hopCount,
      maxHops: req.maxHops,
      wait: req.wait === true
    }))
  }

  function subscribe(botId, listener, options) {
    assertOpen()
    return eventHub.subscribe(botId, listener, options)
  }

  function schedules(botId, items, maxBytes) {
    assertOpen()
    if (items !== undefined) check(Array.isArray(items), '请提供定时巡检列表')
    const list = store.schedules(botId, items, maxBytes)
    const latestRuns = list.flatMap(plan => scheduler.history(botId, plan.id, 1))
    return { schedules: list, latestRuns }
  }

  function runScheduleNow(botId, scheduleId, opts) {
    assertOpen()
    return scheduler.runNow(botId, scheduleId, opts)
  }

  function scheduleHistory(botId, scheduleId, limit) {
    assertOpen()
    store.getBot(botId)
    return scheduler.history(botId, scheduleId, limit)
  }

  async function tick() {
    if (closing) return
    return scheduler.tick()
  }

  if (autoStart) start()

  return Object.freeze({
    start,
    close,
    bootstrap,
    syncHost,
    getSyncStatus,
    probeEngines,
    userProfile,
    listOutbox,
    deleteOutbox,
    listBots,
    getBot,
    getBotDetail,
    runTidyUp: tidy.run,
    getTidyUpRun: tidy.detail,
    undoTidyUp: tidy.undo,
    createBot,
    updateBot,
    deleteBot,
    updateSoul,
    updateMemoryDoc,
    listMemories,
    addMemory,
    deleteMemory,
    listSkills,
    createSkill,
    mountSkills,
    markRead,
    listMessages,
    listFiles,
    readFile,
    writeFile,
    listQueue: coordinator.listQueue,
    editQueuedMessage: coordinator.editQueuedMessage,
    removeQueuedMessage: coordinator.removeQueuedMessage,
    steerQueuedMessage: coordinator.steerQueuedMessage,
    postMessage,
    abortTurn,
    listMentionTargets,
    readTargetContext,
    sendToTarget,
    subscribe,
    schedules,
    runScheduleNow,
    scheduleHistory,
    tick
  })
}
