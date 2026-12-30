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
    server = createPanelServer({ PLUGIN_DATA: dataDir, PLUGIN_ROOT: join(dataDir, 'plugin'), ANTIGRAVITY_SIDECAR_UI_TOKEN: token })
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
  for (const path of ['/', '/sidebar', '/mascots.js', '/app.js', '/app.css', '/assets/logo.svg']) {
    const page = await request(path, 'GET', undefined, {})
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('cache-control'), 'no-store, max-age=0')
    const body = await page.text()
    if (path === '/' || path === '/sidebar') {
      for (const file of ['/mascots.js', '/app.js', '/app.css', '/assets/logo.svg']) assert.ok(body.includes(file + '?v=0.1.0'))
      assert.ok(!body.includes(auth['X-Sidecar-Token']))
    }
    if (path === '/mascots.js') {
      assert.ok(body.startsWith('window.AGY_BOT_MASCOTS = '))
      const payload = JSON.parse(body.slice('window.AGY_BOT_MASCOTS = '.length).replace(/;\s*$/, ''))
      assert.equal(payload.mascots.length, 100)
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
      const node = makeNode(tag, attrs?.text ?? '')
      node.append(...children)
      return node
    },
    svgIcon: name => makeNode('svg', name),
    navigator: {},
    setTimeout,
    notify: () => {}
  }
  runInNewContext(source.slice(start, end) + '\nthis.renderMarkdown = renderMarkdown;', sandbox)

  const samples = [
    '距离上一份早报一个小时，**又有 3 条新合并的技术更新**，参考 [**官方公告**](https://example.com/a) 和 ~~旧方案~~ 与 *斜体*。',
    '| 栏目 | 说明 |\n| --- | --- |\n| **重点** | 查看 [文档](https://example.com/b) 和 `code` |\n\n> **引用** 中的 *嵌套* 内容\n\n- **列表项一**\n- ~~删除项~~\n\n```js\nconst ok = true\n```'
  ]
  for (const md of samples) {
    nodeCount = 0
    const root = makeNode('div')
    sandbox.renderMarkdown(root, md)
    assert.ok(root.children.length > 0)
  }
})
