import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, errorCode, exists, read, redactSecrets, save } from '../store/files.mjs'
import { executable } from '../engines/cli.mjs'

const RESULT_FILE = 'plugin-update-result.json'
const DEFAULT_STARTUP_DELAY_MS = 25_000
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 12_000
const RUNNING_STALE_MS = 10 * 60 * 1000
const MAX_RELEASE_NOTES_CHARS = 32 * 1024

const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RUNNER_PATH = fileURLToPath(new URL('./update-runner.mjs', import.meta.url))
// 启动时把自包含更新脚本预读进内存，避免更新触发时原插件目录已被外部重装或覆盖。
const RUNNER_SOURCE = readFileSync(RUNNER_PATH, 'utf8')

const DEFAULT_REPO_URL = 'https://github.com/hinson0/agy-bot'
const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const REPO_RE = /^(?:git\+)?https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
const ALLOWED_PREF_KEYS = new Set(['autoCheck', 'skippedVersion'])
const ALLOWED_APPLY_KEYS = new Set(['confirmBusy', 'confirmLocalSource', 'targetVersion'])
const VALID_RESULT_STATUSES = new Set(['running', 'succeeded', 'failed'])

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

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function validIsoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

function loadDefaultPluginMeta(pluginRoot = PLUGIN_ROOT) {
  try {
    const manifest = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'))
    return {
      name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : 'agy-bot',
      version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.0.0',
      repository: typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url || DEFAULT_REPO_URL
    }
  } catch (error) {
    console.warn('[Agy Bot] 读取插件清单失败，回退默认元信息', errorCode(error))
    return { name: 'agy-bot', version: '0.0.0', repository: DEFAULT_REPO_URL }
  }
}

