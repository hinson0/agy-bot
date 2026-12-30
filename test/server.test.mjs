import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { get } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { createPanelServer } from '../src/server/index.mjs'
import { createSseAdapter } from '../src/server/streams.mjs'
import { createEventHub } from '../src/workbench/event-hub.mjs'

const { version: pluginVersion } = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))

async function fixture(t, token = randomUUID(), runTurn = async () => ({ text: '测试回复' })) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-server-'))
  let server
  const close = async () => {
    server.close()
    await once(server, 'close')
  }
  t.after(async () => {
    await close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  async function start() {
    if (server) await close()
    const driver = {
      id: 'agy', label: '测试引擎', probe: async () => ({ available: true }), listModels: async () => [],
      runTurn, abortTurn() {}
    }
    server = createPanelServer({
      PLUGIN_DATA: dataDir, PLUGIN_ROOT: join(dataDir, 'plugin'), ANTIGRAVITY_SIDECAR_UI_TOKEN: token
    }, { ports: { drivers: [driver] } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    const auth = { 'X-Sidecar-Token': token }
    const request = (path, method = 'GET', data, headers = auth) => fetch(origin + path, {
      method, headers, body: JSON.stringify(data)
    })
    async function api(path, method, data, headers) {
      const result = await request('/api' + path, method, data, headers)
      assert.equal(result.status, 200, path)
      return result.json()
    }
    return { origin, request, api, auth, server, restart: start }
  }
  return start()
}

async function session(request, path = '/') {
  const page = await request(path, 'GET', undefined, {})
  assert.equal(page.status, 200)
  const cookie = page.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly; SameSite=Strict/)
  const html = await page.text()
  const csrf = html.match(/name="agy-bot-csrf" content="([^"]+)"/)[1]
  return { Cookie: cookie.split(';')[0], 'X-Agy-Bot-Csrf': csrf }
}

test('两个入口及静态资源禁用缓存，宿主令牌不回显', async t => {
  const { request, auth } = await fixture(t)
  for (const path of ['/', '/sidebar', '/mascots.js', '/bot-files.js', '/app.js', '/app.css', '/assets/logo.svg']) {
    const page = await request(path, 'GET', undefined, {})
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('cache-control'), 'no-store, max-age=0')
    const body = await page.text()
    if (path === '/' || path === '/sidebar') {
      for (const file of ['/mascots.js', '/bot-files.js', '/app.js', '/app.css', '/assets/logo.svg']) assert.ok(body.includes(file + '?v=' + pluginVersion))
      assert.ok(!body.includes('innerHTML'))
      assert.ok(!body.includes(auth['X-Sidecar-Token']))
    }
    if (path === '/mascots.js') {
      assert.ok(body.startsWith('window.AGY_BOT_MASCOTS = '))
      const payload = JSON.parse(body.slice('window.AGY_BOT_MASCOTS = '.length).replace(/;\s*$/, ''))
      assert.equal(payload.mascots.length, 100)
      assert.equal(payload.categories.length, 10)
      for (const id of ['visor', 'radar', 'owl', 'prism', 'core', 'bolt']) assert.ok(payload.mascots.some(item => item.id === id))
      assert.equal(new Set(payload.mascots.map(item => item.id)).size, 100)
    }
    if (path === '/app.js') {
      assert.doesNotMatch(body, /innerHTML/)
      assert.doesNotMatch(body, /inlinePattern\.lastIndex/)
      assert.match(body, /new RegExp\(INLINE_PATTERN_SOURCE,\s*'g'\)/)
      assert.ok(body.includes('dataset.theme'))
      assert.ok(body.includes('renderMarkdown'))
      assert.ok(body.includes('md-table'))
    }
    if (path === '/app.css') {
      assert.ok(body.includes('--ab-muted'))
      assert.ok(!body.includes('var(--secondary)'))
      assert.ok(body.includes(':root[data-theme="dark"]'))
    }
  }
  await session(request, '/sidebar?token=' + auth['X-Sidecar-Token'])
})

test('两入口都提供详情、文件和固定对话页签，编辑器支持快捷保存与放弃修改确认', async t => {
  const { request } = await fixture(t)
  for (const path of ['/', '/sidebar']) {
    const html = await (await request(path)).text()
    for (const label of ['详情', '文件', '对话']) assert.ok(html.includes('>' + label + '</button>'))
    assert.ok(html.includes('aria-label="刷新目录树"'))
    assert.ok(html.includes('aria-label="文件内容"'))
    assert.ok(html.includes('放弃修改'))
  }
  const js = await (await request('/bot-files.js')).text()
  assert.doesNotMatch(js, /innerHTML/)
  for (const key of ['metaKey', 'ctrlKey', 'preventDefault', '未保存', 'revision']) assert.ok(js.includes(key), key)
})

