import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPanelServer } from '../src/server/index.mjs'
import { createWorkbench } from '../src/workbench/index.mjs'

const id = 'ci-bot'
const defaults = { on: true, every: 'night', at: '03:00' }
function fixture(t, runTurn, abortTurn = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-tidy-')))
  const dataDir = join(root, 'data')
  const home = join(dataDir, 'bots', id)
  const clock = { date: new Date(2026, 5, 1, 2, 45) }
  const calls = []
  const driver = {
    id: 'agy', label: '桩', presets: [], listModels: async () => [], probe: async () => ({ available: true }), abortTurn,
    runTurn(ctx) { calls.push(ctx); return runTurn?.(ctx) ?? { text: '收到', engineSessionId: 'chat' } }
  }
  const options = { dataDir, syncRoot: join(root, 'plugin'), ports: { drivers: [driver], routineIo: { now: () => clock.date } } }
  let wb = createWorkbench(options)
  t.after(async () => {
    await wb.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { wb, home, dataDir, clock, calls, async reopen() { await wb.close(); return wb = createWorkbench(options) } }
}

test('新旧分身补齐默认整理配置，保留旧数据，配置与文件直改使用相同校验', async t => {
  const { wb, home, reopen } = fixture(t)
  assert.deepEqual(wb.createBot({ name: '助手' }).bot.tidyUp, defaults)
  const path = join(home, 'bot.json')
  const { tidyUp, ...legacy } = wb.getBot(id)
  writeFileSync(path, JSON.stringify(legacy))
  const next = await reopen()
  assert.deepEqual(next.getBot(id), { ...legacy, tidyUp: defaults })
  assert.deepEqual(JSON.parse(readFileSync(path)), next.getBot(id))
  for (const invalid of [null, {}, { on: 'true' }, { every: 'month' }, { at: '24:00' }, { at: '3:60' }, { extra: 1 }]) {
    const tidyUp = invalid && Object.keys(invalid).length ? { ...defaults, ...invalid } : invalid
    assert.throws(() => next.updateBot(id, { tidyUp }), { status: 400 })
    assert.throws(() => next.writeFile(id, 'home', 'bot.json', JSON.stringify({ tidyUp })), { status: 400 })
  }
  const weekly = { on: false, every: 'week', at: '23:59' }
  next.writeFile(id, 'home', 'bot.json', JSON.stringify({ tidyUp: weekly }))
  assert.deepEqual(next.getBot(id).tidyUp, weekly)
})

test('没有新增对话，手动和自动整理均零调用，不生成回执，重启不重查同一槽', async t => {
  const { wb, calls, clock, reopen } = fixture(t)
  const result = await wb.runTidyUp(id)
  assert.equal(result.status, 'skipped')
  assert.equal(result.reason, '暂无新增对话，无需整理')
  clock.date.setHours(9)
  await wb.tick()
  const checked = wb.getBotDetail(id).tidyUpStatus.lastCheckedSlot
  assert.equal(checked, new Date(2026, 5, 1, 3).toISOString())
  assert.deepEqual(wb.listMessages(id), [])
  const next = await reopen()
  await next.postMessage(id, { content: '下个槽再处理' })
  await next.tick()
  assert.equal(next.getBotDetail(id).tidyUpStatus.lastCheckedSlot, checked)
  assert.equal(calls.length, 0)
})

const output = { memory: '喜欢桂花茶', archive: ['喜欢乌龙茶'], added: ['喜欢桂花茶'], merged: 1 }
const answer = data => ({ text: JSON.stringify(data), engineSessionId: 'tidy' })

test('休眠跨过时间槽仅补跑一次，先快照再只读整理，增量、索引、安静回执与普通会话隔离', async t => {
  let snapshot
  const { wb, home, dataDir, clock, calls, reopen } = fixture(t, ctx => {
    if (!ctx.runId.startsWith('tidy:')) return
    const db = new DatabaseSync(join(dataDir, 'memory.sqlite'), { readOnly: true })
    try { snapshot = db.prepare('SELECT * FROM tidy_runs ORDER BY rowid DESC').get() } finally { db.close() }
    return answer(output)
  })
  wb.updateBot(id, { permissionMode: 'full-access', defaultCwd: dataDir, model: '测试模型' })
  wb.updateMemoryDoc(id, '喜欢乌龙茶')
  rmSync(join(home, 'memory'), { recursive: true })
  await wb.tick()
  await wb.postMessage(id, { content: '换成桂花茶', stream: true })
  const unread = wb.getBot(id).unreadCount
  const events = []
  wb.subscribe(id, event => events.push(event))
  clock.date.setDate(4)
  clock.date.setHours(10)
  await Promise.all([wb.tick(), wb.tick()])
  assert.equal(calls.length, 2)
  const ctx = calls[1]
  assert.equal(snapshot.before_memory, '喜欢乌龙茶')
  assert.equal(snapshot.before_archive, null)
  assert.match(snapshot.before_memory_hash, /^[a-f0-9]{64}$/)
  assert.equal(ctx.permissionMode, 'read-only')
  assert.equal(ctx.env.AGY_BOT_INTERNAL, '1')
  assert.notEqual(ctx.cwd, dataDir)
  assert.equal(ctx.model, '测试模型')
  assert.equal(ctx.engineSessionId, undefined)
  for (const word of ['换成桂花茶', '收到', '喜欢乌龙茶']) assert.ok(ctx.input.includes(word))
  assert.equal(wb.readFile(id, 'home', 'MEMORY.md').content, output.memory)
  assert.match(wb.readFile(id, 'home', 'memory/archive.md').content, /喜欢乌龙茶/)
  const db = new DatabaseSync(join(dataDir, 'memory.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH ?').get(output.memory).n, 1)
    assert.equal(db.prepare('SELECT count(*) n FROM inbox').get().n, 0)
  } finally { db.close() }
  assert.equal(wb.getBot(id).unreadCount, unread)
  assert.deepEqual(wb.listOutbox(), [])
  const messages = wb.listMessages(id)
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'receipt'])
  const receipt = messages.at(-1)
  assert.equal(receipt.tidyUpRunId, snapshot.id)
  assert.equal(receipt.content, '已整理记忆 · 3 处变更')
  assert.ok(events.some(e => e.message?.tidyUpRunId === receipt.tidyUpRunId))
  assert.equal((await wb.runTidyUp(id)).status, 'skipped')
  const next = await reopen()
  assert.deepEqual(next.getTidyUpRun(id, receipt.tidyUpRunId).summary,
    { added: output.added, merged: 1, archived: 1, total: 3 })
  await next.postMessage(id, { content: '再来一杯', stream: true })
  assert.equal(calls[2].engineSessionId, 'chat')
  await next.tick()
  assert.equal(calls.length, 3)
  clock.date.setDate(5)
  await next.tick()
  assert.equal(calls.length, 4)
  assert.match(calls[3].input, /再来一杯/)
  assert.doesNotMatch(calls[3].input, /换成桂花茶|已整理记忆/)
  assert.equal(next.getBotDetail(id).tidyUpStatus.lastRunAt, clock.date.toISOString())
})

