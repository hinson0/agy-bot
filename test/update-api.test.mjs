import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPanelServer } from '../src/server/index.mjs'

function fakeRelease(tag = 'v0.2.0', body = '## 更新日志\n- 新增自动检测更新') {
  return {
    ok: true,
    status: 200,
    headers: { get: key => (key.toLowerCase() === 'etag' ? '"etag-api-1"' : null) },
    async json() {
      return {
        tag_name: tag,
        name: 'Agy Bot ' + tag,
        body,
        html_url: `https://github.com/hinson0/agy-bot/releases/tag/${tag}`,
        published_at: '2026-12-30T12:00:00Z',
        draft: false,
        prerelease: false
      }
    }
  }
}

async function startServer({ fetchImpl, localSource = false, spawnUpdater, drivers } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-update-api-'))
  const syncDir = join(dir, 'sync')
  const server = createPanelServer(
    { ...process.env, PLUGIN_DATA: dir, ANTIGRAVITY_SIDECAR_UI_TOKEN: '' },
    {
      syncRoot: syncDir,
      ports: {
        drivers,
        updater: {
          fetch: fetchImpl ?? (async () => fakeRelease('v0.2.0')),
          isLocalSource: () => localSource,
          resolveAgyBin: () => '/fake/bin/agy',
          spawnUpdater: spawnUpdater ?? (() => ({ pid: process.pid }))
        }
      },
      updaterOptions: {
        pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'https://github.com/hinson0/agy-bot' },
        startupDelayMs: 60_000,
        intervalMs: 60_000
      }
    }
  )
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  const home = await fetch(base + '/')
  const cookie = home.headers.get('set-cookie').split(';')[0]
  const boot = await fetch(base + '/api/bootstrap', { headers: { Cookie: cookie } }).then(r => r.json())
  const headers = { Cookie: cookie, 'X-Agy-Bot-Csrf': boot.csrfToken, 'Content-Type': 'application/json' }

  return {
    base,
    cookie,
    csrf: boot.csrfToken,
    headers,
    boot,
    async close() {
      await new Promise(resolve => server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('bootstrap 与 /api/update 暴露快照，手动检查通过 SSE 广播 plugin-update 且绝不增加未读数', async () => {
  const ctx = await startServer()
  try {
    assert.equal(ctx.boot.update.currentVersion, '0.1.0')
    assert.equal(ctx.boot.update.autoCheck, true)
    assert.equal(ctx.boot.update.hasUpdate, false)

    const botId = ctx.boot.bots[0].id
    const beforeMessages = await fetch(`${ctx.base}/api/bots/${botId}/messages`, { headers: { Cookie: ctx.cookie } }).then(r => r.json())

    // 订阅 SSE 流等待 plugin-update 全局广播
    const ac = new AbortController()
    const streamRes = await fetch(`${ctx.base}/api/bots/${botId}/stream`, {
      headers: { Cookie: ctx.cookie },
      signal: ac.signal
    })
    assert.equal(streamRes.status, 200)
    const reader = streamRes.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const events = []

    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          for (const frame of buf.split('\n\n')) {
            if (!frame.includes('data:')) continue
            const typeLine = frame.split('\n').find(l => l.startsWith('event:'))
            const dataLine = frame.split('\n').find(l => l.startsWith('data:'))
            if (typeLine && dataLine) {
              events.push({ type: typeLine.slice(6).trim(), data: JSON.parse(dataLine.slice(5).trim()) })
            }
          }
          const idx = buf.lastIndexOf('\n\n')
          if (idx >= 0) buf = buf.slice(idx + 2)
        }
      } catch { /* aborted */ }
    })()

    // 触发手动检查
    const checkRes = await fetch(`${ctx.base}/api/update/check`, { method: 'POST', headers: ctx.headers, body: '{}' })
    assert.equal(checkRes.status, 200)
    const checked = await checkRes.json()
    assert.equal(checked.hasUpdate, true)
    assert.equal(checked.showHighlight, true)
    assert.equal(checked.latestRelease.version, '0.2.0')

    // 等待 SSE 收到 plugin-update
    for (let i = 0; i < 40 && !events.some(e => e.type === 'plugin-update'); i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    const updateEvt = events.find(e => e.type === 'plugin-update')
    assert.ok(updateEvt, 'SSE 应广播 plugin-update 事件')
    assert.equal(updateEvt.data.update.latestRelease.version, '0.2.0')

    // 验证未读数与消息记录均未被污染
    const afterBots = await fetch(`${ctx.base}/api/bots`, { headers: { Cookie: ctx.cookie } }).then(r => r.json())
    assert.equal(afterBots.bots.every(b => b.unreadCount === 0), true)
    const afterMessages = await fetch(`${ctx.base}/api/bots/${botId}/messages`, { headers: { Cookie: ctx.cookie } }).then(r => r.json())
    assert.equal(afterMessages.messages.length, beforeMessages.messages.length)

    // 修改偏好：跳过版本 + 关闭自动检查
    const prefRes = await fetch(`${ctx.base}/api/update/preferences`, {
      method: 'PATCH',
      headers: ctx.headers,
      body: JSON.stringify({ autoCheck: false, skippedVersion: '0.2.0' })
    })
    assert.equal(prefRes.status, 200)
    const pref = await prefRes.json()
    assert.equal(pref.autoCheck, false)
    assert.equal(pref.skippedVersion, '0.2.0')
    assert.equal(pref.showHighlight, false)

    // 非法偏好返回 400
    const badPref = await fetch(`${ctx.base}/api/update/preferences`, {
      method: 'PATCH',
      headers: ctx.headers,
      body: JSON.stringify({ skippedVersion: 'not-a-semver' })
    })
    assert.equal(badPref.status, 400)

    ac.abort()
    await pump
  } finally {
    await ctx.close()
  }
})

