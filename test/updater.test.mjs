import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store } from '../src/store/index.mjs'
import { compareSemver, createPluginUpdater, parseSemver } from '../src/workbench/updater.mjs'

const execFileAsync = promisify(execFile)
const runnerPath = new URL('../src/workbench/update-runner.mjs', import.meta.url).pathname

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function fakeRelease({ tag = 'v0.2.0', name = 'Agy Bot 0.2.0', body = '## 更新\n- 支持自动检测更新', url = 'https://github.com/hinson0/agy-bot/releases/tag/v0.2.0', publishedAt = '2026-12-30T10:00:00Z', draft = false, prerelease = false } = {}) {
  return {
    tag_name: tag,
    name,
    body,
    html_url: url,
    published_at: publishedAt,
    draft,
    prerelease
  }
}

function jsonResponse(status, body, headers = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: key => map.get(String(key).toLowerCase()) ?? null },
    async json() { return body },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body) }
  }
}

test('semver 解析与比较支持可选 v 前缀、预发布优先级与非法值拒绝', () => {
  assert.deepEqual(parseSemver('v1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [], raw: '1.2.3' })
  assert.deepEqual(parseSemver('0.1.0-beta.2+meta'), { major: 0, minor: 1, patch: 0, prerelease: ['beta', '2'], raw: '0.1.0-beta.2' })
  assert.equal(parseSemver('latest'), null)
  assert.equal(parseSemver('1.2'), null)

  assert.equal(compareSemver('v0.2.0', '0.1.0'), 1)
  assert.equal(compareSemver('0.1.0', 'v0.1.0'), 0)
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1)
  assert.equal(compareSemver('0.2.0-beta.1', '0.2.0'), -1)
  assert.equal(compareSemver('0.2.0-beta.10', '0.2.0-beta.2'), 1)
  assert.equal(compareSemver('0.2.0-alpha.1', '0.2.0-1'), 1)
})

test('Release 检查：200 发现新版、304 复用缓存、跳过版本与更高版本重新亮起', async () => {
  const dir = tempDir('agy-updater-1-')
  const store = new Store(dir)
  try {
    let calls = 0
    const seenHeaders = []
    let mode = 'v0.2.0'
    const updater = createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'https://github.com/hinson0/agy-bot' },
      isLocalSource: () => false,
      getBusySummary: () => ({ busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }),
      ports: {
        now: () => Date.parse('2026-12-30T12:00:00Z'),
        fetch: async (_url, opts) => {
          calls++
          seenHeaders.push(opts?.headers || {})
          if (mode === 'v0.2.0') return jsonResponse(200, fakeRelease({ tag: 'v0.2.0' }), { etag: '"etag-2"' })
          if (mode === '304') return jsonResponse(304, '')
          return jsonResponse(200, fakeRelease({ tag: 'v0.3.0', url: 'https://github.com/hinson0/agy-bot/releases/tag/v0.3.0' }), { etag: '"etag-3"' })
        }
      }
    })

    const snap1 = await updater.check({ manual: false })
    assert.equal(snap1.hasUpdate, true)
    assert.equal(snap1.showHighlight, true)
    assert.equal(snap1.latestRelease.version, '0.2.0')
    assert.equal(snap1.lastError, null)

    // 后台复查带 If-None-Match 收到 304 时保留已缓存 Release
    mode = '304'
    const snap304 = await updater.check({ manual: false })
    assert.equal(calls, 2)
    assert.equal(seenHeaders[1]['If-None-Match'], '"etag-2"')
    assert.equal(snap304.latestRelease.version, '0.2.0')
    assert.equal(snap304.hasUpdate, true)

    // 跳过 v0.2.0 后，hasUpdate 仍为 true 但 showHighlight 熄灭，且持久化
    const skipped = updater.updatePreferences({ skippedVersion: '0.2.0' })
    assert.equal(skipped.skippedVersion, '0.2.0')
    assert.equal(skipped.hasUpdate, true)
    assert.equal(skipped.showHighlight, false)

    // 仓库发布更高的 v0.3.0 时重新亮起
    mode = 'v0.3.0'
    const snap3 = await updater.check({ manual: true })
    assert.equal(snap3.latestRelease.version, '0.3.0')
    assert.equal(snap3.showHighlight, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('404 未发版、403 限流与断网：后台静默不报错，手动检查展示可读提示', async () => {
  const dir = tempDir('agy-updater-err-')
  const store = new Store(dir)
  try {
    let behavior = '404'
    const updater = createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'https://github.com/hinson0/agy-bot' },
      isLocalSource: () => false,
      getBusySummary: () => ({ busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }),
      ports: {
        fetch: async () => {
          if (behavior === '404') return jsonResponse(404, { message: 'Not Found' })
          if (behavior === '403') return jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
          throw Object.assign(new Error('network down'), { code: 'ENOTFOUND' })
        }
      }
    })

    // 404 后台静默
    let snap = await updater.check({ manual: false })
    assert.equal(snap.hasUpdate, false)
    assert.equal(snap.lastError, null)
    assert.equal(snap.notice, null)

    // 404 手动检查给出温和提示（非故障）
    snap = await updater.check({ manual: true })
    assert.match(snap.notice || '', /暂未发布/)
    assert.equal(snap.lastError, null)

    // 403 限流：后台静默，手动报错
    behavior = '403'
    snap = await updater.check({ manual: false })
    assert.equal(snap.lastError, null)
    // 断网（初始无报错时）：后台静默不写入错误
    behavior = 'offline'
    snap = await updater.check({ manual: false })
    assert.equal(snap.lastError, null)
    // 手动 403 与断网分别展示可读中文错误
    behavior = '403'
    snap = await updater.check({ manual: true })
    assert.match(snap.lastError || '', /限流|受限/)
    behavior = 'offline'
    snap = await updater.check({ manual: true })
    assert.match(snap.lastError || '', /无法连接|网络/)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自动检查开关持久化控制定时行为，但手动检查始终可用', async () => {
  const dir = tempDir('agy-updater-auto-')
  const store = new Store(dir)
  try {
    let calls = 0
    const make = () => createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'https://github.com/hinson0/agy-bot' },
      isLocalSource: () => false,
      getBusySummary: () => ({ busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }),
      options: { startupDelayMs: 20, intervalMs: 40 },
      ports: {
        fetch: async () => {
          calls++
          return jsonResponse(200, fakeRelease({ tag: 'v0.2.0' }))
        }
      }
    })

    const u1 = make()
    u1.updatePreferences({ autoCheck: false })
    u1.start()
    await new Promise(r => setTimeout(r, 80))
    assert.equal(calls, 0)
    await u1.stop()

    // 重新实例化确认 autoCheck=false 已持久化
    const u2 = make()
    assert.equal(u2.getSnapshot().autoCheck, false)
    // 手动检查仍可用
    const snap = await u2.check({ manual: true })
    assert.equal(calls, 1)
    assert.equal(snap.latestRelease.version, '0.2.0')
    await u2.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('一键更新：命中忙态或本地源码安装时返回 409 警示，显式确认后才启动独立更新器并防重入', async () => {
  const dir = tempDir('agy-updater-apply-')
  const store = new Store(dir)
  try {
    let launched = []
    let busy = true
    let local = true
    const updater = createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'https://github.com/hinson0/agy-bot' },
      isLocalSource: () => local,
      getBusySummary: () => busy
        ? { busy: true, reasons: ['1 个分身正在回复'], affectedBots: ['巡检助手'], counts: { turns: 1, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }
        : { busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } },
      ports: {
        fetch: async () => jsonResponse(200, fakeRelease({ tag: 'v0.2.0' })),
        resolveAgyBin: () => '/fake/bin/agy',
        spawnUpdater: payload => {
          launched.push(payload)
          return { pid: process.pid }
        }
      }
    })

    await updater.check({ manual: true })

    // 未确认时被 409 拦截，并返回完整警示详情
    assert.throws(
      () => updater.apply({}),
      err => err.status === 409 && err.details?.code === 'CONFIRM_REQUIRED' &&
        err.details?.requireBusyConfirm === true && err.details?.requireLocalSourceConfirm === true &&
        err.details?.warnings.length >= 2
    )
    assert.equal(launched.length, 0)

    // 仅确认忙态仍被本地源码警示拦截
    assert.throws(
      () => updater.apply({ confirmBusy: true }),
      err => err.status === 409 && err.details?.requireLocalSourceConfirm === true
    )

    // 两项都确认后成功启动
    const res = updater.apply({ confirmBusy: true, confirmLocalSource: true })
    assert.equal(res.accepted, true)
    assert.equal(res.update.applying, true)
    assert.equal(launched.length, 1)
    assert.equal(launched[0].agyBin, '/fake/bin/agy')
    assert.equal(launched[0].repoUrl, 'https://github.com/hinson0/agy-bot')

    // 正在更新中防并发重入
    assert.throws(
      () => updater.apply({ confirmBusy: true, confirmLocalSource: true }),
      err => err.status === 409 && /进行中/.test(err.message)
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('独立更新进程脚本：成功路径按 disable -> install -> enable 执行，安装失败时兜底重新 enable 并落盘错误', async () => {
  const dir = tempDir('agy-updater-runner-')
  try {
    const logPath = join(dir, 'calls.log')
    const fakeAgy = join(dir, 'agy')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, args.join(' ') + '\\n');
if (process.env.FAKE_FAIL_INSTALL === '1' && args[0] === 'plugin' && args[1] === 'install') {
  console.error('network failure talking to github');
  process.exit(1);
}
process.exit(0);
`, 'utf8')
    chmodSync(fakeAgy, 0o755)

    // 1. 成功路径
    const okResultPath = join(dir, 'result-ok.json')
    await execFileAsync(process.execPath, [
      runnerPath,
      '--agy-bin', fakeAgy,
      '--plugin', 'agy-bot',
      '--repo', 'https://github.com/hinson0/agy-bot',
      '--result', okResultPath,
      '--from', '0.1.0',
      '--to', '0.2.0',
      '--delay-ms', '0'
    ])
    const okCalls = readFileSync(logPath, 'utf8').trim().split('\n')
    assert.deepEqual(okCalls, [
      'plugin disable agy-bot',
      'plugin install https://github.com/hinson0/agy-bot',
      'plugin enable agy-bot'
    ])
    const okState = JSON.parse(readFileSync(okResultPath, 'utf8'))
    assert.equal(okState.status, 'succeeded')
    assert.equal(okState.targetVersion, '0.2.0')

    // 2. 安装失败路径：必须兜底重新 enable agy-bot
    writeFileSync(logPath, '', 'utf8')
    const failResultPath = join(dir, 'result-fail.json')
    await execFileAsync(process.execPath, [
      runnerPath,
      '--agy-bin', fakeAgy,
      '--plugin', 'agy-bot',
      '--repo', 'https://github.com/hinson0/agy-bot',
      '--result', failResultPath,
      '--from', '0.1.0',
      '--to', '0.2.0',
      '--delay-ms', '0'
    ], { env: { ...process.env, FAKE_FAIL_INSTALL: '1' } })
    const failCalls = readFileSync(logPath, 'utf8').trim().split('\n')
    assert.deepEqual(failCalls, [
      'plugin disable agy-bot',
      'plugin install https://github.com/hinson0/agy-bot',
      'plugin enable agy-bot'
    ])
    const failState = JSON.parse(readFileSync(failResultPath, 'utf8'))
    assert.equal(failState.status, 'failed')
    assert.equal(failState.recovered, true)
    assert.match(failState.error, /安装失败|network failure/)
    assert.equal(failState.installCommand, 'agy plugin install https://github.com/hinson0/agy-bot')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