test('撤销还原原文、归档的缺失或已有状态、索引和回执，跨分身不可查询或撤销', async t => {
  const { wb, home, reopen } = fixture(t, () => answer(output))
  const original = '  喜欢乌龙茶\r\n'
  const file = join(home, 'memory', 'archive.md')
  wb.createBot({ id: 'other', name: '另一个分身' })
  wb.updateMemoryDoc(id, original)
  await wb.postMessage(id, { content: '换茶' })
  const { run } = await wb.runTidyUp(id)
  const next = await reopen()
  const events = []
  next.subscribe(id, e => events.push(e))
  assert.throws(() => next.getTidyUpRun('other', run.id), { status: 404 })
  assert.throws(() => next.undoTidyUp('other', run.id), { status: 404 })
  assert.ok(next.undoTidyUp(id, run.id).run.undone)
  assert.ok(next.getTidyUpRun(id, run.id).undone)
  assert.ok(events.some(e => e.message?.undone))
  assert.equal(next.listMessages(id).length, 2)
  assert.ok(next.listMessages(id).at(-1).undone)
  assert.equal(next.readFile(id, 'home', 'MEMORY.md').content, original)
  assert.equal(existsSync(file), false)
  assert.equal(next.listMemories(id, '桂花茶').length, 0)
  assert.equal(next.listMemories(id, '乌龙茶').length, 1)
  assert.throws(() => next.undoTidyUp(id, run.id), { status: 409 })
  const archive = '旧记录\r\n'
  writeFileSync(file, archive)
  const again = await next.runTidyUp(id)
  assert.ok(readFileSync(file, 'utf8').startsWith(archive))
  next.undoTidyUp(id, again.run.id)
  assert.equal(readFileSync(file, 'utf8'), archive)
})