test('输入框上方提供待发队列，运行中能继续发送且加塞无需选择打断方式', async t => {
  const { request } = await fixture(t)
  for (const path of ['/', '/sidebar']) {
    const html = await (await request(path)).text()
    assert.ok(/aria-label="待发队列"[\s\S]*<form id="composer"/.test(html))
    assert.ok(!/innerHTML|打断还是排队|热注入|中断续接/.test(html))
  }
  const script = await (await request('/app.js')).text()
  for (const text of ['加塞', '编辑', '移除', 'queue', '/steer']) assert.ok(script.includes(text), text)
  assert.doesNotMatch(script, /innerHTML|打断还是排队|热注入|中断续接|\bconfirm\s*\(/)
  assert.doesNotMatch(script, /#send['"]\)\.(?:hidden|disabled)\s*=.*running/)
})

test('输入框底部可打开运行设置，执行引擎可筛选并联动模型、思考与目录权限', async t => {
  const { request } = await fixture(t)
  const html = await (await request('/sidebar')).text()
  const composer = html.match(/<form id="composer"[^>]*>([\s\S]*?)<\/form>/)?.[1]
  assert.match(composer, /<textarea[\s\S]*aria-controls="runtime"/)
  assert.ok(/<input type="search"[^>]*aria-label="筛选执行引擎"/.test(html))
  assert.ok(/role="radiogroup" aria-label="执行引擎"/.test(html))
  for (const name of ['model', 'effort', 'permissionMode']) assert.ok(html.includes('name="' + name + '"'))
  const script = await (await request('/app.js')).text()
  for (const field of ['version', 'available', 'diagnostic', 'efforts', 'models']) {
    assert.ok(script.includes('.' + field), field)
  }
})

test('通讯录和顶栏仅在运行中或有未读时提示，接收跨分身状态与重连快照', async t => {
  const { request } = await fixture(t)
  const html = await (await request('/')).text()
  assert.ok(/aria-label="运行中"[^>]*hidden/.test(html))
  assert.ok(/title="标为已读"[^>]*hidden/.test(html))
  const script = await (await request('/app.js')).text()
  assert.match(script, /['"]bot-state['"]/)
  assert.match(script, /\.botStates\b/)
  assert.match(script, /visibilitychange/)
  assert.match(script, /\.status === 'running'/)
  assert.match(script, /\.unreadCount > 0/)
  assert.match(script, /\/mark-read/)
  const styles = await (await request('/app.css')).text()
  assert.ok(!/\b(?:idle|online)[-_]?(?:dot|indicator)|(?:background|color):\s*(?:green|lime)\b/i.test(html + script + styles))
})

test('工作台统一绘制 100 款分身图标，选择器只提交图标，运行和未读提示独立显示', async t => {
  const { runInNewContext } = await import('node:vm')
  const { request } = await fixture(t)
  const catalog = await (await request('/mascots.js')).text()
  const script = await (await request('/app.js')).text()
  const styles = await (await request('/app.css')).text()
  const html = await (await request('/')).text()
  assert.doesNotMatch(html + script + styles, /look-colors|look-swatches|color-swatch|renderColors|\bPALETTE\b|配色/)
  assert.doesNotMatch(script, /\bbotLook\b|createDraft\.color|\bd\.color\b|patchRuntime\(\s*\{[^}]*color/)
  assert.match(html, /title="点击切换分身图标"/)
  assert.match(script, /点击头像可切换图标/)
  const tile = styles.match(/\.avatar-tile\s*\{([^}]*)\}/)[1]
  assert.match(tile, /linear-gradient\(143deg, #8077ff 0%, #4538c8 100%\)/)
  assert.match(tile, /overflow:\s*hidden/)
  assert.doesNotMatch(tile, /border:/)
  const start = script.indexOf('const SVG_NS =')
  const end = script.indexOf('const csrf =')
  assert.ok(start > 0 && end > start)
  const findNode = (root, pred) => {
    if (pred(root)) return root
    for (const child of root.children || []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  class Node {
    children = []
    attrs = {}
    style = {}
    dataset = {}
    get classList() { return { toggle() {} } }
    constructor(tag, ns) { this.tag = tag; this.ns = ns }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children }
    addEventListener(type, listener) { this['on' + type] = listener }
    setAttribute(key, value) { this.attrs[key] = String(value) }
    scrollIntoView() {}
    querySelector(selector) {
      const match = selector.match(/^\[data-mascot="([^"]+)"\]$/)
      return match ? findNode(this, node => node !== this && node.dataset?.mascot === match[1]) : null
    }
  }
  const document = {
    createElement: tag => new Node(tag),
    createElementNS: (ns, tag) => new Node(tag, ns),
    createTextNode: text => Object.assign(new Node('#text'), { textContent: text })
  }
  const page = { document, Node, window: {} }
  runInNewContext(catalog + '\n' + script.slice(start, end) + '\nthis.__exports = { TEMPLATES, botMascot }', page)
  const { TEMPLATES, botMascot } = page.__exports
  const mascotIds = new Set(page.window.AGY_BOT_MASCOTS.mascots.map(item => item.id))
  for (const tpl of TEMPLATES) {
    assert.ok(!('color' in tpl), tpl.id)
    assert.ok(mascotIds.has(tpl.mascot), tpl.id)
    assert.equal(page.createAvatar(tpl, 16).children[0].attrs.viewBox, '0 0 64 64')
  }
  const shapes = new Set()
  for (const item of page.window.AGY_BOT_MASCOTS.mascots) {
    const avatar = page.createAvatar({ mascot: item.id })
    assert.deepEqual(avatar, page.createAvatar({ mascot: item.id, color: '#fb7185' }), item.id)
    assert.equal(avatar.className, 'avatar-tile')
    assert.doesNotMatch(avatar.style.cssText, /color|background|border:/)
    const [svg] = avatar.children
    assert.equal(svg.ns, 'http://www.w3.org/2000/svg')
    assert.equal(svg.tag, 'svg')
    assert.deepEqual(svg.attrs, { width: '26', height: '26', viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': 'true' })
    shapes.add(JSON.stringify(svg.children.map(n => [n.tag, n.attrs])))
  }
  assert.equal(shapes.size, 100)
  const fallback = { document, Node, window: {} }
  runInNewContext(script.slice(start, end), fallback)
  const ciFallback = botMascot({ id: 'ci-bot', mascot: '' })
  assert.ok(mascotIds.has(ciFallback))
  assert.equal(botMascot({ id: 'ci-bot', mascot: 'unknown' }), ciFallback)
  assert.equal(botMascot({}), 'visor')
  for (const size of [16, 20, 54, 128]) {
    const avatar = page.createAvatar({ mascot: 'visor' }, size)
    assert.deepEqual(fallback.createAvatar({ mascot: 'radar' }, size), avatar)
    assert.deepEqual(page.createAvatar({}, size), avatar)
    assert.deepEqual(page.createAvatar({ id: 'ci-bot' }, size), page.createAvatar({ mascot: ciFallback }, size))
    assert.equal(avatar.children[0].attrs.width, String(size))
    assert.equal(avatar.children[0].attrs.height, String(size))
    assert.ok(avatar.style.cssText.includes('border-radius:' + Math.max(5, Math.round(size * 0.28)) + 'px'))
  }
  for (const compact of [false, true]) {
    let selection
    const picker = page.createLookPicker({ mascot: '', compact, onSelect: next => { selection = { ...next } } })
    const grid = picker.children.find(node => node.attrs.role === 'listbox')
    const visorBtn = grid.children.find(node => node.dataset.mascot === 'visor')
    const owlBtn = grid.children.find(node => node.dataset.mascot === 'owl')
    assert.equal(grid.children.length, 100)
    assert.equal(visorBtn.attrs['aria-selected'], 'true')
    owlBtn.onclick()
    assert.deepEqual(selection, { mascot: 'owl' })
    assert.equal(owlBtn.attrs['aria-selected'], 'true')
    assert.equal(visorBtn.attrs['aria-selected'], 'false')
    const randomBtn = findNode(picker, node => String(node.className || '').includes('icon-random-btn'))
    randomBtn.onclick()
    assert.deepEqual(Object.keys(selection), ['mascot'])
    assert.ok(mascotIds.has(selection.mascot) && selection.mascot !== 'owl')
    const catRow = picker.children.find(node => node.attrs.role === 'tablist')
    catRow.children[2].onclick()
    const before = selection.mascot
    randomBtn.onclick()
    assert.deepEqual(Object.keys(selection), ['mascot'])
    assert.ok(mascotIds.has(selection.mascot) && selection.mascot !== before)
  }
  assert.equal(page.botIndicators({ status: 'idle', unreadCount: 0 }).length, 0)
  const [pulse, badge] = page.botIndicators({ status: 'running', unreadCount: 3 })
  assert.match(pulse.className, /pulse/)
  assert.equal(badge.textContent, 3)
})

test('两入口首屏右栏收起，宽屏保存开关，窄分屏使用切换器与抽屉', async t => {
  const { request } = await fixture(t)
  for (const path of ['/', '/sidebar']) {
    const html = await (await request(path)).text()
    assert.ok(/<button[^>]*aria-controls="drawer"[^>]*aria-expanded="false"/.test(html))
    assert.ok(/<aside[^>]*\binert\b/.test(html))
    assert.ok(/<select[^>]*aria-label="切换分身"/.test(html))
  }
  const script = await (await request('/app.js')).text()
  assert.match(script, /agy-bot:right-panel-open/)
  assert.match(script, /localStorage\.getItem/)
  assert.match(script, /localStorage\.setItem/)
  const styles = await (await request('/app.css')).text()
  assert.match(styles, /@media \(width < 900px\)/)
  assert.match(styles, /\.app-shell\s*\{[^}]*color:\s*var\(--ab-text\)/)
  assert.match(styles, /color-mix\(in srgb, var\(--text\) (?:7[2-9]|8[0-2])%, var\(--bg\)\)/)
})

test('拒绝无凭证、伪造、跨站、错误端口和过期会话，允许两种合法凭证', async t => {
  const { request, origin, api, auth, restart } = await fixture(t)
  const creds = await session(request)
  const path = '/api/user-profile'
  const put = headers => request(path, 'PUT', { content: '档案' }, headers)
  for (const headers of [{}, { 'X-Sidecar-Token': randomUUID() }, { Cookie: creds.Cookie },
    { ...creds, Cookie: 'other=' + randomUUID() }, { ...creds, 'X-Agy-Bot-Csrf': randomUUID() }]) {
    assert.equal((await put(headers)).status, 401)
  }
  for (const headers of [{ Origin: 'https://example.org' }, { Origin: 'http://127.0.0.1:1' },
    { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await put({ ...creds, ...headers })).status, 403)
    assert.equal((await request(path, 'GET', undefined, headers)).status, 403)
  }
  for (const headers of [{ Origin: 'https://example.org' }, { Origin: 'http://127.0.0.1:1' }]) {
    assert.equal((await put({ ...auth, ...headers })).status, 403)
  }
  for (const headers of [{ Origin: 'plugin://agy-bot' }, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await put({ ...auth, ...headers })).status, 200)
  }
  const meta = await request('/_sidecar/get-conversation-metadata', 'POST', { conversationId: 'c1' }, { ...auth, Origin: 'plugin://agy-bot' })
  assert.equal(meta.status, 200)
  assert.deepEqual(await meta.json(), {})
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal((await request('/api/bots/ci-bot', method, {}, {})).status, 401)
  }
  assert.equal((await request(path, 'GET', undefined, {})).status, 401)
  assert.equal((await put({ ...creds, Origin: origin })).status, 200)
  assert.equal((await api('/user-profile', 'GET', undefined, { Cookie: creds.Cookie })).userProfile, '档案')
  assert.ok((await api('/health')).ok)
  assert.equal((await put(auth)).status, 200)
  const next = await restart()
  assert.equal((await next.request(path, 'PUT', {}, creds)).status, 401)
  assert.notEqual((await session(next.request))['X-Agy-Bot-Csrf'], creds['X-Agy-Bot-Csrf'])
})

test('独立运行无需宿主令牌，浏览器通过 CSRF 和会话操作', async t => {
  const { request, api } = await fixture(t, '')
  const credentials = await session(request)
  assert.equal((await request('/api/health', 'GET', undefined, {})).status, 200)
  assert.equal((await request('/api/bootstrap', 'GET', undefined, { Origin: 'null' })).status, 403)
  const data = await api('/bootstrap', 'GET', undefined, credentials)
  assert.equal(data.csrfToken, credentials['X-Agy-Bot-Csrf'])
  assert.equal(data.version, pluginVersion)
  assert.equal(data.bots[0].id, 'ci-bot')
  assert.deepEqual(data.availableSkills, [])
  assert.equal((await request('/api/bots', 'POST', {}, {})).status, 401)
  assert.equal((await api('/user-profile', 'PUT', { userProfile: '本地' }, credentials)).userProfile, '本地')
})

test('工作台 API 全流程，重启后读回档案、四件套、消息与索引', async t => {
  const { request, api, restart } = await fixture(t)
  const base = '/bots/review'
  await api('/user-profile', 'PUT', { userProfile: '用户偏好' })
  assert.equal((await request('/api/bots', 'POST', { name: '非法', id: '../abc' })).status, 400)
  assert.equal((await request('/api/bots/..%2Fabc')).status, 400)
  assert.equal((await api('/bots', 'POST', { id: 'review', name: '评审' })).bot.permissionMode, 'read-only')
  assert.equal((await api('/bots')).bots.length, 2)
  await api(base, 'PATCH', { role: '审查文档', model: 'default', effort: 'high' })
  await api(base + '/soul', 'PUT', { soul: '先看术语' })
  await api(base + '/memory-doc', 'PUT', { memoryDoc: '注意中文标点' })
  const { memory } = await api(base + '/memories', 'POST', { content: '临时约定' })
  assert.equal((await request('/api/bots/ci-bot/memories/' + memory.id, 'DELETE')).status, 404)
  await api(base + '/memories/' + memory.id, 'DELETE')
  await api(base + '/skills', 'POST', { name: 'terms', content: '# 术语表' })
  await api(base + '/skills/mounted', 'PUT', { mountedSkills: ['terms'] })
  const { schedules } = await api(base + '/schedules', 'PUT', { schedules: [{ name: '日检', cron: '0 9 * * *' }] })
  const { message } = await api(base + '/messages', 'POST', { content: '检查术语' })
  assert.equal(message.role, 'user')
  assert.equal((await api(base + '/mark-read', 'POST')).bot.unreadCount, 0)
  const next = await restart()
  const bootstrap = await next.api('/bootstrap')
  assert.equal(bootstrap.userProfile, '用户偏好')
  assert.equal(bootstrap.availableSkills[0].botId, 'review')
  const detail = await next.api(base)
  assert.equal(detail.bot.role, '审查文档')
  assert.equal(detail.soul, '先看术语')
  assert.equal(detail.memoryDoc, '注意中文标点')
  assert.equal((await next.api(base + '/memories?q=中文')).memories.length, 1)
  const catalog = await next.api(base + '/skills')
  assert.deepEqual(catalog.mountedSkills, ['terms'])
  assert.equal(catalog.skills[0].summary, '术语表')
  assert.deepEqual((await next.api(base + '/schedules')).schedules, schedules)
  assert.deepEqual((await next.api(base + '/messages')).messages, [message])
  assert.deepEqual((await next.api('/bots/ci-bot/messages')).messages, [])
  await next.api(base, 'DELETE')
  assert.equal((await next.request('/api' + base)).status, 404)
})

test('从 Sidecar 目录独立启动，优先使用宿主端口，缺少 SDK 仍可读写', { timeout: 10000 }, async t => {
  const { spawn } = await import('node:child_process')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-panel-'))
  const child = spawn(process.execPath, ['main.mjs'], {
    cwd: new URL('../sidecars/panel/', import.meta.url),
    env: { HOME: dataDir, PLUGIN_DATA: dataDir, PLUGIN_ROOT: join(dataDir, 'plugin'), ANTIGRAVITY_SIDECAR_UI_PORT: '0', PORT: 'invalid' }
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
    rmSync(dataDir, { recursive: true, force: true })
  })
  const [banner] = await once(child.stdout, 'data')
  const port = Number(banner.toString().trim().split(':').at(-1))
  assert.ok(port > 0)
  const origin = 'http://127.0.0.1:' + port
  const page = await fetch(origin + '/')
  assert.doesNotMatch(await page.text(), /preload\.js/)
  const headers = await session(path => fetch(origin + path))
  const response = await fetch(origin + '/api/bots/ci-bot/messages', {
    method: 'POST', headers, body: JSON.stringify({ content: '独立模式' })
  })
  assert.equal((await response.json()).message.content, '独立模式')
  // Verify ANTIGRAVITY_SIDECAR_WEB_PORT takes precedence over ANTIGRAVITY_SIDECAR_UI_PORT
  const { createServer } = await import('node:net')
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const webPort = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const webChild = spawn(process.execPath, ['main.mjs'], {
    cwd: new URL('../sidecars/panel/', import.meta.url),
    env: {
      HOME: dataDir,
      PLUGIN_DATA: dataDir,
      PLUGIN_ROOT: join(dataDir, 'plugin'),
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(webPort),
      ANTIGRAVITY_SIDECAR_UI_PORT: '1',
      PORT: 'invalid'
    }
  })
  t.after(async () => {
    if (webChild.exitCode === null && webChild.signalCode === null) {
      const exit = once(webChild, 'exit')
      webChild.kill()
      await exit
    }
  })
  const [webBanner] = await once(webChild.stdout, 'data')
  assert.equal(Number(webBanner.toString().trim().split(':').at(-1)), webPort)
})

test('拒绝伪造 Host 和顶层数组，空数组不能清空计划', async t => {
  const { origin, auth, request, api } = await fixture(t)
  const response = await new Promise((resolve, reject) => {
    get(origin + '/api/health', { headers: { ...auth, Host: 'evil.example:' + new URL(origin).port } },
      resolve).on('error', reject)
  })
  response.resume()
  assert.equal(response.statusCode, 403)
  const path = '/bots/ci-bot/schedules'
  await api(path, 'PUT', { schedules: [{ name: '保留', cron: '0 10 * * *' }] })
  assert.equal((await request('/api' + path, 'PUT', [])).status, 400)
  assert.equal((await api(path)).schedules.length, 1)
})

test('前端 renderMarkdown 递归解析粗体、链接、删除线与斜体不会死循环', { timeout: 3000 }, async () => {
  const { readFileSync } = await import('node:fs')
  const { runInNewContext } = await import('node:vm')
  const source = readFileSync(new URL('../sidecars/panel/public/app.js', import.meta.url), 'utf8')
  const start = source.indexOf('function safeExternalUrl(')
  const end = source.indexOf('function formatTime(')
  assert.ok(start > 0 && end > start, '未找到 renderMarkdown 源码区段')

  let nodeCount = 0
  function makeNode(tag, text = '') {
    if (++nodeCount > 500) throw new Error('DOM 节点数量异常膨胀，疑似死循环')
    const node = {
      tag, textContent: text, className: '', style: {}, children: [],
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] }
    }
    return node
  }
  const sandbox = {
    URL,
    document: { createTextNode: text => makeNode('#text', text) },
    el: (tag, attrs = {}, ...children) => {
      const node = Object.assign(makeNode(tag, attrs?.text ?? ''), attrs)
      node.append(...children)
      return node
    },
    svgIcon: name => makeNode('svg', name),
    navigator: {},
    setTimeout,
    notify: () => {}
  }
  runInNewContext(source.slice(start, end), sandbox)

  const samples = [
    '距离上一份早报一个小时，**又有 3 条新合并的技术更新**，参考 [**官方公告**](https://example.com/a) 和 ~~旧方案~~ 与 *斜体*。',
    '| 栏目 | 说明 |\n| --- | --- |\n| **重点** | 查看 [文档](https://example.com/b) 和 `code` |\n\n> **引用** 中的 *嵌套* 内容\n\n- **列表项一**\n- ~~删除项~~\n\n```js\nconst ok = true\n```'
  ]
  function render(md) {
    nodeCount = 0
    const root = makeNode('div')
    sandbox.renderMarkdown(root, md)
    assert.ok(root.children.length > 0)
    return root
  }
  const walk = node => [node, ...node.children.flatMap(walk)]
  const tags = (root, tag) => walk(root).filter(node => node.tag === tag)
  const content = root => walk(root).map(n => n.textContent).join('')
  const intro = render(samples[0])
  assert.deepEqual(tags(intro, 'strong').map(content), ['又有 3 条新合并的技术更新', '官方公告'])
  assert.equal(content(tags(intro, 'del')[0]), '旧方案')
  assert.equal(content(tags(intro, 'em')[0]), '斜体')
  const [link] = tags(intro, 'a')
  assert.equal(link.href, 'https://example.com/a')
  assert.equal(link.rel, 'noopener noreferrer')
  assert.equal(link.children[0].tag, 'strong')
  const blocks = render(samples[1])
  assert.equal(tags(blocks, 'td').length, 2)
  assert.equal(tags(blocks, 'li').length, 2)
  assert.equal(content(tags(blocks, 'blockquote')[0]), '引用 中的 嵌套 内容')
  assert.equal(content(tags(blocks, 'code')[0]), 'code')
  const unsafe = '[危险](javascript:alert(1))'
  assert.equal(tags(render(unsafe), 'a').length, 0)
  assert.equal(content(render(unsafe)), unsafe)
  const fence = render('```js\n**原样** https://example.org\n```')
  assert.equal(tags(fence, 'a').length, 0)
  assert.equal(content(tags(fence, 'pre')[0]), '**原样** https://example.org')
  const bare = render('见 https://example.org/guide。！？')
  assert.equal(tags(bare, 'a')[0].href, 'https://example.org/guide')
  assert.equal(content(bare), '见 https://example.org/guide。！？')
  const nested = '**~~'.repeat(10) + '深层正文' + '~~**'.repeat(10)
  const depth = node => 1 + Math.max(0, ...node.children.map(depth))
  const deep = render(nested)
  assert.ok(depth(deep) <= 10)
  assert.match(content(deep), /深层正文/)
  const boundary = makeNode('p')
  sandbox.appendInline(boundary, '**保留原文**', 10)
  assert.deepEqual(boundary.children.map(n => [n.tag, n.textContent]), [['#text', '**保留原文**']])
})

test('两入口的详情记忆页提供整理计划，整理回执独立于消息气泡且支持展开撤销', async t => {
  const { request } = await fixture(t)
  for (const path of ['/', '/sidebar']) {
    const html = await (await request(path)).text()
    const settings = html.match(/<section id="memory"[\s\S]*?<\/section>/)?.[0] ?? ''
    for (const text of ['自动整理', '每晚', '每周一', 'type="time"', '立即整理', 'tidyStatus']) assert.ok(settings.includes(text), text)
  }
  const script = await (await request('/app.js')).text()
  assert.doesNotMatch(script, /innerHTML/)
  for (const text of ['tidyUpRunId', 'tidy-up', '查看 / 撤销', '撤销本次整理', '已撤销', 'lastRunAt', 'refreshMemory']) {
    assert.ok(script.includes(text), text)
  }
  assert.match(script, /if \(message.tidyUpRunId\) return/)
})

test('文件夹读取失败可重新展开，跨页签保存失败有提示，跨分身保存成功通知原分身', async t => {
  const { runInNewContext } = await import('node:vm')
  const { request } = await fixture(t)
  const script = await (await request('/bot-files.js')).text()
  const nodes = new Map()
  function node(tag) {
    return {
      tag, dataset: {}, children: [], isConnected: true, classList: { toggle() {} },
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = items },
      setAttribute() {}, focus() {}, scrollIntoView() {}, querySelectorAll() { return [] },
      cloneNode() { return node(tag) }
    }
  }
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, node(id))
    return nodes.get(id)
  }
  get('textEditor').content = { firstElementChild: node('textarea') }
  get('fileIcon').content = { firstElementChild: node('svg') }
  const document = { getElementById: get, createElement: node, addEventListener() {} }
  const create = runInNewContext(script + '\ncreateFileWorkspace', { document, window: document, URLSearchParams })
  const notices = []
  const changes = []
  let attempts = 0
  let pending
  const file = { root: 'home', name: 'bot.json', path: 'bot.json', type: 'file', content: '{}', revision: '1' }
  const ui = create({
    notify: text => notices.push(text), revealCanvas() {},
    afterSave: async result => changes.push(result.bot.id),
    async api(url, method) {
      if (method === 'PUT') return pending.promise
      if (url.includes('/file?')) return file
      if (url.includes('/files?')) { attempts++; throw new Error('读取失败') }
      return { roots: [{ root: 'home', children: [{ type: 'directory', name: 'memory', path: 'memory' }, file] }] }
    }
  })
  ui.setBot('first')
  await get('refreshFiles').onclick()
  const [folder, button] = get('fileTree').children[0].children[1].children
  for (const open of [true, false, true]) {
    folder.open = open
    await folder.ontoggle()
  }
  assert.equal(attempts, 2)
  await button.onclick()
  const input = get('fileBuffer').children[0]
  input.value = '{"name":"修改"}'
  input.oninput()
  pending = Promise.withResolvers()
  const failed = get('saveFile').onclick()
  get('chatTab').onclick()
  pending.reject(new Error('文件已变更'))
  await failed
  assert.match(notices[0], /bot.json.*文件已变更/)
  await button.onclick()
  pending = Promise.withResolvers()
  const saved = get('saveFile').onclick()
  ui.setBot('second')
  pending.resolve({ ...file, content: input.value, bot: { id: 'first' } })
  await saved
  assert.deepEqual(changes, ['first'])
  assert.equal(get('filePane').hidden, true)
})

// 按帧读取真实 HTTP 响应。保留读端直到服务端主动结束，以模拟宿主没有转发取消。
async function openStream(request, path) {
  const response = await request('/api' + path)
  assert.equal(response.status, 200, path)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async function next(expected) {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) {
        assert.equal(buffer, '')
        assert.equal(expected, 'EOF', '事件流提前结束')
        return
      }
      buffer += value
    }
    const end = buffer.indexOf('\n\n')
    const frame = buffer.slice(0, end)
    buffer = buffer.slice(end + 2)
    if (expected === '心跳') return assert.equal(frame, ': keep-alive')
    const [event, data] = frame.split('\n')
    assert.equal(event, 'event: ' + expected)
    return JSON.parse(data.slice(6))
  }
}