function parseRepo(repoInput) {
  const raw = typeof repoInput === 'string' ? repoInput.trim() : ''
  const match = REPO_RE.exec(raw)
  const owner = match ? match[1] : 'hinson0'
  const repo = match ? match[2] : 'agy-bot'
  return {
    owner,
    repo,
    repoUrl: `https://github.com/${owner}/${repo}`,
    apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`
  }
}

function readGitRef(gitDir, ref) {
  try {
    return readFileSync(join(gitDir, ...ref.split('/')), 'utf8').trim()
  } catch { /* 回退到 packed-refs */ }
  try {
    const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8')
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue
      const [sha, name] = line.trim().split(/\s+/)
      if (name === ref && sha) return sha
    }
  } catch { /* 无 packed-refs 时忽略 */ }
  return null
}

function parseOriginUrl(gitDir) {
  try {
    const config = readFileSync(join(gitDir, 'config'), 'utf8')
    let inOrigin = false
    for (const rawLine of config.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
      if (line.startsWith('[')) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(line)
        continue
      }
      if (inOrigin) {
        const match = /^url\s*=\s*(.+)$/i.exec(line)
        if (match) return match[1].trim()
      }
    }
  } catch { /* 无法读取 config 时视为非官方源 */ }
  return ''
}

function normalizeGitHubUrl(raw) {
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(raw)
  if (ssh) return `https://github.com/${ssh[1]}/${ssh[2]}`.toLowerCase()
  const https = REPO_RE.exec(raw)
  if (https) return `https://github.com/${https[1]}/${https[2]}`.toLowerCase()
  return ''
}

// 仅在 worktree、非官方远端、开发分支或本地提交偏离 origin 时判为本地源码，避免官方 git clone 误报。
export function detectLocalSource(pluginRoot = PLUGIN_ROOT, expectedRepoUrl = DEFAULT_REPO_URL) {
  try {
    const gitPath = join(pluginRoot, '.git')
    const stat = lstatSync(gitPath, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isDirectory()) return true
    const expected = normalizeGitHubUrl(expectedRepoUrl)
    const origin = normalizeGitHubUrl(parseOriginUrl(gitPath))
    if (!origin || origin !== expected) return true
    const head = readFileSync(join(gitPath, 'HEAD'), 'utf8').trim()
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ''
      if (!['main', 'master'].includes(branch)) return true
      const localSha = readGitRef(gitPath, ref)
      const remoteSha = readGitRef(gitPath, `refs/remotes/origin/${branch}`)
      if (localSha && remoteSha && localSha !== remoteSha) return true
    }
    return false
  } catch (error) {
    console.warn('[Agy Bot] 探测本地源码标记失败', errorCode(error))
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
  const stagedRunner = join(dirname(resultPath), `.plugin-update-runner-${randomUUID()}.mjs`)
  save(stagedRunner, RUNNER_SOURCE, 0o600)
  // 宿主 Sidecar 的 process.execPath 为 Electron Helper，必须设置 ELECTRON_RUN_AS_NODE=1 才能以纯 Node 模式执行脚本。
  const child = spawn(process.execPath, [
    stagedRunner,
    '--agy-bin', agyBin,
    '--plugin', pluginName,
    '--repo', repoUrl,
    '--result', resultPath,
    '--from', fromVersion,
    '--to', targetVersion,
    '--cleanup-self'
  ], {
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.on('error', error => {
    console.warn('[Agy Bot] 独立更新进程启动异常', errorCode(error))
  })
  child.unref()
  return { pid: child.pid }
}

function normalizeRelease(raw) {
  if (!isObject(raw)) return null
  if (raw.draft || raw.prerelease) return null
  const versionRaw = typeof raw.tag_name === 'string' ? raw.tag_name : raw.version
  const parsed = parseSemver(String(versionRaw ?? ''))
  if (!parsed) return null
  const bodyRaw = typeof raw.body === 'string' ? raw.body.trim() : ''
  const body = bodyRaw.length > MAX_RELEASE_NOTES_CHARS
    ? bodyRaw.slice(0, MAX_RELEASE_NOTES_CHARS) + '\n\n…（更新日志过长，已截断）'
    : bodyRaw
  const rawUrl = typeof raw.html_url === 'string' ? raw.html_url : raw.url
  const url = typeof rawUrl === 'string' && /^https:\/\//i.test(rawUrl) ? rawUrl : ''
  const tag = typeof raw.tag_name === 'string' && raw.tag_name.trim()
    ? raw.tag_name.trim()
    : (typeof raw.tag === 'string' && raw.tag.trim() ? raw.tag.trim() : 'v' + parsed.raw)
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : tag
  const publishedAt = validIsoDate(raw.published_at ?? raw.publishedAt)
  return { version: parsed.raw, tag, name, body, url, publishedAt }
}

function normalizeUpdateResult(raw, defaultInstallCommand) {
  if (!isObject(raw)) return null
  if (!VALID_RESULT_STATUSES.has(raw.status)) return null
  const targetParsed = typeof raw.targetVersion === 'string' ? parseSemver(raw.targetVersion) : null
  const fromParsed = typeof raw.fromVersion === 'string' ? parseSemver(raw.fromVersion) : null
  const pid = Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null
  const startedAt = validIsoDate(raw.startedAt)
  const finishedAt = validIsoDate(raw.finishedAt)
  const installCommand = typeof raw.installCommand === 'string' && raw.installCommand.trim()
    ? raw.installCommand.trim()
    : defaultInstallCommand
  const error = typeof raw.error === 'string' && raw.error.trim() ? redactSecrets(raw.error.trim()) : null
  const recovered = typeof raw.recovered === 'boolean' ? raw.recovered : undefined
  return {
    status: raw.status,
    pid,
    startedAt,
    finishedAt,
    fromVersion: fromParsed?.raw ?? (typeof raw.fromVersion === 'string' ? raw.fromVersion : ''),
    targetVersion: targetParsed?.raw ?? null,
    installCommand,
    recovered,
    error: raw.status === 'failed' ? (error || '更新失败，请查看日志或手动执行安装命令。') : null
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
    const raw = store.getPluginUpdateState()
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    if (!isObject(parsed)) return fallback
    const skippedParsed = typeof parsed.skippedVersion === 'string' ? parseSemver(parsed.skippedVersion) : null
    return {
      autoCheck: typeof parsed.autoCheck === 'boolean' ? parsed.autoCheck : true,
      skippedVersion: skippedParsed ? skippedParsed.raw : null,
      lastCheckedAt: validIsoDate(parsed.lastCheckedAt),
      etag: typeof parsed.etag === 'string' && parsed.etag.trim() ? parsed.etag.trim() : null,
      latestRelease: normalizeRelease(parsed.latestRelease)
    }
  } catch (error) {
    console.warn('[Agy Bot] 读取插件更新状态失败，回退默认配置', errorCode(error))
    return fallback
  }
}

function saveState(store, state) {
  store.setPluginUpdateState(JSON.stringify({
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

function codedError(message, status, details) {
  return Object.assign(new Error(message), { status, details })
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
  isLocalSource,
  getBusySummary = emptyBusy,
  ports = {},
  options = {},
  onChange
} = {}) {
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  check(Number.isFinite(startupDelayMs) && startupDelayMs >= 0, 'startupDelayMs 必须为非负有限数值')
  check(Number.isFinite(intervalMs) && intervalMs > 0, 'intervalMs 必须为正有限数值')

  const repo = parseRepo(pluginMeta.repository)
  const checkLocalSource = isLocalSource ?? (() => detectLocalSource(pluginRoot, repo.repoUrl))
  const pluginName = pluginMeta.name || 'agy-bot'
  const currentVersion = parseSemver(pluginMeta.version)?.raw ?? String(pluginMeta.version || '0.0.0')
  const installCommand = `agy plugin install ${repo.repoUrl}`
  const resultPath = join(dataDir, RESULT_FILE)

  const fetchImpl = ports.fetch ?? globalThis.fetch
  const nowFn = ports.now ?? Date.now
  const resolveAgyBin = ports.resolveAgyBin ?? (() => executable({ id: 'agy', fallback: join(homedir(), '.local', 'bin', 'agy') }, env))
  const spawnUpdater = ports.spawnUpdater ?? defaultSpawnUpdater
  const isPidAliveFn = ports.isPidAlive ?? isPidAlive

  let state = loadState(store)
  let checking = false
  let inflightCheck = null
  let inflightManual = false
  let lastError = null
  let notice = null
  let started = false
  let stopped = false
  let startupTimer = null
  let intervalTimer = null
  let checkAbort = null

  function persistResult(payload) {
    try {
      save(resultPath, JSON.stringify(payload, null, 2) + '\n')
    } catch (error) {
      console.warn('[Agy Bot] 写入更新结果状态失败', errorCode(error))
    }
  }

  function readUpdateResult() {
    let raw
    try {
      if (!exists(resultPath)) return null
      raw = JSON.parse(read(resultPath))
    } catch (error) {
      console.warn('[Agy Bot] 读取更新结果文件失败，已忽略损坏或受限记录', errorCode(error))
      return null
    }
    let result = normalizeUpdateResult(raw, installCommand)
    if (!result) return null

    // 已升级到目标或更高版本时，将残留 running 或过期 failed 均收敛为 succeeded。
    const versionCmp = result.targetVersion ? compareSemver(currentVersion, result.targetVersion) : null
    if (versionCmp !== null && versionCmp >= 0 && (result.status === 'running' || result.status === 'failed')) {
      result = {
        ...result,
        status: 'succeeded',
        finishedAt: result.finishedAt || new Date(nowFn()).toISOString(),
        recovered: true,
        error: null
      }
      persistResult(result)
      return result
    }

    if (result.status === 'running') {
      const startedMs = Date.parse(result.startedAt || '')
      const expired = !Number.isFinite(startedMs) || (nowFn() - startedMs > RUNNING_STALE_MS)
      const alive = result.pid ? isPidAliveFn(result.pid) : false
      if (expired || !alive) {
        result = {
          ...result,
          status: 'failed',
          finishedAt: new Date(nowFn()).toISOString(),
          error: '更新进程已中断，未确认安装完成。请尝试重新更新或手动执行安装命令。',
          installCommand
        }
        persistResult(result)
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
    const cmp = compareSemver(release.version, state.skippedVersion)
    return cmp !== null && cmp <= 0
  }

  function getSnapshot() {
    const busy = getBusySummary()
    const localSource = Boolean(checkLocalSource())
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
      console.warn('[Agy Bot] 广播更新状态失败', errorCode(error))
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
    const remaining = Number.isFinite(lastMs) ? intervalMs - (nowFn() - lastMs) : 0
    const initialDelay = Math.max(startupDelayMs, remaining)
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (stopped || !state.autoCheck) return
      checkForUpdates({ manual: false }).catch(error => {
        console.warn('[Agy Bot] 定时更新检查异常', errorCode(error))
      })
      intervalTimer = setInterval(() => {
        if (stopped || !state.autoCheck) return
        checkForUpdates({ manual: false }).catch(error => {
          console.warn('[Agy Bot] 周期更新检查异常', errorCode(error))
        })
      }, intervalMs)
      intervalTimer.unref?.()
    }, initialDelay)
    startupTimer.unref?.()
  }

  function commitState(nextState) {
    saveState(store, nextState)
    state = nextState
  }

  function tryCommitCheckState(patch, label, nextNotice = null) {
    try {
      commitState({ ...state, ...patch })
      lastError = null
      notice = nextNotice
    } catch (error) {
      console.warn(`[Agy Bot] ${label}失败`, errorCode(error))
      if (inflightManual) lastError = '保存更新检查状态失败，请检查本地存储权限'
    }
  }

  async function performCheck() {
    if (stopped) return getSnapshot()
    checking = true
    if (inflightManual) {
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
        if (inflightManual) lastError = '当前运行时不支持网络请求，无法检查更新'
        else console.warn('[Agy Bot] 后台检查更新跳过：fetch 不可用')
        return getSnapshot()
      }

      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `${pluginName}/${currentVersion}`
      }
      // 仅后台静默检查附带 If-None-Match，借 304 节省 GitHub 匿名 60 次/小时限流配额；手动检查直拉最新完整数据。
      if (!inflightManual && state.etag) headers['If-None-Match'] = state.etag

      let response
      try {
        response = await fetchImpl(repo.apiUrl, { headers, signal: controller.signal })
      } catch (error) {
        if (!stopped) {
          const aborted = error?.name === 'AbortError' || controller.signal.aborted
          if (inflightManual) {
            lastError = aborted ? '检查更新超时，请稍后重试' : '无法连接 GitHub，请检查网络后重试'
          } else {
            console.warn('[Agy Bot] 后台检查更新失败', errorCode(error))
          }
        }
        return getSnapshot()
      }

      const checkedAt = new Date(nowFn()).toISOString()

      if (response.status === 304) {
        tryCommitCheckState({ lastCheckedAt: checkedAt }, '持久化更新检查时间')
      } else if (response.status === 404) {
        const emptyNotice = inflightManual ? '仓库暂未发布正式版本（Release），当前运行版本为 v' + currentVersion : null
        tryCommitCheckState({ lastCheckedAt: checkedAt, etag: null, latestRelease: null }, '持久化无发版状态', emptyNotice)
      } else if (response.status === 403 || response.status === 429) {
        if (inflightManual) lastError = 'GitHub 接口请求受限（触发匿名限流），请稍后再试'
        else console.warn('[Agy Bot] 后台检查更新受限 HTTP', response.status)
      } else if (!response.ok) {
        if (inflightManual) lastError = `检查更新失败（GitHub 返回 ${response.status}），请稍后再试`
        else console.warn('[Agy Bot] 后台检查更新返回非 2xx HTTP', response.status)
      } else {
        let payload
        try {
          payload = await response.json()
        } catch (error) {
          if (inflightManual) lastError = 'GitHub 返回了无效的响应格式，请稍后再试'
          else console.warn('[Agy Bot] 后台检查更新响应 JSON 解析失败', errorCode(error))
          return getSnapshot()
        }
        const release = normalizeRelease(payload)
        if (!release) {
          if (inflightManual) notice = '暂未找到有效的语义化正式版本（Release）'
          else console.warn('[Agy Bot] 后台检查更新忽略非语义化或草稿 Release')
        } else {
          const etag = response.headers?.get?.('etag') || null
          tryCommitCheckState({ lastCheckedAt: checkedAt, etag, latestRelease: release }, '持久化新版本信息')
        }
      }
    } finally {
      clearTimeout(timeout)
      if (checkAbort === controller) checkAbort = null
      checking = false
    }

    const snap = getSnapshot()
    if (inflightManual || snap.showHighlight !== previousHighlight || (snap.latestRelease?.version ?? null) !== previousLatest) {
      notifyChange()
    }
    return snap
  }

  function checkForUpdates({ manual = false } = {}) {
    if (inflightCheck) {
      if (manual && !inflightManual) {
        inflightManual = true
        lastError = null
        notice = null
      }
      return inflightCheck
    }
    inflightManual = Boolean(manual)
    inflightCheck = performCheck().finally(() => {
      inflightCheck = null
      inflightManual = false
    })
    return inflightCheck
  }

  function updatePreferences(patch = {}) {
    check(isObject(patch), '更新偏好参数无效')
    const keys = Object.keys(patch)
    check(keys.length > 0, '请提供至少一项更新偏好字段')
    for (const key of keys) check(ALLOWED_PREF_KEYS.has(key), '包含不支持的更新偏好字段：' + key)

    const next = { ...state }
    if (Object.hasOwn(patch, 'autoCheck')) {
      check(typeof patch.autoCheck === 'boolean', '自动检查开关必须为布尔值')
      next.autoCheck = patch.autoCheck
    }
    if (Object.hasOwn(patch, 'skippedVersion')) {
      if (patch.skippedVersion === null) {
        next.skippedVersion = null
      } else {
        const parsed = parseSemver(patch.skippedVersion)
        check(parsed, '跳过版本号格式无效')
        next.skippedVersion = parsed.raw
      }
    }
    if (next.autoCheck !== state.autoCheck || next.skippedVersion !== state.skippedVersion) {
      commitState(next)
      scheduleTimers()
      notifyChange()
    }
    return getSnapshot()
  }

  function apply(options = {}) {
    check(isObject(options), '更新请求参数无效')
    for (const key of Object.keys(options)) {
      check(ALLOWED_APPLY_KEYS.has(key), '包含不支持的更新参数：' + key)
    }
    const { confirmBusy = false, confirmLocalSource = false, targetVersion: requestedTarget } = options
    check(typeof confirmBusy === 'boolean', 'confirmBusy 必须为布尔值')
    check(typeof confirmLocalSource === 'boolean', 'confirmLocalSource 必须为布尔值')
    if (requestedTarget !== undefined) {
      check(typeof requestedTarget === 'string' && parseSemver(requestedTarget), 'targetVersion 格式无效')
    }

    const snap = getSnapshot()
    if (snap.applying) {
      throw codedError('插件更新正在进行中，请稍候等待重载完成', 409, { code: 'ALREADY_APPLYING' })
    }
    if (!snap.hasUpdate || !snap.latestRelease) {
      throw codedError('当前没有可安装的新版本', 409, { code: 'NO_UPDATE_AVAILABLE' })
    }
    if (requestedTarget !== undefined && compareSemver(requestedTarget, snap.latestRelease.version) !== 0) {
      throw codedError('检测到更新目标版本已变化，请核对最新更新日志后重试', 409, {
        code: 'VERSION_CHANGED',
        latestVersion: snap.latestRelease.version
      })
    }

    const warnings = []
    const requireBusyConfirm = Boolean(snap.busy.busy && !confirmBusy)
    const requireLocalSourceConfirm = Boolean(snap.isLocalSource && !confirmLocalSource)

    if (snap.busy.busy) {
      const botsText = snap.busy.affectedBots.length ? `（涉及：${snap.busy.affectedBots.join('、')}）` : ''
      warnings.push(`当前有任务正在运行：${snap.busy.reasons.join('，')}${botsText}。立即更新将中断当前任务并重启插件。`)
    }
    if (snap.isLocalSource) {
      warnings.push('检测到当前插件来自本地开发分支或非官方源码目录。一键更新将从 GitHub 重新安装并覆盖本地开发版。')
    }

    if (requireBusyConfirm || requireLocalSourceConfirm) {
      throw codedError('存在需要注意的状态，请确认后再继续更新', 409, {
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
      throw codedError(redactSecrets(error?.message || '未找到可执行的 agy CLI'), 503, { code: 'CLI_UNAVAILABLE' })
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

    const pid = launched?.pid
    if (!Number.isInteger(pid) || pid <= 0) {
      throw codedError('启动独立更新进程失败，请稍后重试或手动执行安装命令', 503, {
        code: 'SPAWN_FAILED',
        installCommand
      })
    }

    save(resultPath, JSON.stringify({
      status: 'running',
      pid,
      startedAt,
      fromVersion: currentVersion,
      targetVersion,
      installCommand
    }, null, 2) + '\n')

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
      await inflightCheck.catch(error => {
        if (error?.name !== 'AbortError') console.warn('[Agy Bot] 关闭更新检查器异常', errorCode(error))
      })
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
