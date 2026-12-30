import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Store, getDataDir, redactSecrets } from '../store/index.mjs'
import { check, exists, read, save } from '../store/files.mjs'
import { api } from './api.mjs'
import { createStreams } from './streams.mjs'
import { getSyncRoot, syncHost } from '../host-sync/sync.mjs'
import { createScheduler } from '../scheduler/index.mjs'

const { version } = JSON.parse(readFileSync(new URL('../../plugin.json', import.meta.url)))
const panel = new URL('../../sidecars/panel/public/', import.meta.url)

function preload(env = process.env) {
  const require = createRequire(import.meta.url)
  const base = join(homedir(), '.gemini')
  const appData = env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  const paths = [appData && join(appData, 'lib'), join(base, 'antigravity', 'lib'), join(base, 'config')].filter(Boolean)
  try {
    return readFileSync(require.resolve('sidecar_sdk/preload.js', { paths: [import.meta.dirname, ...paths] }))
  } catch {
    return ''
  }
}

function randomToken() {
  return randomBytes(32).toString('hex')
}

function matches(actual, expected) {
  const digest = value => createHash('sha256').update(value).digest()
  return typeof actual === 'string' && timingSafeEqual(digest(actual), digest(expected))
}

function isLoopbackHostHeader(host) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host || '')
}

function isAllowedHostFrameOrigin(origin) {
  return origin === undefined || origin === 'null' ||
    (typeof origin === 'string' && /^(?:plugin|vscode-webview):\/\//i.test(origin))
}

function authorize(req, url, { hostToken, localToken, csrf, session, requireReadAuth }, cookieName) {
  const headers = req.headers
  const origin = headers.origin
  const providedToken = headers['x-sidecar-token'] ?? (req.method === 'GET' ? url.searchParams.get('token') : undefined)
  const validToken = matches(providedToken, hostToken)
  const validLocalToken = matches(headers['x-agy-bot-local-token'], localToken)
  const sameOrigin = (origin === undefined || origin === 'http://' + headers.host) &&
    headers['sec-fetch-site'] !== 'cross-site'
  const trustedHostFrame = requireReadAuth && validToken && isAllowedHostFrameOrigin(origin)
  check(sameOrigin || trustedHostFrame, '拒绝跨站访问', 403)
  if (req.method === 'GET' && !requireReadAuth) return
  const cookie = headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(cookieName + '='))
  const validSession = matches(cookie?.slice(cookieName.length + 1), session)
  const validCsrf = matches(headers['x-agy-bot-csrf'], csrf)
  check(validToken || validLocalToken || (validSession && (req.method === 'GET' || validCsrf)), '请重新打开工作台', 401)
}

export function createPanelServer(env = process.env, { syncRoot = getSyncRoot(env), schedulerOptions } = {}) {
  const dataDir = getDataDir(env)
  const runtimePath = join(dataDir, 'runtime.json')
  const store = new Store(dataDir)
  const host = {
    sync() {
      this.status = syncHost({ store, syncRoot })
      return this.status
    }
  }
  host.sync()
  const streams = createStreams(store, env)
  const scheduler = createScheduler({
    ...schedulerOptions, store, env, onEvent: streams.publish,
    onUpdate: run => streams.notifyRoutine(run.botId, run)
  })
  const auth = {
    hostToken: env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomToken(),
    localToken: randomToken(),
    requireReadAuth: Boolean(env.ANTIGRAVITY_SIDECAR_UI_TOKEN),
    csrf: randomToken(),
    session: randomToken()
  }
  const sdk = preload(env)
  const html = readFileSync(new URL('index.html', panel), 'utf8')
    .replaceAll('{{version}}', version).replace('{{csrf}}', auth.csrf)
    .replace('{{sdk}}', sdk ? `<script src="/preload.js?v=${version}"></script>` : '')
  const assets = new Map([
    ['/app.js', ['text/javascript', readFileSync(new URL('app.js', panel))]],
    ['/app.css', ['text/css', readFileSync(new URL('app.css', panel))]],
    ['/assets/logo.svg', ['image/svg+xml', readFileSync(new URL('../../assets/logo.svg', import.meta.url))]],
    ['/preload.js', ['text/javascript', sdk]]
  ])

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    function send(status, type, data) {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' })
      res.end(type === 'application/json' ? JSON.stringify(data) : data)
    }
    try {
      const port = req.socket.localPort
      check(['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress) &&
        isLoopbackHostHeader(req.headers.host),
      '仅允许回环访问', 403)
      const url = new URL(req.url, 'http://' + req.headers.host)
      const cookieName = 'agy_bot_' + port
      if (req.method === 'GET') {
        if (url.pathname === '/' || url.pathname === '/sidebar') {
          res.setHeader('Set-Cookie', `${cookieName}=${auth.session}; Path=/; HttpOnly; SameSite=Strict`)
          return send(200, 'text/html', html)
        }
        const asset = assets.get(url.pathname)
        if (asset) return send(200, ...asset)
      }
      if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') {
        authorize(req, url, auth, cookieName)
        return send(200, 'application/json', {})
      }
      check(url.pathname.startsWith('/api/'), '页面不存在', 404)
      authorize(req, url, auth, cookieName)
      const result = await api(req, url, { store, version, csrfToken: auth.csrf, env, streams, res, host, scheduler })
      if (!res.headersSent) send(200, 'application/json', result)
    } catch (error) {
      const status = error.status ?? (error instanceof SyntaxError || error instanceof URIError ? 400 : 500)
      if (status >= 500) console.error('[Agy Bot] 服务端异常', req.method, redactSecrets(String(error.code ?? error.name)))
      if (res.headersSent) return res.destroy()
      send(status, 'application/json', { error: error.status ? error.message : status === 400 ? '请求格式错误' : '本地存储异常' })
    }
  })
  server.once('listening', () => {
    scheduler.start()
    const addr = server.address()
    if (addr && typeof addr === 'object' && Number.isInteger(addr.port)) {
      try {
        save(runtimePath, JSON.stringify({ port: addr.port, token: auth.localToken, pid: process.pid }) + '\n')
      } catch { /* 运行态端点写入失败不阻塞主服务 */ }
    }
  })
  const close = server.close.bind(server)
  server.close = callback => {
    try {
      if (exists(runtimePath) && JSON.parse(read(runtimePath))?.token === auth.localToken) {
        rmSync(runtimePath, { force: true })
      }
    } catch { /* 忽略关闭清理异常 */ }
    const drained = Promise.allSettled([scheduler.stop(), streams.close()])
    return close(async error => {
      try {
        const results = await drained
        error ??= results.find(item => item.status === 'rejected')?.reason
      } finally {
        try {
          store.close()
        } catch (failure) {
          error ??= failure
        }
        callback?.(error)
      }
    })
  }
  return server
}