test('整理中和撤销前都校验两个文件，改动过则保留人工编辑', async t => {
  const wait = Promise.withResolvers()
  const { wb, home } = fixture(t, () => wait.promise)
  await wb.postMessage(id, { content: '换茶' })
  const pending = wb.runTidyUp(id)
  wb.updateMemoryDoc(id, '人工改写')
  wait.resolve(answer(output))
  await assert.rejects(pending, { status: 409 })
  assert.equal(wb.getBotDetail(id).memoryDoc, '人工改写')
  const { run } = await wb.runTidyUp(id)
  const path = join(home, 'memory', 'archive.md')
  wb.updateMemoryDoc(id, '新内容')
  assert.throws(() => wb.undoTidyUp(id, run.id), { status: 409 })
  assert.equal(wb.getBotDetail(id).memoryDoc, '新内容')
  assert.match(readFileSync(path, 'utf8'), /喜欢乌龙茶/)
  wb.updateMemoryDoc(id, output.memory)
  writeFileSync(path, '新归档')
  assert.throws(() => wb.undoTidyUp(id, run.id), { status: 409 })
  assert.equal(readFileSync(path, 'utf8'), '新归档')
  assert.equal(wb.getBotDetail(id).memoryDoc, output.memory)
  assert.equal(wb.getTidyUpRun(id, run.id).undone, false)
})

test('新分身重启不会补跑创建之前的槽位，每周只在周一到点后补跑', async t => {
  const { wb, clock, reopen, calls } = fixture(t, () => answer(output))
  clock.date.setHours(16)
  wb.createBot({ id: 'weekly', name: '周报', tidyUp: { ...defaults, every: 'week' } })
  await wb.postMessage('weekly', { content: '下周再整理' })
  const next = await reopen()
  await next.tick()
  clock.date.setDate(8)
  clock.date.setHours(2)
  await next.tick()
  assert.equal(calls.length, 0)
  clock.date.setHours(4)
  await next.tick()
  assert.equal(calls.length, 1)
  assert.equal(next.getBotDetail('weekly').tidyUpStatus.lastRunSlot, new Date(2026, 5, 8, 3).toISOString())
  await next.postMessage('weekly', { content: '下次' })
  clock.date.setDate(12)
  await next.tick()
  assert.equal(calls.length, 1)
})

const plan = { id: 'daily', name: '日检', cron: '* * * * *', prompt: '检查进度', enabled: false }