test('工作台单流连续切换 20 次，原响应每次收到目标分身完整快照', { timeout: 8000 }, async t => {
  const { request, api } = await fixture(t)
  const ids = ['ci-bot', 'review', 'daily']
  for (const id of ids.slice(1)) await api('/bots', 'POST', { id, name: id })
  for (const id of ids) await api('/bots/' + id + '/messages', 'POST', { content: '历史-' + id })
  const clientId = 'panel:single_1.0-test'
  const next = await openStream(request, '/stream?clientId=' + clientId + '&botId=ci-bot')
  for (let i = 0; i <= 20; i++) {
    const botId = ids[i % ids.length]
    if (i) assert.deepEqual(await api('/stream/focus', 'PUT', { clientId, botId }), { ok: true, botId })
    const frame = await next('status')
    assert.equal(frame.botId, botId)
    assert.equal(frame.status, 'idle')
    assert.equal(frame.partial, '')
    assert.deepEqual(frame.messages.map(m => m.content), ['历史-' + botId])
    assert.deepEqual(frame.queue, [])
    assert.deepEqual(frame.tidyUpStatus, (await api('/bots/' + botId)).tidyUpStatus)
    assert.deepEqual(frame.botStates.map(s => s.botId).sort(), [...ids].sort())
    const health = await api('/health')
    assert.equal(health.activeStreams, 1)
    assert.ok(!JSON.stringify(health).includes(clientId))
  }
})

