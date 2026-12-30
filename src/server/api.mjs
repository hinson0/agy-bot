import { check, string } from '../store/files.mjs'
import { validateRevision } from '../store/bot-files.mjs'

export const botFileRoute = /^\/api\/bots\/([^/]+)\/(files?)$/
export const tidyRunRoute = /^\/api\/bots\/([^/]+)\/tidy-up\/runs\/([^/]+)(\/undo)?$/

async function jsonBody(req, fileRequest) {
  const chunks = []
  // 文件正文按解码后的 UTF-8 字节数校验；预留 JSON 转义所需的传输空间。
  const limit = fileRequest ? 4 * 1024 * 1024 : 1024 * 1024
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= limit, '请求内容过大', 413)
    chunks.push(chunk)
  }
  if (!size) return {}
  let raw
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    check(false, '请求必须使用 UTF-8 编码')
  }
  const body = JSON.parse(raw)
  check(body && typeof body === 'object' && !Array.isArray(body), '请提供 JSON 对象')
  return body
}

/**
 * HTTP 路由负责解析 JSON、校验参数与分发请求。常规业务委派给 Workbench，
 * 事件流订阅、焦点切换与关闭委派给 SSE 适配器。
 */
export async function api(req, url, { workbench, sse, res, version, csrfToken }) {
  const method = req.method
  const file = botFileRoute.exec(url.pathname)
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await jsonBody(req, file) : {}
  if (file) {
    const id = decodeURIComponent(file[1])
    const root = url.searchParams.get('root') ?? undefined
    const path = url.searchParams.get('path') ?? ''
    if (file[2] === 'files' && method === 'GET') return workbench.listFiles(id, root, path)
    if (file[2] === 'file' && method === 'GET') return workbench.readFile(id, root, path)
    if (file[2] === 'file' && method === 'PUT') {
      validateRevision(body.revision)
      return workbench.writeFile(id, root, path, body.content, body.revision)
    }
    check(false, '文件接口不支持此操作', 405)
  }
  const route = method + ' ' + url.pathname
  switch (route) {
    case 'GET /api/health': return { ok: true, version, sync: workbench.getSyncStatus(), activeStreams: sse.activeCount() }
    case 'GET /api/stream':
      return sse.subscribeWorkbench(url.searchParams.get('clientId'), url.searchParams.get('botId'), res)
    case 'PUT /api/stream/focus':
      check(body.botId == null || typeof body.botId === 'string', '分身标识无效')
      return sse.focus(body.clientId, body.botId)
    case 'POST /api/stream/close': return sse.closeClient(body.clientId)
    case 'POST /api/sync-host': return workbench.syncHost()
    case 'GET /api/engines': return { engines: await workbench.probeEngines() }
    case 'GET /api/outbox': return { outbox: workbench.listOutbox() }
    case 'GET /api/targets': return workbench.listMentionTargets({
      currentBotId: url.searchParams.get('currentBotId'),
      query: url.searchParams.get('q') ?? ''
    })
    case 'POST /api/targets/read': return workbench.readTargetContext({
      targetType: body.targetType,
      targetId: body.targetId,
      maxTurns: body.maxTurns,
      maxChars: body.maxChars
    })
    case 'POST /api/targets/send': return workbench.sendToTarget({
      sourceBotId: body.sourceBotId,
      targetType: body.targetType,
      targetId: body.targetId,
      message: body.message,
      title: body.title,
      hopCount: body.hopCount
    })
    case 'GET /api/bootstrap': return { version, ...workbench.bootstrap(), csrfToken }
    case 'GET /api/update': return workbench.getUpdateStatus()
    case 'POST /api/update/check': return await workbench.checkUpdate({ manual: true })
    case 'PATCH /api/update/preferences': return workbench.updatePreferences(body)
    case 'POST /api/update/apply': {
      const result = workbench.applyUpdate(body)
      res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result))
      return
    }
    case 'GET /api/user-profile': return { userProfile: workbench.userProfile() }
    case 'PUT /api/user-profile': return { userProfile: workbench.userProfile(string(body.userProfile ?? body.content)) }
    case 'GET /api/bots': return { bots: workbench.listBots() }
    case 'POST /api/bots': return workbench.createBot(body)
  }

  const outbox = /^\/api\/outbox\/([^/]+)$/.exec(url.pathname)
  if (method === 'DELETE' && outbox) {
    return workbench.deleteOutbox(decodeURIComponent(outbox[1]))
  }

  const match = /^\/api\/bots\/([^/]+)(\/.*)?$/.exec(url.pathname)
  check(match, '接口不存在', 404)
  const [, encoded, suffix = ''] = match
  const id = decodeURIComponent(encoded)
  workbench.getBot(id)

  const tidy = tidyRunRoute.exec(url.pathname)
  if (tidy) {
    const runId = decodeURIComponent(tidy[2])
    if (method === 'GET' && !tidy[3]) return { run: workbench.getTidyUpRun(id, runId) }
    if (method === 'POST' && tidy[3]) return workbench.undoTidyUp(id, runId)
  }

  const routine = /^\/schedules\/([^/]+)\/(run|runs)$/.exec(suffix)
  if (routine) {
    const scheduleId = decodeURIComponent(routine[1])
    if (method === 'POST' && routine[2] === 'run') {
      return { run: await workbench.runScheduleNow(id, scheduleId, { skipPrecheck: body.skipPrecheck }) }
    }
    if (method === 'GET' && routine[2] === 'runs') {
      return { runs: workbench.scheduleHistory(id, scheduleId, Number(url.searchParams.get('limit') ?? 20)) }
    }
  }

  const queued = /^\/queue\/([^/]+)(\/steer)?$/.exec(suffix)
  if (queued) {
    const itemId = decodeURIComponent(queued[1])
    if (queued[2]) {
      check(method === 'POST', '接口不存在', 404)
      return workbench.steerQueuedMessage(id, itemId)
    }
    if (method === 'PATCH') return workbench.editQueuedMessage(id, itemId, body)
    if (method === 'DELETE') return workbench.removeQueuedMessage(id, itemId)
  }

  switch (method + ' ' + suffix) {
    case 'POST /tidy-up/run': return workbench.runTidyUp(id)
    case 'GET /queue': return { queue: workbench.listQueue(id) }
    case 'GET ': return workbench.getBotDetail(id)
    case 'PATCH ': return workbench.updateBot(id, body)
    case 'DELETE ': return workbench.deleteBot(id)
    case 'PUT /soul': return workbench.updateSoul(id, body.soul ?? body.content)
    case 'PUT /memory-doc': return workbench.updateMemoryDoc(id, body.memoryDoc ?? body.content)
    case 'GET /memories': return { memories: workbench.listMemories(id, url.searchParams.get('q') ?? '') }
    case 'POST /memories': return { memory: workbench.addMemory(id, body.content) }
    case 'GET /skills': return workbench.listSkills(id)
    case 'POST /skills': return { skill: workbench.createSkill(id, body) }
    case 'PUT /skills/mounted': return workbench.mountSkills(id, body.mountedSkills)
    case 'GET /schedules': return workbench.schedules(id)
    case 'PUT /schedules': {
      check(Array.isArray(body.schedules), '请提供定时巡检列表')
      return workbench.schedules(id, body.schedules)
    }
    case 'GET /messages': return { messages: workbench.listMessages(id) }
    case 'GET /stream': return sse.subscribe(id, res, { clientId: url.searchParams.get('clientId') ?? undefined })
    case 'POST /messages': return workbench.postMessage(id, body)
    case 'POST /abort': return workbench.abortTurn(id, body.runId)
    case 'POST /mark-read': return workbench.markRead(id)
  }

  const memory = /^\/memories\/([^/]+)$/.exec(suffix)
  if (method === 'DELETE' && memory) {
    return workbench.deleteMemory(id, decodeURIComponent(memory[1]))
  }
  check(false, '接口不存在', 404)
}