test('对话与巡检忙时不抢占，空闲后补跑；巡检的提示和回报不消耗整理额度', async t => {
  const release = Promise.withResolvers()
  const { wb, clock, calls } = fixture(t, ctx => ctx.prompt === '对话' ? release.promise :
    ctx.runId.startsWith('tidy:') ? answer(output) : { text: '巡检完成' })
  wb.schedules(id, [plan])
  const routine = wb.runScheduleNow(id, plan.id, { skipPrecheck: true })
  await assert.rejects(wb.runTidyUp(id), { status: 409 })
  assert.equal((await routine).status, 'success')
  assert.equal((await wb.runTidyUp(id)).status, 'skipped')
  assert.equal(calls.length, 1)
  await wb.postMessage(id, { content: '对话', stream: true })
  clock.date.setHours(6)
  await wb.tick()
  await assert.rejects(wb.runTidyUp(id), { status: 409 })
  assert.equal(calls.length, 2)
  release.resolve({ text: '回答' })
  await new Promise(resolve => setImmediate(resolve))
  await wb.tick()
  assert.equal(calls.length, 3)
  assert.doesNotMatch(calls.at(-1).prompt, /检查进度|巡检完成/)
  assert.match(calls.at(-1).prompt, /回答/)
})

test('整理独占分身，允许排队，拒绝删除、加塞和传话，结束后自动回复', async t => {
  const gate = Promise.withResolvers()
  const { wb, calls } = fixture(t, ctx => ctx.runId.startsWith('tidy:') ? gate.promise : { text: '收到' })
  wb.schedules(id, [plan])
  await wb.postMessage(id, { content: '换茶' })
  const result = wb.runTidyUp(id)
  const events = []
  const { snapshot } = wb.subscribe(id, event => events.push(event))
  try {
    assert.equal(snapshot.tidyUpStatus.running, true)
    const queued = await wb.postMessage(id, { content: '下一杯', stream: true })
    assert.ok(queued.queued)
    await assert.rejects(wb.runTidyUp(id), { status: 409 })
    assert.throws(() => wb.deleteBot(id), { status: 409 })
    assert.throws(() => wb.runScheduleNow(id, plan.id), { status: 409 })
    await assert.rejects(wb.steerQueuedMessage(id, queued.item.id), { status: 409 })
    const incoming = await wb.sendToTarget({ targetType: 'bot', targetId: id, message: '传话' })
    assert.equal(incoming.status, 'busy')
    assert.equal(calls.length, 1)
  } finally {
    gate.resolve(answer(output))
    await result
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(events.some(e => e.type === 'done'))
  assert.equal(wb.listMessages(id).at(-1).content, '收到')
  assert.deepEqual(wb.listQueue(id), [])
  const runId = wb.listMessages(id)[1].tidyUpRunId
  wb.deleteBot(id)
  wb.createBot({ id, name: '新分身' })
  assert.throws(() => wb.getTidyUpRun(id, runId), { status: 404 })
  assert.equal(wb.getBotDetail(id).tidyUpStatus.lastMessageCursor, 0)
})

test('关闭主动中止整理，等待驱动回收并清除临时目录与未完成的快照', async t => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const abort = t.mock.fn()
  const warn = t.mock.method(console, 'warn', () => {})
  const { wb, reopen, dataDir } = fixture(t, ctx => {
    started.resolve(ctx)
    return gate.promise
  }, abort)
  await wb.postMessage(id, { content: '换茶' })
  const pending = wb.runTidyUp(id)
  const ctx = await started.promise
  let closed = false
  const close = wb.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  const premature = closed
  gate.resolve(answer(output))
  await assert.rejects(pending, { name: 'AbortError' })
  await close
  assert.equal(ctx.env.AGY_BOT_INTERNAL, '1')
  assert.ok(ctx.signal.aborted)
  assert.equal(abort.mock.callCount(), 1)
  assert.equal(abort.mock.calls[0].arguments[0], ctx.runId)
  assert.equal(premature, false)
  assert.equal(existsSync(ctx.cwd), false)
  assert.ok(warn.mock.callCount())
  const db = new DatabaseSync(join(dataDir, 'memory.sqlite'), { readOnly: true })
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM tidy_runs').get().n, 0) } finally { db.close() }
  const next = await reopen()
  assert.equal(next.listMessages(id).length, 1)
  assert.equal(next.getBotDetail(id).tidyUpStatus.lastMessageCursor, 0)
})