test('POST /api/update/apply：校验 CSRF、本地源码 409 警示与显式确认返回 202 启动更新', async () => {
  const launched = []
  const ctx = await startServer({
    localSource: true,
    spawnUpdater: payload => {
      launched.push(payload)
      return { pid: process.pid }
    }
  })
  try {
    // 缺少 CSRF 返回 401
    const unauth = await fetch(`${ctx.base}/api/update/apply`, {
      method: 'POST',
      headers: { Cookie: ctx.cookie, 'Content-Type': 'application/json' },
      body: '{}'
    })
    assert.equal(unauth.status, 401)

    // 先检查发现 v0.2.0
    await fetch(`${ctx.base}/api/update/check`, { method: 'POST', headers: ctx.headers, body: '{}' })

    // 本地源码未确认时返回 409 且包含结构化警告
    const blocked = await fetch(`${ctx.base}/api/update/apply`, {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({})
    })
    assert.equal(blocked.status, 409)
    const blockedBody = await blocked.json()
    assert.equal(blockedBody.code, 'CONFIRM_REQUIRED')
    assert.equal(blockedBody.requireLocalSourceConfirm, true)
    assert.equal(blockedBody.isLocalSource, true)
    assert.ok(Array.isArray(blockedBody.warnings) && blockedBody.warnings.length >= 1)
    assert.equal(launched.length, 0)

    // 显式确认后返回 202 并触发更新
    const ok = await fetch(`${ctx.base}/api/update/apply`, {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ confirmLocalSource: true })
    })
    assert.equal(ok.status, 202)
    const okBody = await ok.json()
    assert.equal(okBody.accepted, true)
    assert.equal(okBody.update.applying, true)
    assert.equal(launched.length, 1)
  } finally {
    await ctx.close()
  }
})

test('前端页面包含左栏/顶栏更新入口与更新弹窗，遵守零 innerHTML 与防缓存红线', async () => {
  const ctx = await startServer()
  try {
    for (const path of ['/', '/sidebar']) {
      const res = await fetch(ctx.base + path)
      assert.equal(res.status, 200)
      assert.match(res.headers.get('cache-control') || '', /no-store/)
      const html = await res.text()
      assert.match(html, /id="updateBtn"/)
      assert.match(html, /id="compactUpdateBtn"/)
      assert.match(html, /id="updateDialog"/)
      assert.match(html, /id="updateAutoCheck"/)
      assert.match(html, /id="updateCheckBtn"/)
      assert.match(html, /id="updateSkipBtn"/)
      assert.match(html, /id="updateApplyBtn"/)
      assert.match(html, /\/app\.js\?v=/)
      assert.match(html, /\/app\.css\?v=/)
    }
    const js = await fetch(ctx.base + '/app.js').then(r => r.text())
    assert.equal(js.includes('innerHTML'), false)
    assert.match(js, /plugin-update/)
    assert.match(js, /\/update\/check/)
    assert.match(js, /\/update\/preferences/)
    assert.match(js, /\/update\/apply/)
  } finally {
    await ctx.close()
  }
})