test('切走后同一流收到原分身未读摘要，切回后新回复不再增加未读', { timeout: 5000 }, async t => {
  const { request, api } = await fixture(t)
  await api('/bots', 'POST', { id: 'review', name: '核验' })
  const next = await openStream(request, '/stream?clientId=page&botId=ci-bot')
  const focus = botId => api('/stream/focus', 'PUT', { clientId: 'page', botId })
  const reply = () => api('/bots/ci-bot/messages', 'POST', { content: '检查', stream: true })
  await next('status')
  await focus('review')
  assert.equal((await next('status')).botId, 'review')
  await reply()
  assert.equal((await next('bot-state')).status, 'running')
  assert.deepEqual(await next('bot-state'), { type: 'bot-state', botId: 'ci-bot', status: 'idle', unreadCount: 1 })
  assert.equal((await api('/bots/ci-bot')).bot.unreadCount, 1)
  await focus('ci-bot')
  assert.equal((await next('status')).messages.at(-1).content, '测试回复')
  const { runId } = await reply()
  assert.equal((await next('status')).runId, runId)
  assert.equal((await next('message')).message.content, '测试回复')
  assert.equal((await next('done')).runId, runId)
  assert.equal((await api('/bots/ci-bot')).bot.unreadCount, 1)
  assert.equal((await api('/bots/ci-bot/messages')).messages.length, 4)
})