test('回环接口鉴权、整理期间发消息入队、SSE 推送与重连、撤销冲突和恢复', async t => {
  const gate = Promise.withResolvers()
  const { wb, dataDir } = fixture(t, ctx => ctx.runId.startsWith('tidy:') ? gate.promise : { text: '收到' })
  await wb.postMessage(id, { content: '换茶' })
  const server = createPanelServer({ PLUGIN_DATA: dataDir }, { workbench: wb })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const route = base + '/api/bots/' + id
  const page = await fetch(base)
  const Cookie = page.headers.get('set-cookie').split(';')[0]
  const csrf = (await page.text()).match(/name="agy-bot-csrf" content="([^"]+)"/)[1]
  const post = (path, body, headers = { Cookie, 'X-Agy-Bot-Csrf': csrf }) =>
    fetch(route + path, { method: 'POST', headers, body: JSON.stringify(body) })
  const stream = () => fetch(route + '/stream', { signal: AbortSignal.timeout(5000) }).then(res => res.body.pipeThrough(new TextDecoderStream()).getReader())
  const read = async (reader, pattern) => {
    let lines = ''
    while (!pattern.test(lines)) {
      const { done, value } = await reader.read()
      assert.ok(!done)
      lines += value
    }
    return lines
  }
  let reader
  try {
    assert.equal((await post('/tidy-up/run', {}, { Cookie })).status, 401)
    assert.equal((await fetch(route + '/tidy-up/runs/unknown')).status, 401)
    reader = await stream()
    await read(reader, /event: status/)
    const pending = post('/tidy-up/run')
    await read(reader, /"running":true/)
    assert.equal((await post('/tidy-up/run')).status, 409)
    const queued = await post('/messages', { content: '另一杯', stream: true })
    assert.ok((await queued.json()).queued)
    gate.resolve(answer(output))
    const result = await (await pending).json()
    const path = '/tidy-up/runs/' + result.run.id
    assert.match(await read(reader, /event: done/), /event: tidy-up[\s\S]*已整理记忆/)
    await reader.cancel()
    reader = await stream()
    assert.match(await read(reader, /event: status/), /tidyUpRunId/)
    const detail = await fetch(route + path, { headers: { Cookie } })
    assert.deepEqual((await detail.json()).run, result.run)
    assert.equal((await post(path + '/undo', {}, {})).status, 401)
    wb.updateMemoryDoc(id, '手动保存')
    const conflict = await post(path + '/undo')
    assert.equal(conflict.status, 409)
    assert.match((await conflict.json()).error, /已被修改/)
    wb.updateMemoryDoc(id, output.memory)
    const undo = await post(path + '/undo')
    assert.equal((await undo.json()).run.undone, true)
    assert.match(await read(reader, /"undone":true/), /已撤销/)
  } finally {
    gate.resolve(answer(output))
    await reader?.cancel()
    await new Promise(resolve => server.close(resolve))
  }
})

test('关闭自动整理后只允许手动运行，模型结果逐项脱敏，后台回执不触发未读', async t => {
  const marker = randomUUID()
  const sample = 'token=' + marker
  const { wb, calls, clock, dataDir } = fixture(t, () => answer({ memory: sample, archive: [sample], added: [sample], merged: 0 }))
  wb.updateBot(id, { tidyUp: { ...defaults, on: false } })
  await wb.postMessage(id, { content: sample })
  clock.date.setDate(3)
  await wb.tick()
  assert.equal(calls.length, 0)
  const result = await wb.runTidyUp(id)
  assert.equal(calls.length, 1)
  assert.equal(existsSync(calls[0].cwd), false)
  assert.equal(wb.getBot(id).unreadCount, 0)
  assert.equal(wb.listOutbox().length, 0)
  for (const text of [calls[0].input, JSON.stringify(result.run), wb.readFile(id, 'home', 'MEMORY.md').content,
    wb.readFile(id, 'home', 'memory/archive.md').content]) {
    assert.ok(!text.includes(marker))
    assert.ok(text.includes('[REDACTED]'))
  }
  for (const name of ['memory.sqlite', 'memory.sqlite-wal']) {
    assert.ok(!readFileSync(join(dataDir, name)).includes(marker))
  }
})

