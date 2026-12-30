import { spawn } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, exists, read, redactSecrets, saveJson } from '../store/files.mjs'
import { executable } from '../engines/cli.mjs'

const META_KEY = 'pluginUpdate:state'
const RESULT_FILE = 'plugin-update-result.json'
const DEFAULT_STARTUP_DELAY_MS = 25_000
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 12_000
const RUNNING_STALE_MS = 10 * 60 * 1000
const MAX_RELEASE_NOTES_CHARS = 32 * 1024

const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RUNNER_PATH = fileURLToPath(new URL('./update-runner.mjs', import.meta.url))

const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const REPO_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/

export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const match = SEMVER_RE.exec(input.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = match[4] ? match[4].split('.') : []
  if (prerelease.some(part => !part)) return null
  const raw = `${major}.${minor}.${patch}` + (prerelease.length ? '-' + prerelease.join('.') : '')
  return { major, minor, patch, prerelease, raw }
}

export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a
  const right = typeof b === 'string' ? parseSemver(b) : b
  if (!left || !right) return null
  if (left.major !== right.major) return left.major > right.major ? 1 : -1
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1
  const lp = left.prerelease
  const rp = right.prerelease
  if (!lp.length && !rp.length) return 0
  if (!lp.length) return 1
  if (!rp.length) return -1
  const len = Math.max(lp.length, rp.length)
  for (let i = 0; i < len; i++) {
    if (i >= lp.length) return -1
    if (i >= rp.length) return 1
    const aNum = /^\d+$/.test(lp[i])
    const bNum = /^\d+$/.test(rp[i])
    if (aNum && bNum) {
      const diff = Number(lp[i]) - Number(rp[i])
      if (diff !== 0) return diff > 0 ? 1 : -1
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (lp[i] !== rp[i]) {
      return lp[i] > rp[i] ? 1 : -1
    }
  }
  return 0
}

function loadDefaultPluginMeta(pluginRoot = PLUGIN_ROOT) {
  try {
    const manifest = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'))
    return {
      name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : 'agy-bot',
      version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.0.0',
      repository: typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url || 'https://github.com/hinson0/agy-bot'
    }
  } catch {
    return { name: 'agy-bot', version: '0.0.0', repository: 'https://github.com/hinson0/agy-bot' }
  }
}