test('流式回复中切走隔离增量，切回从同一回合的完整草稿继续到结束', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const { request, api } = await fixture(t, undefined, ({ onDelta, signal }) => {
    signal.addEventListener('abort', () => finished.resolve(), { once: true })
    started.resolve(onDelta)
    return finished.promise
  })
  await api('/bots', 'POST', { id: 'review', name: '核验' })
  const next = await openStream(request, '/stream?clientId=page&botId=ci-bot')
  const focus = botId => api('/stream/focus', 'PUT', { clientId: 'page', botId })
  await next('status')
  const { runId } = await api('/bots/ci-bot/messages', 'POST', { content: '检查', stream: true })
  assert.equal((await next('status')).runId, runId)
  const delta = await started.promise
  delta('一')
  assert.equal((await next('delta')).delta, '一')
  await focus('review')
  assert.equal((await next('status')).botId, 'review')
  delta('二')
  // 下一帧必须是切回的快照，切走期间不能夹带原分身的增量。
  await focus('ci-bot')
  const snapshot = await next('status')
  assert.equal(snapshot.botId, 'ci-bot')
  assert.equal(snapshot.status, 'running')
  assert.equal(snapshot.runId, runId)
  assert.equal(snapshot.partial, '一二')
  delta('三')
  assert.deepEqual(await next('delta'), { type: 'delta', botId: 'ci-bot', runId, delta: '三' })
  finished.resolve()
  assert.equal((await next('message')).message.content, '一二三')
  assert.equal((await next('done')).status, 'completed')
  assert.equal((await api('/health')).activeStreams, 1)
})

test('同 clientId 新流先校验再替换，即使读端未取消也会收到终结事件和 EOF', { timeout: 5000 }, async t => {
  const { request, api } = await fixture(t)
  const path = '/stream?clientId=page&botId='
  const first = await openStream(request, path + 'ci-bot')
  await first('status')
  assert.equal((await request('/api' + path + 'missing')).status, 404)
  const missing = await request('/api/stream/focus', 'PUT', { clientId: 'page', botId: 'missing' })
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).code, undefined)
  await api('/bots/ci-bot/messages', 'POST', { content: '仍在查看', stream: true })
  assert.equal((await first('status')).botId, 'ci-bot')
  await first('message')
  await first('done')
  const second = await openStream(request, path + 'ci-bot')
  assert.equal((await first('replaced')).reason, 'replaced')
  await first('EOF')
  await second('status')
  assert.equal((await api('/health')).activeStreams, 1)
  await api('/stream/focus', 'PUT', { clientId: 'page', botId: 'ci-bot' })
  await second('status')
})

test('十条流均不主动关闭，按建立顺序驱逐七条，普通 API 并发不阻塞', { timeout: 8000 }, async t => {
  const { request, api, origin, auth } = await fixture(t)
  const streams = []
  for (let i = 0; i < 10; i++) {
    const next = await openStream(request, '/stream?clientId=page-' + i + '&botId=ci-bot')
    streams.push(next)
    await next('status')
    assert.equal((await api('/health')).activeStreams, Math.min(i + 1, 3))
  }
  await Promise.all(streams.slice(0, 7).map(async next => {
    assert.equal((await next('replaced')).reason, 'evicted')
    await next('EOF')
  }))
  const signal = AbortSignal.timeout(2000)
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const path = i % 2 ? '/api/bootstrap' : '/api/health'
    const res = await fetch(origin + path, { headers: auth, signal })
    assert.equal(res.status, 200)
    const data = await res.json()
    if (i % 2 === 0) assert.equal(data.activeStreams, 3)
  }))
})

async function verifyBackgroundReply(t, api) {
  await api('/bots/ci-bot/messages', 'POST', { content: '后台', stream: true })
  await t.waitFor(async () => {
    const { messages } = await api('/bots/ci-bot/messages')
    assert.equal(messages.at(-1)?.role, 'assistant')
  })
  assert.equal((await api('/bots/ci-bot')).bot.unreadCount, 1)
}

test('删除当前分身保留工作台流，主动关闭幂等、释放查看态并恢复未读', { timeout: 5000 }, async t => {
  const { request, api } = await fixture(t)
  await api('/bots', 'POST', { id: 'temp', name: '临时' })
  const next = await openStream(request, '/stream?clientId=page&botId=temp')
  await next('status')
  await api('/bots/temp', 'DELETE')
  assert.equal((await api('/health')).activeStreams, 1)
  await api('/stream/focus', 'PUT', { clientId: 'page', botId: 'ci-bot' })
  assert.equal((await next('status')).botId, 'ci-bot')
  const close = () => api('/stream/close', 'POST', { clientId: 'page' })
  assert.deepEqual(await close(), { ok: true, closed: true })
  assert.equal((await api('/health')).activeStreams, 0)
  await verifyBackgroundReply(t, api)
  await next('EOF')
  assert.deepEqual(await close(), { ok: true, closed: false })
})

test('工作台流沿用鉴权与 CSRF，校验标识和焦点，空焦点只发通讯录摘要', { timeout: 5000 }, async t => {
  const { request, api, auth } = await fixture(t)
  const creds = await session(request)
  const clientId = 'a'.repeat(128)
  const path = '/stream?clientId=' + clientId
  for (const [route, method] of [[path, 'GET'], ['/stream/focus', 'PUT'], ['/stream/close', 'POST']]) {
    const send = headers => request('/api' + route, method, method === 'GET' ? undefined : { clientId }, headers)
    assert.equal((await send({})).status, 401)
    assert.equal((await send({ ...auth, Origin: 'https://example.org' })).status, 403)
    if (method !== 'GET') assert.equal((await send({ Cookie: creds.Cookie })).status, 401)
  }
  assert.equal((await request('/api/stream')).status, 400)
  for (const id of ['', 'bad id', 'a/b', 'x'.repeat(129)]) {
    for (const route of ['/api/stream', '/api/bots/ci-bot/stream']) {
      assert.equal((await request(route + '?clientId=' + encodeURIComponent(id))).status, 400)
    }
  }
  for (const id of [undefined, null, 2, [], {}, '', 'bad id', 'x'.repeat(129)]) {
    assert.equal((await request('/api/stream/focus', 'PUT', { clientId: id })).status, 400)
    assert.equal((await request('/api/stream/close', 'POST', { clientId: id })).status, 400)
  }
  const missing = await request('/api/stream/focus', 'PUT', { clientId })
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).code, 'STREAM_NOT_FOUND')
  const next = await openStream(request, path)
  for (const botId of [1, false, [], {}]) {
    assert.equal((await request('/api/stream/focus', 'PUT', { clientId, botId })).status, 400)
  }
  for (const botId of [null, '', undefined]) {
    await api('/stream/focus', 'PUT', { clientId, botId: 'ci-bot' }, creds)
    await next('status')
    assert.deepEqual(await api('/stream/focus', 'PUT', { clientId, botId }, creds), { ok: true, botId: null })
    await api('/bots/ci-bot/mark-read', 'POST')
    assert.equal((await next('bot-state')).botId, 'ci-bot')
  }
})