test('结构化结果无效时保留原件和消息游标，同一个自动槽不重试，手动仍可整理', async t => {
  const { wb, calls, clock, reopen } = fixture(t, () => calls.length === 1 ? { text: '无效结果' } : answer(output))
  t.mock.method(console, 'warn', () => {})
  await wb.postMessage(id, { content: '换成桂花茶' })
  const original = wb.getBotDetail(id).memoryDoc
  clock.date.setHours(8)
  await wb.tick()
  const next = await reopen()
  await next.tick()
  assert.equal(calls.length, 1)
  assert.equal(next.getBotDetail(id).memoryDoc, original)
  assert.equal(next.getBotDetail(id).tidyUpStatus.lastMessageCursor, 0)
  assert.equal(next.listMessages(id).length, 1)
  assert.equal((await next.runTidyUp(id)).status, 'completed')
  assert.match(calls[1].prompt, /换成桂花茶/)
})

test('整理或撤销提交失败时回滚两份文件、索引、回执与游标', async t => {
  const { wb, home } = fixture(t, () => answer(output))
  const archive = join(home, 'memory', 'archive.md')
  const original = wb.getBotDetail(id).memoryDoc
  await wb.postMessage(id, { content: '换茶' })
  const exec = DatabaseSync.prototype.exec
  function failCommit() {
    return t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (sql === 'COMMIT') throw new Error('模拟提交失败')
      return exec.call(this, sql)
    })
  }
  const first = failCommit()
  await assert.rejects(wb.runTidyUp(id), /模拟提交失败/)
  first.mock.restore()
  assert.equal(wb.readFile(id, 'home', 'MEMORY.md').content, original)
  assert.equal(existsSync(archive), false)
  assert.equal(wb.listMessages(id).length, 1)
  assert.equal(wb.getBotDetail(id).tidyUpStatus.lastMessageCursor, 0)
  const { run } = await wb.runTidyUp(id)
  const second = failCommit()
  assert.throws(() => wb.undoTidyUp(id, run.id), /模拟提交失败/)
  second.mock.restore()
  assert.equal(wb.readFile(id, 'home', 'MEMORY.md').content, output.memory)
  assert.match(readFileSync(archive, 'utf8'), /喜欢乌龙茶/)
  assert.equal(wb.getTidyUpRun(id, run.id).undone, false)
  assert.equal(wb.listMemories(id, '桂花茶').length, 1)
  assert.equal((await wb.runTidyUp(id)).status, 'skipped')
})

test('人工删除记忆文件后撤销返回冲突，不重建也不碰归档', async t => {
  const { wb, home } = fixture(t, () => answer(output))
  await wb.postMessage(id, { content: '换茶' })
  const { run } = await wb.runTidyUp(id)
  const path = join(home, 'MEMORY.md')
  rmSync(path)
  assert.throws(() => wb.undoTidyUp(id, run.id), { status: 409 })
  assert.equal(existsSync(path), false)
  assert.match(readFileSync(join(home, 'memory', 'archive.md'), 'utf8'), /喜欢乌龙茶/)
})

