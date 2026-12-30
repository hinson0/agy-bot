import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store } from '../src/store/index.mjs'
import { compareSemver, createPluginUpdater, detectLocalSource, parseSemver } from '../src/workbench/updater.mjs'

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

    // 2. 安装失败路径：必须兜底重新 enable agy-bot，且脱敏错误不被吞掉、退出码为 1
    writeFileSync(logPath, '', 'utf8')
    const failResultPath = join(dir, 'result-fail.json')
    await assert.rejects(
      execFileAsync(process.execPath, [
        runnerPath,
        '--agy-bin', fakeAgy,
        '--plugin', 'agy-bot',
        '--repo', 'https://github.com/hinson0/agy-bot',
        '--result', failResultPath,
        '--from', '0.1.0',
        '--to', '0.2.0',
        '--delay-ms', '0'
      ], { env: { ...process.env, FAKE_FAIL_INSTALL: '1' } }),
      err => err.code === 1
    )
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

test('状态机自愈：stale PID、超时恢复、升级后 running/failed 收敛、防 null>=0 误判与无效 spawn PID 拒写', async () => {
  const dir = tempDir('agy-updater-heal-')
  const store = new Store(dir)
  const resultPath = join(dir, 'plugin-update-result.json')
  try {
    let nowMs = Date.parse('2026-12-30T12:00:00Z')
    let alive = false
    const makeUpdater = (version = '0.1.0', spawnPid = 12345) => createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version, repository: 'https://github.com/hinson0/agy-bot' },
      isLocalSource: () => false,
      getBusySummary: () => ({ busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }),
      ports: {
        now: () => nowMs,
        isPidAlive: () => alive,
        fetch: async () => jsonResponse(200, fakeRelease({ tag: 'v0.2.0' })),
        resolveAgyBin: () => '/fake/bin/agy',
        spawnUpdater: () => ({ pid: spawnPid })
      }
    })

    // 1. stale PID（进程已死）自动转 failed 并解锁再次 apply
    writeFileSync(resultPath, JSON.stringify({
      status: 'running', pid: 99999, startedAt: '2026-12-30T11:59:00Z',
      fromVersion: '0.1.0', targetVersion: '0.2.0'
    }))
    let u = makeUpdater('0.1.0')
    let snap = u.getSnapshot()
    assert.equal(snap.applying, false)
    assert.equal(snap.lastResult.status, 'failed')
    assert.equal(JSON.parse(readFileSync(resultPath, 'utf8')).status, 'failed')

    // 2. 超时（>10min）即便 PID 仍存活也自动转 failed
    alive = true
    writeFileSync(resultPath, JSON.stringify({
      status: 'running', pid: 99999, startedAt: '2026-12-30T11:40:00Z',
      fromVersion: '0.1.0', targetVersion: '0.2.0'
    }))
    snap = u.getSnapshot()
    assert.equal(snap.applying, false)
    assert.equal(snap.lastResult.status, 'failed')

    // 3. 升级到 0.2.0 后，残留 running 与历史 failed 均收敛为 succeeded
    writeFileSync(resultPath, JSON.stringify({
      status: 'failed', pid: 99999, startedAt: '2026-12-30T11:59:00Z',
      fromVersion: '0.1.0', targetVersion: '0.2.0', error: '旧失败'
    }))
    const upgraded = makeUpdater('0.2.0')
    assert.equal(upgraded.getSnapshot().lastResult.status, 'succeeded')
    assert.equal(upgraded.getSnapshot().lastResult.error, null)

    // 4. 非法 targetVersion 不得触发 null >= 0 误判为 succeeded
    writeFileSync(resultPath, JSON.stringify({
      status: 'running', pid: 99999, startedAt: '2026-12-30T11:59:30Z',
      fromVersion: '0.1.0', targetVersion: 'bad-ver'
    }))
    assert.equal(makeUpdater('0.1.0').getSnapshot().lastResult.status, 'running')

    // 5. 结果文件损坏不崩溃 getSnapshot
    writeFileSync(resultPath, '{broken json')
    assert.equal(makeUpdater('0.1.0').getSnapshot().lastResult, null)

    // 6. spawnUpdater 缺失有效 PID 抛 503 SPAWN_FAILED，绝不回退 process.pid 锁死
    const badSpawn = makeUpdater('0.1.0', null)
    await badSpawn.check({ manual: true })
    assert.throws(
      () => badSpawn.apply({}),
      err => err.status === 503 && err.details?.code === 'SPAWN_FAILED'
    )
    assert.equal(badSpawn.getSnapshot().applying, false)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('并发检查升级 manual 语义、外部 Release 净化、404 清缓存及偏好/apply 严格校验', async () => {
  const dir = tempDir('agy-updater-edge-')
  const store = new Store(dir)
  try {
    let releaseFetch
    let responseQueue = []
    const updater = createPluginUpdater({
      store,
      dataDir: dir,
      pluginMeta: { name: 'agy-bot', version: '0.1.0', repository: 'git+https://github.com/hinson0/agy-bot.git' },
      isLocalSource: () => false,
      getBusySummary: () => ({ busy: false, reasons: [], affectedBots: [], counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 } }),
      ports: {
        resolveAgyBin: () => { throw new Error('未找到可执行的 agy') },
        fetch: () => responseQueue.shift()()
      }
    })

    // 1. 后台静默检查（403）在途时并发触发 manual: true，应升级为手动语义并暴露错误
    responseQueue.push(() => new Promise(resolve => { releaseFetch = () => resolve(jsonResponse(403, { message: 'rate limit' })) }))
    const bgPromise = updater.check({ manual: false })
    const manualPromise = updater.check({ manual: true })
    releaseFetch()
    const [bgSnap, manualSnap] = await Promise.all([bgPromise, manualPromise])
    assert.match(manualSnap.lastError || '', /限流|受限/)
    assert.equal(bgSnap.lastError, manualSnap.lastError)

    // 2. 外部 Release 净化：draft/prerelease 拒绝、非 https 置空、>32KB 截断
    responseQueue.push(async () => jsonResponse(200, fakeRelease({ tag: 'v0.2.0', prerelease: true })))
    let snap = await updater.check({ manual: true })
    assert.equal(snap.latestRelease, null)
    assert.match(snap.notice || '', /语义化正式版本/)

    responseQueue.push(async () => jsonResponse(200, fakeRelease({
      tag: 'v0.2.0',
      url: 'javascript:alert(1)',
      body: 'A'.repeat(40 * 1024)
    })))
    snap = await updater.check({ manual: true })
    assert.equal(snap.latestRelease.url, '')
    assert.ok(snap.latestRelease.body.length < 34 * 1024)
    assert.match(snap.latestRelease.body, /已截断/)

    // 3. 缺 agy CLI 时 apply 返回 503 CLI_UNAVAILABLE
    assert.throws(
      () => updater.apply({}),
      err => err.status === 503 && err.details?.code === 'CLI_UNAVAILABLE'
    )

    // 4. 跳过后可传入 null 恢复提示，未知字段或空对象抛 400
    updater.updatePreferences({ skippedVersion: '0.2.0' })
    assert.equal(updater.getSnapshot().showHighlight, false)
    updater.updatePreferences({ skippedVersion: null })
    assert.equal(updater.getSnapshot().showHighlight, true)
    assert.throws(() => updater.updatePreferences({}), err => err.status === 400)
    assert.throws(() => updater.updatePreferences({ unknownKey: true }), err => err.status === 400)

    // 5. 404 清空旧缓存，且无新版时 apply 抛 409 NO_UPDATE_AVAILABLE
    responseQueue.push(async () => jsonResponse(404, { message: 'Not Found' }))
    snap = await updater.check({ manual: true })
    assert.equal(snap.latestRelease, null)
    assert.throws(
      () => updater.apply({}),
      err => err.status === 409 && err.details?.code === 'NO_UPDATE_AVAILABLE'
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('update-runner 全故障分支：disable 失败中止、含密钥错误脱敏落盘、enable 恢复失败与环境剥离', async () => {
  const dir = tempDir('agy-updater-runner-edge-')
  try {
    const logPath = join(dir, 'calls.log')
    const envDumpPath = join(dir, 'env.json')
    const fakeAgy = join(dir, 'agy')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, args.join(' ') + '\\n');
fs.writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({
  sidecarToken: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? null,
  pluginData: process.env.PLUGIN_DATA ?? null,
  lsAddr: process.env.ANTIGRAVITY_LS_ADDRESS ?? null
}));
if (process.env.FAKE_FAIL === 'disable' && args[1] === 'disable') {
  console.error('disable denied');
  process.exit(1);
}
if (process.env.FAKE_FAIL === 'install+enable' && (args[1] === 'install' || args[1] === 'enable')) {
  console.error(args[1] === 'install' ? 'failed with token=ghp_superSecret12345678' : 'enable locked');
  process.exit(1);
}
if (process.env.FAKE_FAIL === 'final-enable' && args[1] === 'enable') {
  console.error('enable failed after install');
  process.exit(1);
}
process.exit(0);
`, 'utf8')
    chmodSync(fakeAgy, 0o755)

    // 1. disable 失败：必须立即中止，不调用 install/enable，且剥离内部环境变量
    const r1 = join(dir, 'r1.json')
    await assert.rejects(
      execFileAsync(process.execPath, [
        runnerPath, '--agy-bin', fakeAgy, '--plugin', 'agy-bot',
        '--repo', 'https://github.com/hinson0/agy-bot', '--result', r1,
        '--from', '0.1.0', '--to', '0.2.0', '--delay-ms', '0'
      ], {
        env: {
          ...process.env,
          FAKE_FAIL: 'disable',
          ANTIGRAVITY_SIDECAR_UI_TOKEN: 'secret-ui',
          PLUGIN_DATA: '/tmp/x',
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234'
        }
      }),
      err => err.code === 1
    )
    assert.deepEqual(readFileSync(logPath, 'utf8').trim().split('\n'), ['plugin disable agy-bot'])
    assert.deepEqual(JSON.parse(readFileSync(envDumpPath, 'utf8')), { sidecarToken: null, pluginData: null, lsAddr: null })
    assert.equal(JSON.parse(readFileSync(r1, 'utf8')).status, 'failed')

    // 2. install 含密钥报错 + 兜底 enable 也失败：必须脱敏落盘（不被吞掉）且提示 agy plugin enable
    writeFileSync(logPath, '', 'utf8')
    const r2 = join(dir, 'r2.json')
    await assert.rejects(
      execFileAsync(process.execPath, [
        runnerPath, '--agy-bin', fakeAgy, '--plugin', 'agy-bot',
        '--repo', 'https://github.com/hinson0/agy-bot', '--result', r2,
        '--from', '0.1.0', '--to', '0.2.0', '--delay-ms', '0'
      ], { env: { ...process.env, FAKE_FAIL: 'install+enable' } }),
      err => err.code === 1
    )
    const s2 = JSON.parse(readFileSync(r2, 'utf8'))
    assert.equal(s2.status, 'failed')
    assert.equal(s2.recovered, false)
    assert.doesNotMatch(s2.error, /ghp_superSecret12345678/)
    assert.match(s2.error, /\[REDACTED\]/)
    assert.match(s2.error, /agy plugin enable agy-bot/)

    // 3. install 成功但最终 enable 失败：recovered=false 且退出码 1
    writeFileSync(logPath, '', 'utf8')
    const r3 = join(dir, 'r3.json')
    await assert.rejects(
      execFileAsync(process.execPath, [
        runnerPath, '--agy-bin', fakeAgy, '--plugin', 'agy-bot',
        '--repo', 'https://github.com/hinson0/agy-bot', '--result', r3,
        '--from', '0.1.0', '--to', '0.2.0', '--delay-ms', '0'
      ], { env: { ...process.env, FAKE_FAIL: 'final-enable' } }),
      err => err.code === 1
    )
    const s3 = JSON.parse(readFileSync(r3, 'utf8'))
    assert.equal(s3.status, 'failed')
    assert.equal(s3.recovered, false)
    assert.match(s3.error, /agy plugin enable agy-bot/)

    // 4. 自包含副本复制到任意独立目录后仍可执行且 --cleanup-self 自动清理，同时剥离 ELECTRON_RUN_AS_NODE
    writeFileSync(logPath, '', 'utf8')
    const isolatedDir = tempDir('agy-runner-isolated-')
    const stagedScript = join(isolatedDir, 'staged-runner.mjs')
    const r4 = join(isolatedDir, 'r4.json')
    try {
      writeFileSync(stagedScript, readFileSync(runnerPath, 'utf8'), 'utf8')
      await execFileAsync(process.execPath, [
        stagedScript, '--agy-bin', fakeAgy, '--plugin', 'agy-bot',
        '--repo', 'https://github.com/hinson0/agy-bot', '--result', r4,
        '--from', '0.1.0', '--to', '0.2.0', '--delay-ms', '0', '--cleanup-self'
      ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      assert.equal(JSON.parse(readFileSync(r4, 'utf8')).status, 'succeeded')
      assert.throws(() => readFileSync(stagedScript), /ENOENT/)
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detectLocalSource：官方干净 clone 不误报，worktree/开发分支/未推提交/非官方远端准确判为本地源码', () => {
  const root = tempDir('agy-local-src-')
  const repoUrl = 'https://github.com/hinson0/agy-bot'
  try {
    // 1. 无 .git 目录（压缩包安装）→ false
    assert.equal(detectLocalSource(root, repoUrl), false)

    // 2. worktree 安装（.git 是文件）→ true
    const wtDir = join(root, 'wt')
    mkdirSync(wtDir, { recursive: true })
    writeFileSync(join(wtDir, '.git'), 'gitdir: /some/repo/.git/worktrees/feat\n')
    assert.equal(detectLocalSource(wtDir, repoUrl), true)

    // 3. 官方干净 clone（.git 目录 + 官方 origin + main 与 origin/main 同 SHA）→ false
    const cleanDir = join(root, 'clean')
    mkdirSync(join(cleanDir, '.git', 'refs', 'heads'), { recursive: true })
    mkdirSync(join(cleanDir, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(join(cleanDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/hinson0/agy-bot.git\n')
    writeFileSync(join(cleanDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(cleanDir, '.git', 'refs', 'heads', 'main'), 'abc123\n')
    writeFileSync(join(cleanDir, '.git', 'refs', 'remotes', 'origin', 'main'), 'abc123\n')
    assert.equal(detectLocalSource(cleanDir, repoUrl), false)

    // 4. 官方 origin 但在 main 上有本地未推提交 → true
    writeFileSync(join(cleanDir, '.git', 'refs', 'heads', 'main'), 'def456\n')
    assert.equal(detectLocalSource(cleanDir, repoUrl), true)

    // 5. 处于开发分支 → true
    writeFileSync(join(cleanDir, '.git', 'HEAD'), 'ref: refs/heads/feat-x\n')
    assert.equal(detectLocalSource(cleanDir, repoUrl), true)

    // 6. 非官方远端（fork 或本地路径）→ true
    writeFileSync(join(cleanDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(cleanDir, '.git', 'refs', 'heads', 'main'), 'abc123\n')
    writeFileSync(join(cleanDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/other/agy-bot.git\n')
    assert.equal(detectLocalSource(cleanDir, repoUrl), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