test('兼容分身流保留快照、事件和心跳，与工作台流共享上限和替换规则', { timeout: 5000 }, async t => {
  const { request, api } = await fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const legacy = '/bots/ci-bot/stream'
  const first = await openStream(request, legacy)
  assert.equal((await first('status')).botId, 'ci-bot')
  await api('/bots/ci-bot/mark-read', 'POST')
  await first('bot-state')
  t.mock.timers.tick(15000)
  await first('心跳')
  const indexed = await openStream(request, legacy + '?clientId=old')
  await indexed('status')
  const legacyFocus = await request('/api/stream/focus', 'PUT', { clientId: 'old', botId: 'ci-bot' })
  assert.equal(legacyFocus.status, 404)
  assert.equal((await legacyFocus.json()).code, 'STREAM_NOT_FOUND')
  for (const id of ['one', 'two', 'old']) {
    const next = await openStream(request, '/stream?botId=ci-bot&clientId=' + id)
    await next('status')
    assert.equal((await api('/health')).activeStreams, 3)
  }
  assert.equal((await first('replaced')).reason, 'evicted')
  await first('EOF')
  assert.equal((await indexed('replaced')).reason, 'replaced')
  await indexed('EOF')
})

test('客户端直接中止读取后释放连接与查看态', { timeout: 5000 }, async t => {
  const { origin, auth, api } = await fixture(t)
  const controller = new AbortController()
  const res = await fetch(origin + '/api/stream?clientId=page&botId=ci-bot', {
    headers: auth, signal: controller.signal
  })
  const reader = res.body.getReader()
  assert.equal((await reader.read()).done, false)
  assert.equal((await api('/health')).activeStreams, 1)
  controller.abort()
  await t.waitFor(async () => assert.equal((await api('/health')).activeStreams, 0))
  await verifyBackgroundReply(t, api)
})

test('真实 HTTP 焦点快照写入失败返回连接不存在，释放查看态', { timeout: 5000 }, async t => {
  const { server, request, api } = await fixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  let response
  server.once('request', (_, res) => { response = res })
  const next = await openStream(request, '/stream?clientId=page&botId=ci-bot')
  await next('status')
  t.mock.method(response, 'write', () => { throw new Error('模拟写入失败') })
  const result = await request('/api/stream/focus', 'PUT', { clientId: 'page', botId: 'ci-bot' })
  assert.equal(result.status, 404)
  assert.equal((await result.json()).code, 'STREAM_NOT_FOUND')
  assert.equal((await api('/health')).activeStreams, 0)
  assert.equal(warn.mock.callCount(), 1)
  await verifyBackgroundReply(t, api)
})

// 精确模拟 HTTP 响应销毁与 close 事件之间的空档，以及写入和收尾时的同步异常。
function streamAdapter(t) {
  const hub = createEventHub({
    store: { getBot: id => ({ id }), listBots: () => [], messages: () => [], queue: { list: () => [] } },
    engine: { currentTurn() {} }, tidyStatus: () => ({})
  })
  const sse = createSseAdapter(hub)
  t.after(() => sse.close())
  function open(id, props = {}, botId = id) {
    const res = Object.assign(new EventEmitter(), {
      writeHead() {}, flushHeaders() {}, write() { return true },
      end() { this.writableEnded = true }, destroy() { this.destroyed = true }
    }, props)
    sse.subscribeWorkbench(id, botId, res)
    return res
  }
  return { sse, hub, open }
}

test('失效流、快照背压及写入期间断开的连接均返回 STREAM_NOT_FOUND', t => {
  const { sse, hub, open } = streamAdapter(t)
  const warn = t.mock.method(console, 'warn', () => {})
  for (const props of [
    { destroyed: true }, { writableEnded: true }, { writableLength: 1024 * 1024 + 1 },
    { write() { this.emit('close') } }
  ]) {
    const res = open('page')
    Object.assign(res, props)
    assert.throws(() => sse.focus('page', 'review'), { status: 404, code: 'STREAM_NOT_FOUND' })
    assert.equal(sse.activeCount(), 0)
    assert.equal(hub.hasViewers('page'), false)
    assert.equal(hub.hasViewers('review'), false)
    if (props.writableLength) assert.equal(res.destroyed, true)
  }
  assert.equal(warn.mock.callCount(), 1)
})

test('已失效的建流请求不替换同名流也不驱逐健康流，空焦点刷头断开立即清理', t => {
  const { open, sse, hub } = streamAdapter(t)
  const live = ['one', 'two', 'three'].map(id => open(id))
  open('one', { destroyed: true }, 'other')
  open('four', { writableEnded: true })
  assert.ok(live.every(res => !res.writableEnded))
  assert.equal(hub.hasViewers('other'), false)
  assert.equal(sse.activeCount(), 3)
  sse.close()
  open('empty', { flushHeaders() { this.destroyed = true } }, null)
  assert.equal(sse.activeCount(), 0)
  assert.throws(() => open('bad', { writeHead() { throw new Error('写头失败') } }), /写头失败/)
  assert.equal(hub.hasViewers('bad'), false)
  assert.equal(sse.activeCount(), 0)
})

test('替换旧连接异常时撤销未挂载的订阅，关服时单条异常不影响其余连接', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { open, sse, hub } = streamAdapter(t)
  const broken = {
    end() { throw new Error('结束失败') },
    destroy() { throw new Error('销毁失败') }
  }
  open('first', broken)
  assert.throws(() => open('first', {}, 'replacement'), /销毁失败/)
  assert.equal(hub.hasViewers('replacement'), false)
  assert.equal(sse.activeCount(), 0)
  open('first', broken)
  const second = open('second', { end: broken.end })
  const third = open('third')
  sse.close()
  assert.equal(second.destroyed, true)
  assert.equal(third.writableEnded, true)
  assert.equal(sse.activeCount(), 0)
  assert.ok(warn.mock.callCount() >= 3)
})

test('SSE 响应异常均移除查看者，仅非预期错误告警', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { open, sse, hub } = streamAdapter(t)
  for (const code of ['EPIPE', 'ECONNRESET', 'EIO']) {
    open('page').emit('error', Object.assign(new Error('写入失败'), { code }))
    assert.equal(sse.activeCount(), 0)
    assert.equal(hub.hasViewers('page'), false)
  }
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments.join(' '), /EIO/)
})

