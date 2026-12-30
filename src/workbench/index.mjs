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
import { listBotFiles, maxFileBytes, openBotFile, validateRevision, validateText } from '../store/bot-files.mjs'
import { createTidyUp } from './tidy-up.mjs'
import { createEventHub } from './event-hub.mjs'
import { createPluginUpdater } from './updater.mjs'

const editableBotFields = new Set(['name', 'role', 'engine', 'model', 'effort', 'permissionMode', 'defaultCwd',
  'mascot', 'color', 'mountedSkills', 'tidyUp'])
const readonlyBotFields = new Set(['id', 'createdAt', 'updatedAt', 'unreadCount'])

function editableConfig(config, original) {
  check(config && typeof config === 'object' && !Array.isArray(config), '分身配置字段无效')
  const patch = {}
  for (const [key, value] of Object.entries(config)) {
    if (readonlyBotFields.has(key)) {
      // 磁盘中的历史未读数可能与实时计数不同，按打开的文件版本核对只读字段。
      check(value === original[key], key + ' 为只读字段，不能修改')
    } else {
      check(editableBotFields.has(key), '分身配置字段无效')
      patch[key] = value
    }
  }
  check(Object.keys(patch).length, '请提供可编辑的分身配置字段')
  return patch
}

function cloneSyncStatus(status) {
  return {
    ...status,
    companions: { ...status.companions },
    errors: [...status.errors]
  }
}

/**
 * Workbench 单一深模块外部接缝：
 * 协调对话、传话、巡检、记忆整理与插件版本更新的互斥和待发队列交接，
 * 统一管理分身文件、宿主同步、事件快照与关闭顺序。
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
  schedulerOptions = {},
  updaterOptions = {}
} = {}) {
  check(ports && typeof ports === 'object' && !Array.isArray(ports), 'ports 配置无效')
  check(schedulerOptions && typeof schedulerOptions === 'object' && !Array.isArray(schedulerOptions), 'schedulerOptions 配置无效')
  check(updaterOptions && typeof updaterOptions === 'object' && !Array.isArray(updaterOptions), 'updaterOptions 配置无效')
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
    eventHub = createEventHub({ store, engine, tidyStatus: id => tidy.status(id), updateStatus: () => updater.getSnapshot() })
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
        eventHub.refreshState(run.botId, { run })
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

  function getBusySummary() {
    const bots = store.listBots()
    let turns = 0
    let routines = 0
    let tidyUps = 0
    let queuedMessages = 0
    const affected = new Set()
    for (const bot of bots) {
      if (engine.currentTurn(bot.id)) { turns++; affected.add(bot.name) }
      if (scheduler.busy(bot.id)) { routines++; affected.add(bot.name) }
      if (tidy.busy(bot.id)) { tidyUps++; affected.add(bot.name) }
      const qLen = store.queue.list(bot.id).length
      if (qLen > 0) { queuedMessages += qLen; affected.add(bot.name) }
    }
    const deliveries = inflightDeliveries.size
    for (const botId of inflightDeliveries.values()) {
      const match = bots.find(b => b.id === botId)
      if (match) affected.add(match.name)
    }
    const reasons = []
    if (turns) reasons.push(`${turns} 个分身正在回复`)
    if (routines) reasons.push(`${routines} 个定时巡检正在运行`)
    if (tidyUps) reasons.push(`${tidyUps} 个分身正在整理记忆`)
    if (deliveries) reasons.push(`${deliveries} 条跨会话传话正在投递`)
    if (queuedMessages) reasons.push(`${queuedMessages} 条待发队列消息未发出`)
    return {
      busy: reasons.length > 0,
      reasons,
      affectedBots: [...affected],
      counts: { turns, routines, tidyUps, deliveries, queuedMessages }
    }
  }

  const updater = createPluginUpdater({
    store,
    dataDir: resolvedDataDir,
    env,
    pluginRoot: updaterOptions.pluginRoot,
    pluginMeta: updaterOptions.pluginMeta,
    isLocalSource: ports.updater?.isLocalSource,
    getBusySummary,
    ports: ports.updater ?? {},
    options: updaterOptions,
    onChange: update => {
      if (!closing) eventHub.broadcastGlobal({ type: 'plugin-update', update })
    }
  })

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
    updater.start()
  }

  // 先拒绝新请求、停止出队、中止整理与传话，再依次停止更新检查与巡检，等待整理进程与临时目录回收。
  // 中止剩余回合并等投递收尾后，依次关闭订阅与 SQLite。单步失败不阻断后续清理。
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
      await runStep(() => updater.stop())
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
    return { userProfile: store.userProfile(), bots, availableSkills, sync: cloneSyncStatus(syncStatus), update: updater.getSnapshot() }
  }

  function getUpdateStatus() {
    assertOpen()
    return updater.getSnapshot()
  }

  function checkUpdate(options = {}) {
    assertOpen()
    return updater.check(options)
  }

  function updatePreferences(patch) {
    assertOpen()
    return updater.updatePreferences(patch)
  }

  function applyUpdate(options) {
    assertOpen()
    return updater.apply(options)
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
    validateRevision(revision)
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
          effects = updateBot(id, editableConfig(config, JSON.parse(file.content)), maxFileBytes)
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
    store, engine, env, eventHub, assertOpen, now: scheduler.now, signal: shutdownController.signal,
    occupied: id => engine.currentTurn(id) || scheduler.busy(id) || hasInflightDelivery(id) || store.queue.first(id),
    onIdle: id => coordinator.resume(id)
  })

  const coordinator = createQueueCoordinator({
    store, eventHub, assertOpen, deliver,
    busy: id => Boolean(engine.currentTurn(id)) || scheduler.busy(id) || tidy.busy(id)
  })

  function deliver(bot, body, acceptMessage, steer = false) {
    check(!tidy.busy(bot.id), steer ? '记忆整理中，请稍后再加塞' : '记忆整理中，请稍后再发送', 409)
    check(!scheduler.busy(bot.id), steer ? '巡检正在运行，请稍后再加塞' : '巡检正在运行，请稍后再发送', 409)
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

  function subscribeWorkbench(listener, options) {
    assertOpen()
    const { snapshot, unsubscribe, focus } = eventHub.subscribeWorkbench(listener, options)
    return Object.freeze({
      snapshot, unsubscribe,
      focus(botId) {
        assertOpen()
        return focus(botId)
      }
    })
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
    getUpdateStatus,
    checkUpdate,
    updatePreferences,
    applyUpdate,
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
    subscribeWorkbench,
    schedules,
    runScheduleNow,
    scheduleHistory,
    tick
  })
}
