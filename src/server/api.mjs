import { check, string } from '../store/files.mjs'
import { abortBotTurn, currentTurn, probeEngines } from '../engines/index.mjs'
import { listMentionTargets, readTargetContext, sendToTarget, postMessage } from '../sessions/index.mjs'

async function jsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= 1024 * 1024, '内容超过 1 MB', 413)
    chunks.push(chunk)
  }
  if (!size) return {}
  const body = JSON.parse(Buffer.concat(chunks).toString())
  check(body && typeof body === 'object' && !Array.isArray(body), '请提供 JSON 对象')
  return body
}

export async function api(req, url, { store, version, csrfToken, env, streams, res, host, scheduler }) {
  const method = req.method
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await jsonBody(req) : {}
  const route = method + ' ' + url.pathname
  switch (route) {
    case 'GET /api/health': return { ok: true, version, sync: host.status }
    case 'POST /api/sync-host': return host.sync()
    case 'GET /api/engines': return { engines: await probeEngines(env) }
    case 'GET /api/outbox': return { outbox: store.listOutbox() }
    case 'GET /api/targets': return listMentionTargets({
      store, env, currentBotId: url.searchParams.get('currentBotId'), query: url.searchParams.get('q') ?? ''
    })
    case 'POST /api/targets/read': return readTargetContext({
      store, env, targetType: body.targetType, targetId: body.targetId, maxTurns: body.maxTurns, maxChars: body.maxChars
    })
    case 'POST /api/targets/send': return sendToTarget({
      store, env, engineGateway: streams, sourceBotId: body.sourceBotId, targetType: body.targetType,
      targetId: body.targetId, message: body.message, title: body.title, hopCount: body.hopCount
    })
    case 'GET /api/bootstrap': {
      const bots = store.listBots()
      const availableSkills = bots.flatMap(bot => store.skills(bot.id).map(skill => ({ botId: bot.id, ...skill })))
      return { version, userProfile: store.userProfile(), bots, availableSkills, csrfToken, sync: host.status }
    }
    case 'GET /api/user-profile': return { userProfile: store.userProfile() }
    case 'PUT /api/user-profile': return { userProfile: store.userProfile(string(body.userProfile ?? body.content)) }
    case 'GET /api/bots': return { bots: store.listBots() }
    case 'POST /api/bots': return { bot: store.createBot(body), sync: host.sync() }
  }
  const outbox = /^\/api\/outbox\/([^/]+)$/.exec(url.pathname)
  if (method === 'DELETE' && outbox) {
    store.deleteOutbox(decodeURIComponent(outbox[1]))
    return { ok: true }
  }
  const match = /^\/api\/bots\/([^/]+)(\/.*)?$/.exec(url.pathname)
  check(match, '接口不存在', 404)
  const [, encoded, suffix = ''] = match
  const id = decodeURIComponent(encoded)
  const bot = store.getBot(id)
  const routine = /^\/schedules\/([^/]+)\/(run|runs)$/.exec(suffix)
  if (routine) {
    const scheduleId = decodeURIComponent(routine[1])
    if (method === 'POST' && routine[2] === 'run') {
      const run = await scheduler.runNow(id, scheduleId, { skipPrecheck: body.skipPrecheck })
      return { run }
    }
    if (method === 'GET' && routine[2] === 'runs') {
      return { runs: scheduler.history(id, scheduleId, Number(url.searchParams.get('limit') ?? 20)) }
    }
  }
  function plans(items) {
    const schedules = store.schedules(id, items)
    const latestRuns = schedules.flatMap(plan => scheduler.history(id, plan.id, 1))
    return { schedules, latestRuns }
  }
  switch (method + ' ' + suffix) {
    case 'GET ': return { bot, soul: store.soul(id), memoryDoc: store.memoryDoc(id) }
    case 'PATCH ': return { bot: store.updateBot(id, body), sync: host.sync() }
    case 'DELETE ':
      check(!scheduler.busy(id), '巡检正在运行，请稍后再删除分身', 409)
      check(!currentTurn(id, store), '请先停止当前回合再删除分身', 409)
      store.deleteBot(id)
      streams.closeBot(id)
      return { ok: true, sync: host.sync() }
    case 'PUT /soul': return { soul: store.soul(id, string(body.soul ?? body.content)), sync: host.sync() }
    case 'PUT /memory-doc': return { memoryDoc: store.memoryDoc(id, string(body.memoryDoc ?? body.content)) }
    case 'GET /memories': return { memories: store.memories(id, url.searchParams.get('q') ?? '') }
    case 'POST /memories': return { memory: store.addMemory(id, body.content) }
    case 'GET /skills': return { skills: store.skills(id), mountedSkills: bot.mountedSkills }
    case 'POST /skills': return { skill: store.createSkill(id, body) }
    case 'PUT /skills/mounted': {
      const { mountedSkills } = body
      check(Array.isArray(mountedSkills), '请提供挂载列表')
      return { bot: store.updateBot(id, { mountedSkills }), sync: host.sync() }
    }
    case 'GET /schedules': return plans()
    case 'PUT /schedules': {
      const items = body.schedules
      check(Array.isArray(items), '请提供定时巡检列表')
      return plans(items)
    }
    case 'GET /messages': return { messages: store.messages(id) }
    case 'GET /stream': return streams.subscribe(id, res)
    case 'POST /messages':
      check(!currentTurn(id, store), '该分身正在回复，请先停止当前回合', 409)
      return postMessage({ store, bot, streams, env, body })
    case 'POST /abort': {
      const run = currentTurn(id, store)
      check(run && (!body.runId || body.runId === run.runId), '当前没有对应的运行中回合', 409)
      abortBotTurn(run.runId)
      return { runId: run.runId, status: 'stopping' }
    }
    case 'POST /mark-read': {
      const updated = store.markRead(id)
      streams.notifyRoutine(id)
      return { bot: updated }
    }
  }
  const memory = /^\/memories\/([^/]+)$/.exec(suffix)
  if (method === 'DELETE' && memory) {
    store.deleteMemory(id, decodeURIComponent(memory[1]))
    return { ok: true }
  }
  check(false, '接口不存在', 404)
}