// 在沙盒里运行页面的请求、选中分身和读流逻辑，只替换浏览器接口与绘制函数。
async function streamPage(t, hosted = true, streamStatus) {
  const { runInNewContext } = await import('node:vm')
  const { request } = await fixture(t)
  const script = await (await request('/app.js')).text()
  assert.doesNotMatch(script, /innerHTML/)
  const handlers = {}
  const addEventListener = (name, fn) => { handlers[name] = fn }
  const document = { hidden: false, addEventListener }
  const bots = [{ id: 'ci-bot' }, { id: 'review' }]
  const calls = []
  const streams = []
  const rendered = []
  const drafts = []
  const markdown = []
  const progress = []
  const warnings = []
  const errors = []
  const timers = new Set()
  const token = hosted ? randomUUID() : ''
  const csrf = randomUUID()
  const page = {
    console: {
      warn: (...args) => warnings.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' '))
    },
    window: {
      addEventListener,
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token },
      async fetch(path, options) {
        calls.push({ path, ...options, data: options.body && JSON.parse(options.body) })
        if (path.startsWith('/api/stream?') || path.endsWith('/stream')) {
          if (streamStatus) return Response.json({ error: '无法建流' }, { status: streamStatus })
          options.signal.addEventListener('abort', () => calls.push('abort'))
          return new Response(new ReadableStream({
            start(controller) {
              streams.push({ path, end: () => controller.close(), send(type, data) {
                const bytes = new TextEncoder().encode('event: ' + type + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n')
                controller.enqueue(bytes.slice(0, -3))
                controller.enqueue(bytes.slice(-3))
              } })
            },
            cancel() { calls.push('cancel'); return page.cancel?.() }
          }))
        }
        if (path === '/api/stream/focus') return page.focus()
        if (path === '/api/stream/close') return page.close()
        return Response.json({ messages: [], memories: [] })
      }
    },
    focus: () => Response.json({ ok: true }),
    close: () => Response.json({ ok: true, closed: true }),
    EventSource: class extends EventTarget {
      constructor(path) { super(); this.path = path; streams.push(this) }
      send(type, data) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })) }
      close() { calls.push('EventSource.close') }
    },
    crypto: hosted ? globalThis.crypto : { getRandomValues: values => crypto.getRandomValues(values) },
    location: { search: '', protocol: 'plugin:' }, document, URLSearchParams, AbortController, TextDecoder, TextDecoderStream,
    setTimeout(fn) {
      const fire = () => { timers.delete(fire); fn() }
      timers.add(fire)
      return fire
    },
    clearTimeout(fn) { timers.delete(fn) },
    setInterval() {}, clearInterval() {},
    requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate,
    bots, $: () => ({ content: csrf, reset() {}, append() {} }),
    files: { setBot() {}, refreshMemory() {} },
    el(tag) {
      const node = { removed: false, remove() { this.removed = true } }
      if (tag === 'article') drafts.push(node)
      return node
    },
    renderMarkdown: (_, text) => markdown.push(text),
    createAvatar() {}, controls() {}, closePopovers() {}, restoreDrawer() {},
    resetMentions() {}, renderContacts() {}, renderTidyConfig() {}, renderDrawerHeader() {}, renderPlans() {},
    renderMemories() {}, renderSkills() {}, renderSkillsQuickBadge() {},
    progress(text, failed = false) { progress.push({ text, failed }); rendered.push(text) },
    renderMessages: list => rendered.push(Array.from(list, m => m.content)),
    renderQueue: list => rendered.push(list), renderTidyStatus: data => rendered.push(data),
    appendMessage: message => rendered.push(message.content), showRun: run => rendered.push(run)
  }
  runInNewContext([
    script.slice(script.indexOf('const csrf ='), script.indexOf('// 初始化静态图标')),
    script.slice(script.indexOf('// 事件流和运行轨迹'), script.indexOf('// 引用目标与发送消息')),
    script.slice(script.indexOf('// 隐藏的工作台')),
    'state = { bots }'
  ].join('\n'), page)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  async function select(item) {
    await page.selectBot(item)
    await flush()
  }
  async function send(type, data) {
    streams.at(-1).send(type, data)
    await flush()
  }
  await select(bots[0])
  return {
    page, calls, timers, streams, bots, rendered, handlers, document, token, csrf, select, send, flush,
    drafts, markdown, progress, warnings, errors
  }
}

test('前端切换只发焦点请求，旧帧不串画布，当前快照标已读，替换后不重连', async t => {
  const { calls, timers, streams, bots, rendered, document, select, send, progress, warnings } = await streamPage(t)
  const url = new URL(streams[0].path, 'http://localhost')
  assert.equal(url.pathname, '/api/stream')
  const clientId = url.searchParams.get('clientId')
  assert.match(clientId, /^[A-Za-z0-9._:-]{1,128}$/)
  assert.equal(url.searchParams.get('botId'), 'ci-bot')
  await send('status', { botId: 'ci-bot', status: 'running', runId: 'old' })
  await select(bots[1])
  assert.equal(streams.length, 1)
  const focus = calls.find(call => call.path === '/api/stream/focus')
  assert.equal(focus.method, 'PUT')
  assert.deepEqual(focus.data, { clientId, botId: 'review' })
  rendered.length = 0
  const old = { botId: 'ci-bot', message: { content: '旧消息' }, queue: [], messages: [], tidyUpStatus: {} }
  for (const type of ['status', 'activity', 'delta', 'message', 'receipt', 'queue', 'tidy-up', 'error', 'done']) {
    await send(type, old)
  }
  await send('routine', { botId: 'ci-bot', run: {}, unreadCount: 2 })
  assert.equal(bots[0].unreadCount, 2)
  assert.deepEqual(rendered, [])
  await send('bot-state', { botId: 'review', unreadCount: 1 })
  await send('status', { botId: 'review', status: 'idle', messages: [{ content: '新消息' }], queue: [], tidyUpStatus: {} })
  assert.deepEqual(rendered[0], ['新消息'])
  assert.deepEqual(calls.filter(call => call.path?.endsWith('/mark-read')).map(call => call.path), ['/api/bots/review/mark-read'])
  document.hidden = true
  await send('status', { botId: 'review', status: 'idle', messages: [], queue: [], tidyUpStatus: {} })
  assert.equal(calls.filter(call => call.path?.endsWith('/mark-read')).length, 1)
  document.hidden = false
  await send('replaced', { reason: 'evicted' })
  assert.deepEqual(calls.slice(-2), ['cancel', 'abort'])
  assert.equal(progress.at(-1).failed, true)
  assert.match(progress.at(-1).text, /工作台过多.*切换分身或刷新/)
  assert.equal(warnings.length, 1)
  assert.equal(timers.size, 0)
})

test('前端隐藏和卸载先取消读取再中止请求，主动收口，恢复时只建一条流', async t => {
  const { calls, streams, handlers, document, token, csrf, flush, select } = await streamPage(t)
  const clientId = new URL(streams[0].path, 'http://localhost').searchParams.get('clientId')
  function checkClose() {
    assert.deepEqual(calls.slice(-3, -1), ['cancel', 'abort'])
    const close = calls.at(-1)
    assert.equal(close.path, '/api/stream/close')
    assert.equal(close.method, 'POST')
    assert.equal(close.keepalive, true)
    assert.equal(close.credentials, 'same-origin')
    assert.equal(close.headers['X-Sidecar-Token'], token)
    assert.equal(close.headers['X-Agy-Bot-Csrf'], csrf)
    assert.deepEqual(close.data, { clientId })
  }
  document.hidden = true
  handlers.visibilitychange()
  checkClose()
  handlers.pageshow({ persisted: true })
  assert.equal(streams.length, 1)
  document.hidden = false
  handlers.visibilitychange()
  handlers.pageshow({ persisted: true })
  await flush()
  assert.equal(streams.length, 2)
  handlers.pagehide()
  checkClose()
  handlers.pageshow({ persisted: true })
  await flush()
  assert.equal(streams.length, 3)
  await select(undefined)
  checkClose()
  handlers.visibilitychange()
  assert.equal(streams.length, 3)
})

test('前端串行提交焦点请求，过期的连接失效响应不会触发重建', async t => {
  const { page, streams, bots, calls, select, flush } = await streamPage(t)
  const targets = () => calls.filter(call => call.path === '/api/stream/focus').map(call => call.data.botId)
  const pending = Promise.withResolvers()
  page.focus = () => pending.promise
  const previous = select(bots[1])
  await flush()
  const latest = select(bots[0])
  await flush()
  assert.deepEqual(targets(), ['review'])
  page.focus = () => Response.json({}, { status: 200 })
  pending.resolve(Response.json({ code: 'STREAM_NOT_FOUND' }, { status: 404 }))
  await Promise.all([previous, latest])
  assert.deepEqual(targets(), ['review', 'ci-bot'])
  assert.equal(streams.length, 1)
})