function parseRepo(repoInput) {
  const raw = typeof repoInput === 'string' ? repoInput.trim() : ''
  const match = REPO_RE.exec(raw)
  if (!match) {
    return {
      owner: 'hinson0',
      repo: 'agy-bot',
      repoUrl: 'https://github.com/hinson0/agy-bot',
      apiUrl: 'https://api.github.com/repos/hinson0/agy-bot/releases/latest'
    }
  }
  const [, owner, repo] = match
  return {
    owner,
    repo,
    repoUrl: `https://github.com/${owner}/${repo}`,
    apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`
  }
}

function defaultIsLocalSource(pluginRoot = PLUGIN_ROOT) {
  try {
    return Boolean(lstatSync(join(pluginRoot, '.git'), { throwIfNoEntry: false }))
  } catch {
    return false
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function defaultSpawnUpdater({ agyBin, pluginName, repoUrl, resultPath, fromVersion, targetVersion, env }) {
  const child = spawn(process.execPath, [
    RUNNER_PATH,
    '--agy-bin', agyBin,
    '--plugin', pluginName,
    '--repo', repoUrl,
    '--result', resultPath,
    '--from', fromVersion,
    '--to', targetVersion
  ], {
    env: { ...process.env, ...env },
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
  return { pid: child.pid }
}

function sanitizeRelease(raw) {
  if (!raw || typeof raw !== 'object' || raw.draft || raw.prerelease) return null
  const parsed = parseSemver(String(raw.tag_name ?? ''))
  if (!parsed) return null
  const bodyRaw = typeof raw.body === 'string' ? raw.body.trim() : ''
  const body = bodyRaw.length > MAX_RELEASE_NOTES_CHARS
    ? bodyRaw.slice(0, MAX_RELEASE_NOTES_CHARS) + '\n\n…（更新日志过长，已截断）'
    : bodyRaw
  const url = typeof raw.html_url === 'string' && /^https:\/\//i.test(raw.html_url) ? raw.html_url : ''
  return {
    version: parsed.raw,
    tag: String(raw.tag_name).trim(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : String(raw.tag_name).trim(),
    body,
    url,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null
  }
}

function loadState(store) {
  const fallback = {
    autoCheck: true,
    skippedVersion: null,
    lastCheckedAt: null,
    etag: null,
    latestRelease: null
  }
  try {
    const raw = store.getMeta(META_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return fallback
    return {
      autoCheck: typeof parsed.autoCheck === 'boolean' ? parsed.autoCheck : true,
      skippedVersion: typeof parsed.skippedVersion === 'string' && parseSemver(parsed.skippedVersion)
        ? parseSemver(parsed.skippedVersion).raw
        : null,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'string' ? parsed.lastCheckedAt : null,
      etag: typeof parsed.etag === 'string' ? parsed.etag : null,
      latestRelease: parsed.latestRelease && typeof parsed.latestRelease === 'object' && parseSemver(parsed.latestRelease.version)
        ? parsed.latestRelease
        : null
    }
  } catch {
    return fallback
  }
}

function saveState(store, state) {
  store.setMeta(META_KEY, JSON.stringify({
    autoCheck: Boolean(state.autoCheck),
    skippedVersion: state.skippedVersion ?? null,
    lastCheckedAt: state.lastCheckedAt ?? null,
    etag: state.etag ?? null,
    latestRelease: state.latestRelease ?? null
  }))
}

function emptyBusy() {
  return {
    busy: false,
    reasons: [],
    affectedBots: [],
    counts: { turns: 0, routines: 0, tidyUps: 0, deliveries: 0, queuedMessages: 0 }
  }
}

function conflictError(message, details) {
  return Object.assign(new Error(message), { status: 409, details })
}

/**
 * 插件版本检测与一键更新深模块：
 * 负责 GitHub Release semver 对比、周期检查、状态持久化、忙态/本地源码保护及脱离子进程升级。
 */
export function createPluginUpdater({
  store,
  dataDir,
  env = process.env,
  pluginRoot = PLUGIN_ROOT,
  pluginMeta = loadDefaultPluginMeta(pluginRoot),
  isLocalSource = () => defaultIsLocalSource(pluginRoot),
  getBusySummary = emptyBusy,
  ports = {},
  options = {},
  onChange
} = {}) {
  const repo = parseRepo(pluginMeta.repository)
  const pluginName = pluginMeta.name || 'agy-bot'
  const currentVersion = parseSemver(pluginMeta.version)?.raw ?? String(pluginMeta.version || '0.0.0')
  const installCommand = `agy plugin install ${repo.repoUrl}`
  const resultPath = join(dataDir, RESULT_FILE)

  const fetchImpl = ports.fetch ?? globalThis.fetch
  const nowFn = ports.now ?? Date.now
  const resolveAgyBin = ports.resolveAgyBin ?? (() => executable({ id: 'agy', fallback: join(homedir(), '.local', 'bin', 'agy') }, env))
  const spawnUpdater = ports.spawnUpdater ?? defaultSpawnUpdater
  const isPidAliveFn = ports.isPidAlive ?? isPidAlive

  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS

  let state = loadState(store)
  let checking = false
  let inflightCheck = null
  let lastError = null
  let notice = null
  let started = false
  let stopped = false
  let startupTimer = null
  let intervalTimer = null
  let checkAbort = null

  function readUpdateResult() {
    if (!exists(resultPath)) return null
    let result
    try {
      result = JSON.parse(read(resultPath))
    } catch {
      return null
    }
    if (!result || typeof result !== 'object') return null

    // 已升级到目标或更高版本时，收敛运行中状态为成功。
    if (result.targetVersion && compareSemver(currentVersion, result.targetVersion) >= 0 && result.status === 'running') {
      result = {
        ...result,
        status: 'succeeded',
        finishedAt: result.finishedAt || new Date(nowFn()).toISOString(),
        error: null
      }
      try { saveJson(resultPath, result) } catch { /* 忽略收敛写盘异常 */ }
      return result
    }

    if (result.status === 'running') {
      const startedMs = Date.parse(result.startedAt || '')
      const expired = !Number.isFinite(startedMs) || (nowFn() - startedMs > RUNNING_STALE_MS)
      const alive = isPidAliveFn(result.pid)
      if (expired || !alive) {
        result = {
          ...result,
          status: 'failed',
          finishedAt: new Date(nowFn()).toISOString(),
          error: '更新进程已中断，未确认安装完成。请尝试重新更新或手动执行安装命令。',
          installCommand
        }
        try { saveJson(resultPath, result) } catch { /* 忽略收敛写盘异常 */ }
      }
    }
    return result
  }

  function hasNewerVersion(release) {
    if (!release?.version) return false
    return compareSemver(release.version, currentVersion) === 1
  }

  function isSkipped(release) {
    if (!release?.version || !state.skippedVersion) return false
    return compareSemver(release.version, state.skippedVersion) <= 0
  }

  function getSnapshot() {
    const busy = getBusySummary()
    const localSource = Boolean(isLocalSource())
    const lastResult = readUpdateResult()
    const applying = lastResult?.status === 'running'
    const hasUpdate = hasNewerVersion(state.latestRelease)
    const skipped = hasUpdate && isSkipped(state.latestRelease)
    return {
      pluginName,
      currentVersion,
      repoUrl: repo.repoUrl,
      installCommand,
      autoCheck: state.autoCheck,
      skippedVersion: state.skippedVersion,
      lastCheckedAt: state.lastCheckedAt,
      latestRelease: state.latestRelease,
      hasUpdate,
      skipped,
      showHighlight: hasUpdate && !skipped,
      checking,
      applying,
      isLocalSource: localSource,
      busy,
      lastError,
      notice,
      lastResult
    }
  }

  function notifyChange() {
    if (!onChange) return
    try {
      onChange(getSnapshot())
    } catch (error) {
      console.warn('[Agy Bot] 广播更新状态失败', redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
    }
  }

  function clearTimers() {
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null }
  }

  function scheduleTimers() {
    clearTimers()
    if (!started || stopped || !state.autoCheck) return
    const lastMs = Date.parse(state.lastCheckedAt || '')
    const dueImmediately = !Number.isFinite(lastMs) || (nowFn() - lastMs >= intervalMs)
    const initialDelay = dueImmediately ? startupDelayMs : Math.max(startupDelayMs, intervalMs - (nowFn() - lastMs))
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (stopped || !state.autoCheck) return
      checkForUpdates({ manual: false }).catch(() => {})
      intervalTimer = setInterval(() => {
        if (stopped || !state.autoCheck) return
        checkForUpdates({ manual: false }).catch(() => {})
      }, intervalMs)
      intervalTimer.unref?.()
    }, initialDelay)
    startupTimer.unref?.()
  }

  async function performCheck({ manual }) {
    if (stopped) return getSnapshot()
    checking = true
    if (manual) {
      lastError = null
      notice = null
    }
    const previousHighlight = getSnapshot().showHighlight
    const previousLatest = state.latestRelease?.version ?? null

    const controller = new AbortController()
    checkAbort = controller
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    timeout.unref?.()

    try {
      if (typeof fetchImpl !== 'function') {
        if (manual) lastError = '当前运行时不支持网络请求，无法检查更新'
        return getSnapshot()
      }
      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `${pluginName}/${currentVersion}`
      }
      if (!manual && state.etag) headers['If-None-Match'] = state.etag

      const response = await fetchImpl(repo.apiUrl, { headers, signal: controller.signal })
      const checkedAt = new Date(nowFn()).toISOString()

      if (response.status === 304) {
        state = { ...state, lastCheckedAt: checkedAt }
        saveState(store, state)
        lastError = null
        notice = null
      } else if (response.status === 404) {
        state = { ...state, lastCheckedAt: checkedAt, etag: null, latestRelease: null }
        saveState(store, state)
        lastError = null
        notice = manual ? '仓库暂未发布正式版本（Release），当前运行版本为 v' + currentVersion : null
      } else if (response.status === 403 || response.status === 429) {
        if (manual) lastError = 'GitHub 接口请求受限（触发匿名限流），请稍后再试'
      } else if (!response.ok) {
        if (manual) lastError = `检查更新失败（GitHub 返回 ${response.status}），请稍后再试`
      } else {
        const payload = await response.json()
        const release = sanitizeRelease(payload)
        if (!release) {
          if (manual) notice = '暂未找到有效的语义化正式版本（Release）'
        } else {
          const etag = response.headers?.get?.('etag') || null
          state = { ...state, lastCheckedAt: checkedAt, etag, latestRelease: release }
          saveState(store, state)
          lastError = null
          notice = null
        }
      }
    } catch (error) {
      if (!stopped) {
        const aborted = error?.name === 'AbortError' || controller.signal.aborted
        if (manual) {
          lastError = aborted
            ? '检查更新超时，请稍后重试'
            : '无法连接 GitHub，请检查网络后重试'
        } else {
          console.warn('[Agy Bot] 后台检查更新失败', redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
        }
      }
    } finally {
      clearTimeout(timeout)
      if (checkAbort === controller) checkAbort = null
      checking = false
    }

    const snap = getSnapshot()
    if (manual || snap.showHighlight !== previousHighlight || (snap.latestRelease?.version ?? null) !== previousLatest) {
      notifyChange()
    }
    return snap
  }

  function checkForUpdates({ manual = false } = {}) {
    if (inflightCheck) return inflightCheck
    inflightCheck = performCheck({ manual }).finally(() => {
      inflightCheck = null
    })
    return inflightCheck
  }

  function updatePreferences(patch = {}) {
    check(patch && typeof patch === 'object' && !Array.isArray(patch), '更新偏好参数无效')
    let changed = false
    const next = { ...state }
    if (Object.hasOwn(patch, 'autoCheck')) {
      check(typeof patch.autoCheck === 'boolean', '自动检查开关必须为布尔值')
      if (next.autoCheck !== patch.autoCheck) {
        next.autoCheck = patch.autoCheck
        changed = true
      }
    }
    if (Object.hasOwn(patch, 'skippedVersion')) {
      if (patch.skippedVersion === null || patch.skippedVersion === '') {
        if (next.skippedVersion !== null) {
          next.skippedVersion = null
          changed = true
        }
      } else {
        const parsed = parseSemver(patch.skippedVersion)
        check(parsed, '跳过版本号格式无效')
        if (next.skippedVersion !== parsed.raw) {
          next.skippedVersion = parsed.raw
          changed = true
        }
      }
    }
    if (changed) {
      state = next
      saveState(store, state)
      scheduleTimers()
      notifyChange()
    }
    return getSnapshot()
  }

  function apply({ confirmBusy = false, confirmLocalSource = false } = {}) {
    const snap = getSnapshot()
    if (snap.applying) {
      throw conflictError('插件更新正在进行中，请稍候等待重载完成', { code: 'ALREADY_APPLYING' })
    }
    check(snap.hasUpdate && snap.latestRelease, '当前没有可安装的新版本', 409)

    const warnings = []
    const requireBusyConfirm = Boolean(snap.busy.busy && !confirmBusy)
    const requireLocalSourceConfirm = Boolean(snap.isLocalSource && !confirmLocalSource)

    if (snap.busy.busy) {
      const botsText = snap.busy.affectedBots.length ? `（涉及：${snap.busy.affectedBots.join('、')}）` : ''
      warnings.push(`当前有任务正在运行：${snap.busy.reasons.join('，')}${botsText}。立即更新将中断当前任务并重启插件。`)
    }
    if (snap.isLocalSource) {
      warnings.push('检测到当前插件来自本地源码目录（含 .git）。一键更新将从 GitHub 重新安装并覆盖本地开发版。')
    }

    if (requireBusyConfirm || requireLocalSourceConfirm) {
      throw conflictError('存在需要注意的状态，请确认后再继续更新', {
        code: 'CONFIRM_REQUIRED',
        requireBusyConfirm,
        requireLocalSourceConfirm,
        warnings,
        busy: snap.busy,
        isLocalSource: snap.isLocalSource,
        installCommand
      })
    }

    let agyBin
    try {
      agyBin = resolveAgyBin()
    } catch (error) {
      throw Object.assign(new Error(redactSecrets(error?.message || '未找到可执行的 agy CLI')), { status: 503 })
    }

    const targetVersion = snap.latestRelease.version
    const startedAt = new Date(nowFn()).toISOString()
    const launched = spawnUpdater({
      agyBin,
      pluginName,
      repoUrl: repo.repoUrl,
      resultPath,
      fromVersion: currentVersion,
      targetVersion,
      env
    })

    saveJson(resultPath, {
      status: 'running',
      pid: launched?.pid ?? process.pid,
      startedAt,
      fromVersion: currentVersion,
      targetVersion,
      installCommand
    })

    const nextSnap = getSnapshot()
    notifyChange()
    return {
      accepted: true,
      update: nextSnap
    }
  }

  function start() {
    if (stopped || started) return
    started = true
    scheduleTimers()
  }

  async function stop() {
    stopped = true
    clearTimers()
    checkAbort?.abort()
    if (inflightCheck) {
      await inflightCheck.catch(() => {})
    }
  }

  return Object.freeze({
    start,
    stop,
    getSnapshot,
    check: checkForUpdates,
    updatePreferences,
    apply
  })
}
