import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { get } from 'node:http'
import { once } from 'node:events'
import { createPanelServer } from '../src/server/index.mjs'

async function fixture(t, token = randomUUID()) {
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
      runTurn: async () => ({ text: '测试回复' }), abortTurn() {}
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
    return { origin, request, api, auth, restart: start }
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
      for (const file of ['/mascots.js', '/bot-files.js', '/app.js', '/app.css', '/assets/logo.svg']) assert.ok(body.includes(file + '?v=0.1.0'))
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

test('新版头像绘制全部 100 种 SVG，分身运行和未读指示可同时出现，空闲时无圆点', async t => {
  const { runInNewContext } = await import('node:vm')
  const { request } = await fixture(t)
  const catalog = await (await request('/mascots.js')).text()
  const script = await (await request('/app.js')).text()
  const start = script.indexOf('const SVG_NS =')
  const end = script.indexOf('const csrf =')
  assert.ok(start > 0 && end > start)
  class Node {
    children = []
    attrs = {}
    style = {}
    constructor(tag, ns) { this.tag = tag; this.ns = ns }
    append(...children) { this.children.push(...children) }
    setAttribute(key, value) { this.attrs[key] = String(value) }
  }
  const document = {
    createElement: tag => new Node(tag),
    createElementNS: (ns, tag) => new Node(tag, ns),
    createTextNode: text => Object.assign(new Node('#text'), { textContent: text })
  }
  const page = { document, Node, window: {} }
  runInNewContext(catalog + '\n' + script.slice(start, end), page)
  const shapes = new Set()
  for (const item of page.window.AGY_BOT_MASCOTS.mascots) {
    const avatar = page.createAvatar({ name: '测试', mascot: item.id, color: '#fb7185' })
    const [svg] = avatar.children
    assert.equal(svg.ns, 'http://www.w3.org/2000/svg')
    assert.equal(svg.tag, 'svg')
    assert.match(avatar.style.cssText, /#fb7185/)
    shapes.add(JSON.stringify(svg.children.map(n => [n.tag, n.attrs])))
  }
  assert.equal(shapes.size, 100)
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
  assert.equal(data.version, '0.1.0')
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