test('前端恢复时等旧关闭请求结束，宿主漏回包也不会无限等待', async t => {
  const { page, streams, calls, document, handlers, timers, flush, warnings } = await streamPage(t)
  const closing = Promise.withResolvers()
  page.close = () => closing.promise
  document.hidden = true
  handlers.visibilitychange()
  document.hidden = false
  handlers.visibilitychange()
  await flush()
  assert.equal(streams.length, 1)
  assert.equal(timers.size, 1)
  for (const timeout of [...timers]) timeout()
  await flush()
  assert.equal(calls.find(call => call.path === '/api/stream/close').signal?.aborted, true)
  assert.match(warnings.at(-1), /超时/)
  assert.equal(streams.length, 2)
  closing.resolve(Response.json({ ok: true, closed: true }))
  await flush()
  assert.equal(streams.length, 2)
})

test('独立浏览器的 EventSource 复用工作台流，收到 replaced 主动关闭且不重连', async t => {
  const { calls, timers, streams, bots, select, send, progress, warnings } = await streamPage(t, false)
  assert.match(streams[0].path, /^\/api\/stream\?clientId=[A-Za-z0-9._:-]{1,128}&botId=ci-bot$/)
  await select(bots[1])
  assert.equal(streams.length, 1)
  assert.ok(calls.some(call => call.path === '/api/stream/focus'))
  await send('replaced', { reason: 'replaced' })
  assert.equal(calls.at(-1), 'EventSource.close')
  assert.equal(progress.at(-1).failed, true)
  assert.match(progress.at(-1).text, /接管.*切换分身或刷新/)
  assert.equal(warnings.length, 1)
  assert.equal(timers.size, 0)
})

test('前端切走移除旧草稿，切回按运行中快照恢复一份草稿并续接后续增量', async t => {
  const { bots, send, select, drafts, markdown, rendered, errors, flush } = await streamPage(t)
  const run = { botId: 'ci-bot', runId: 'turn-a' }
  await send('status', { ...run, status: 'running' })
  await send('delta', { ...run, delta: '一' })
  await flush()
  assert.deepEqual(markdown, ['一'])
  assert.equal(drafts.length, 1)
  await select(bots[1])
  assert.equal(drafts[0].removed, true)
  await send('status', { botId: 'review', status: 'idle' })
  await send('delta', { ...run, delta: '二' })
  await flush()
  assert.deepEqual(markdown, ['一'])
  await select(bots[0])
  await send('status', { ...run, status: 'running', partial: '一二', messages: [], queue: [], tidyUpStatus: {} })
  assert.equal(drafts.length, 2)
  assert.equal(drafts[1].removed, false)
  await send('delta', { ...run, delta: '三' })
  await flush()
  assert.deepEqual(markdown, ['一', '一二', '一二三'])
  await send('message', { ...run, message: { content: '一二三' } })
  await send('done', { ...run, status: 'completed' })
  assert.equal(drafts.length, 2)
  assert.ok(drafts.every(draft => draft.removed))
  assert.equal(rendered.filter(text => text === '一二三').length, 1)
  assert.equal(bots[0].status, 'idle')
  assert.deepEqual(errors, [])
})

test('前端普通断流后切换分身，重连沿用页面标识并指向最新分身', async t => {
  const { streams, bots, select, flush, timers, warnings } = await streamPage(t)
  streams[0].end()
  await flush()
  assert.equal(timers.size, 1)
  await select(bots[1])
  for (const retry of [...timers]) retry()
  await flush()
  assert.equal(streams.length, 2)
  assert.equal(streams[1].path, streams[0].path.replace('botId=ci-bot', 'botId=review'))
  assert.equal(warnings.length, 1)
})

test('前端建流遇到参数、鉴权或资源错误时停止重连并提示', async t => {
  for (const status of [400, 401, 403, 404]) {
    const { timers, progress } = await streamPage(t, true, status)
    assert.equal(timers.size, 0, '建流错误 ' + status)
    assert.equal(progress.at(-1).failed, true)
    assert.doesNotMatch(progress.at(-1).text, /正在重连/)
  }
})

test('前端焦点请求仅在连接丢失、服务端异常或网络异常时重建，分身缺失保留流', async t => {
  const { page, streams, bots, select, progress, calls } = await streamPage(t)
  page.focus = () => Response.json({ error: '分身不存在' }, { status: 404 })
  await select(bots[1])
  assert.deepEqual(progress.at(-1), { text: '分身不存在', failed: true })
  assert.equal(streams.length, 1)
  assert.ok(!calls.includes('cancel'))
  const responses = [
    () => Response.json({ code: 'STREAM_NOT_FOUND' }, { status: 404 }),
    () => Response.json({ error: '服务异常' }, { status: 500 }),
    () => { throw new TypeError('网络中断') }
  ]
  for (const [i, response] of responses.entries()) {
    page.focus = response
    const bot = bots[i % 2]
    await select(bot)
    assert.equal(streams.length, i + 2)
    assert.equal(streams.at(-1).path, streams[0].path.replace('botId=ci-bot', 'botId=' + bot.id))
  }
  assert.ok(!calls.some(call => call.path === '/api/stream/close'))
})

test('前端焦点请求参数或鉴权错误时主动关闭，不进入自动重试', async t => {
  for (const status of [400, 401, 403]) {
    const { page, streams, bots, select, calls, timers, progress } = await streamPage(t)
    page.focus = () => Response.json({ error: '无法切换' }, { status })
    await select(bots[1])
    assert.deepEqual(calls.slice(-3, -1), ['cancel', 'abort'])
    assert.equal(calls.at(-1).path, '/api/stream/close')
    assert.deepEqual(progress.at(-1), { text: '无法切换', failed: true })
    assert.equal(timers.size, 0)
    assert.equal(streams.length, 1)
  }
})

test('前端隐藏与关闭请求在途时切换，只为恢复时最新的分身建流', async t => {
  const { page, streams, bots, calls, select, document, handlers, flush } = await streamPage(t)
  const closing = Promise.withResolvers()
  page.close = () => closing.promise
  document.hidden = true
  handlers.visibilitychange()
  await select(bots[1])
  assert.equal(streams.length, 1)
  document.hidden = false
  handlers.visibilitychange()
  await select(bots[0])
  assert.equal(streams.length, 1)
  assert.equal(calls.filter(call => call.path === '/api/stream/focus').length, 0)
  closing.resolve(Response.json({ ok: true }))
  await flush()
  assert.equal(streams.length, 2)
  assert.equal(streams[1].path, streams[0].path)
})

test('宿主流单帧绘制失败只记错误，之后的帧继续送达', async t => {
  const { page, send, rendered, calls, timers, errors } = await streamPage(t)
  page.renderQueue = () => { throw new Error('模拟队列绘制失败') }
  await send('queue', { botId: 'ci-bot', queue: [] })
  assert.equal(errors.length, 1)
  await send('receipt', { botId: 'ci-bot', message: { content: '后续回执' } })
  assert.equal(rendered.at(-1), '后续回执')
  assert.equal(timers.size, 0)
  assert.ok(!calls.includes('cancel'))
})

test('关闭时忽略预期取消与卸载错误，记录非预期取消及服务端失败', async t => {
  const { page, document, handlers, warnings, flush } = await streamPage(t)
  async function hide() {
    document.hidden = true
    handlers.visibilitychange()
    await flush()
    document.hidden = false
    handlers.visibilitychange()
    await flush()
  }
  page.cancel = page.close = () => { throw new DOMException('中止', 'AbortError') }
  await hide()
  assert.deepEqual(warnings, [])
  page.cancel = () => { throw new TypeError('Reader is closed') }
  page.close = () => Response.json({}, { status: 503 })
  await hide()
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /503/)
  page.cancel = () => { throw new Error('取消读取失败') }
  page.close = () => { throw new TypeError('网络中断') }
  await hide()
  assert.equal(warnings.length, 3)
  page.cancel = undefined
  page.close = () => Response.json({}, { status: 503 })
  handlers.pagehide()
  await flush()
  assert.equal(warnings.length, 3)
})