test('同文连续整理必须逆序撤销，回执时间、上次整理槽位和时间同步还原', async t => {
  const { wb, clock } = fixture(t, () => answer({ ...output, archive: [] }))
  await wb.postMessage(id, { content: '第一轮' })
  const first = await wb.runTidyUp(id)
  clock.date.setDate(2)
  await wb.postMessage(id, { content: '第二轮' })
  const second = await wb.runTidyUp(id)
  assert.throws(() => wb.undoTidyUp(id, first.run.id), { status: 409 })
  const undo = wb.undoTidyUp(id, second.run.id)
  assert.equal(undo.message.createdAt, second.message.createdAt)
  assert.deepEqual(undo.message, wb.listMessages(id).at(-1))
  const previous = wb.getBotDetail(id).tidyUpStatus
  assert.equal(previous.lastRunAt, first.run.finishedAt)
  assert.equal(previous.lastRunSlot, first.run.slot)
  wb.undoTidyUp(id, first.run.id)
  const empty = wb.getBotDetail(id).tidyUpStatus
  assert.equal(empty.lastRunAt, null)
  assert.equal(empty.lastRunSlot, null)
  assert.equal(empty.lastMessageCursor, 0)
  assert.equal(empty.lastCheckedSlot, second.run.slot)
})

test('整理中禁止撤销，模型试图清空原记忆时返回 502 与可操作提示', async t => {
  const gate = Promise.withResolvers()
  const { wb, calls, dataDir } = fixture(t, () => calls.length === 1 ? answer(output) : gate.promise)
  const events = []
  wb.subscribe(id, e => events.push(e))
  await wb.postMessage(id, { content: '第一轮' })
  const first = await wb.runTidyUp(id)
  await wb.postMessage(id, { content: '第二轮' })
  const next = wb.runTidyUp(id)
  try {
    assert.throws(() => wb.undoTidyUp(id, first.run.id), { status: 409, message: /忙碌/ })
  } finally {
    gate.resolve(answer({ ...output, memory: '   ' }))
  }
  await assert.rejects(next, { status: 502 })
  assert.match(events.at(-1).error, /整理结果格式无效/)
  assert.equal(wb.getBotDetail(id).memoryDoc, output.memory)
  const db = new DatabaseSync(join(dataDir, 'memory.sqlite'), { readOnly: true })
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM tidy_runs').get().n, 1) } finally { db.close() }
})

test('整理按 60 条和 48000 字符分批，单条超长内容安全截断，后续消息不丢不重', async t => {
  const { wb, calls, reopen } = fixture(t, () => answer({ ...output, archive: [] }))
  for (let i = 0; i < 61; i++) await wb.postMessage(id, { content: '第' + i + '条' })
  await wb.postMessage(id, { content: '超长' + '🌳"'.repeat(30000) })
  await wb.postMessage(id, { content: '末条' })
  await wb.runTidyUp(id)
  const next = await reopen()
  for (let i = 0; i < 3; i++) await next.runTidyUp(id)
  assert.equal((await next.runTidyUp(id)).status, 'skipped')
  const batches = calls.map(ctx => JSON.parse(ctx.prompt.split('\n').at(-1)).dialogue)
  assert.deepEqual(batches.map(rows => rows.length), [60, 1, 1, 1])
  assert.equal(batches[0].at(-1).content, '第59条')
  assert.equal(batches[1][0].content, '第60条')
  assert.ok(batches[2][0].content.startsWith('超长'))
  assert.ok(batches[2][0].content.isWellFormed())
  assert.equal(batches[3][0].content, '末条')
  assert.ok(calls.every(ctx => ctx.prompt.length <= 48000))
})

test('快照读取受阻时向页面透传安全错误，自动整理日志包含状态和摘要', async t => {
  const { wb, calls, home, clock } = fixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  await wb.postMessage(id, { content: '待整理' })
  const events = []
  wb.subscribe(id, event => events.push(event))
  writeFileSync(join(home, 'memory', 'archive.md'), Buffer.from([0]))
  clock.date.setHours(8)
  await wb.tick()
  assert.equal(calls.length, 0)
  assert.match(events.at(-1)?.error ?? '', /二进制/)
  const log = warn.mock.calls.at(-1).arguments.join(' ')
  assert.match(log, /415.*二进制/)
  assert.ok(!log.includes(home))
  await assert.rejects(wb.runTidyUp(id), { status: 415 })
})
