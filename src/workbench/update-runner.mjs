/**
 * 脱离 Sidecar 生命周期与插件安装目录的独立自包含更新进程（仅依赖 node:* 内置模块）：
 * 负责串行执行 disable -> install -> enable，在安装失败时兜底重新启用旧版插件，
 * 并将脱敏后的终态结果原子写入 plugin-update-result.json 供 Sidecar 重启后消费。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs, promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)[ \t]+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/(["']?\b[\w-]{0,80}(?:api[ _-]?key|token|secret(?:[_-]?key)?|password|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ya29\.)[\w.-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]')
}

function existsNotSymlink(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Error('不支持符号链接')
  return Boolean(stat)
}

function atomicSave(path, value) {
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp')
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, value)
      fchmodSync(fd, 0o600)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不覆盖主错误 */ }
  }
}

function readOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      'agy-bin': { type: 'string' },
      plugin: { type: 'string', default: 'agy-bot' },
      repo: { type: 'string' },
      result: { type: 'string' },
      from: { type: 'string', default: '' },
      to: { type: 'string', default: '' },
      'delay-ms': { type: 'string', default: '250' },
      'cleanup-self': { type: 'boolean', default: false }
    }
  })
  return values
}

// 剥离 Sidecar 运行期内部变量与 ELECTRON_RUN_AS_NODE，避免影响 agy plugin 子进程环境。
function cleanEnv(env = process.env) {
  const childEnv = { ...env }
  for (const key of Object.keys(childEnv)) {
    if (
      key.startsWith('ANTIGRAVITY_SIDECAR_') ||
      key === 'PLUGIN_DATA' ||
      key === 'ANTIGRAVITY_LS_ADDRESS' ||
      key === 'ELECTRON_RUN_AS_NODE'
    ) {
      delete childEnv[key]
    }
  }
  return childEnv
}

function summarizeError(error, fallback) {
  const raw = String(error?.stderr || error?.stdout || error?.message || fallback || '命令执行失败')
  const cleaned = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (!cleaned) return fallback || '命令执行失败'
  return cleaned.length > 220 ? cleaned.slice(0, 219) + '…' : cleaned
}

async function runStep(agyBin, args, env, timeoutMs = 180_000) {
  await execFileAsync(agyBin, args, {
    env,
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true
  })
}

async function main() {
  let opts
  try {
    opts = readOptions(process.argv.slice(2))
  } catch (error) {
    process.stderr.write('[Agy Bot] 更新进程参数无效: ' + summarizeError(error, 'invalid args') + '\n')
    process.exitCode = 1
    return
  }

  const cleanupSelf = () => {
    if (!opts['cleanup-self']) return
    try { rmSync(process.argv[1], { force: true }) } catch { /* 忽略副本自删失败 */ }
  }

  const agyBin = opts['agy-bin']?.trim()
  const plugin = opts.plugin?.trim() || 'agy-bot'
  const repoUrl = opts.repo?.trim()
  const resultPath = opts.result?.trim()
  const fromVersion = opts.from || ''
  const targetVersion = opts.to || ''
  const delayMs = Math.max(0, Math.min(5000, Number(opts['delay-ms'] ?? 250) || 0))
  const installCommand = `agy plugin install ${repoUrl}`

  if (!agyBin || !repoUrl || !REPO_URL_RE.test(repoUrl) || !resultPath) {
    process.stderr.write('[Agy Bot] 更新进程缺少必需参数或仓库地址无效\n')
    process.exitCode = 1
    cleanupSelf()
    return
  }

  const startedAt = new Date().toISOString()
  const base = {
    pid: process.pid,
    startedAt,
    fromVersion,
    targetVersion,
    installCommand
  }

  const writeState = patch => {
    const payload = { ...base, ...patch }
    if (typeof payload.error === 'string') payload.error = redactSecrets(payload.error)
    try {
      atomicSave(resultPath, JSON.stringify(payload, null, 2) + '\n')
    } catch (error) {
      process.stderr.write('[Agy Bot] 写入更新结果失败: ' + summarizeError(error, 'write failed') + '\n')
      process.exitCode = 1
    }
  }

  try {
    // 独立直接运行时补写初始 running 态；由父进程拉起时避免与父进程抢写，仅在文件尚不存在时落盘。
    try {
      if (!existsNotSymlink(resultPath)) writeState({ status: 'running' })
    } catch { /* 继续执行更新流程，终态由下方统一写入 */ }

    // 预留短暂窗口让 Sidecar 完成 HTTP 202 响应发送，再由 disable 终止旧 Sidecar。
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))

    const env = cleanEnv(process.env)

    try {
      await runStep(agyBin, ['plugin', 'disable', plugin], env, 60_000)
    } catch (error) {
      writeState({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        recovered: true,
        error: '禁用旧版插件失败：' + summarizeError(error, '无法执行 agy plugin disable')
      })
      process.exitCode = 1
      return
    }

    try {
      await runStep(agyBin, ['plugin', 'install', repoUrl], env, 180_000)
    } catch (error) {
      let recovered = false
      let recoverDetail = ''
      try {
        await runStep(agyBin, ['plugin', 'enable', plugin], env, 60_000)
        recovered = true
      } catch (enableError) {
        recoverDetail = summarizeError(enableError, '无法重新启用插件')
      }
      const detail = summarizeError(error, '无法拉取或安装新版本')
      writeState({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        recovered,
        error: recovered
          ? `安装失败（已自动恢复原插件）：${detail}`
          : `安装失败（${detail}），且恢复启用失败（${recoverDetail}），请手动执行 agy plugin enable ${plugin} 或重新安装`
      })
      process.exitCode = 1
      return
    }

    try {
      await runStep(agyBin, ['plugin', 'enable', plugin], env, 60_000)
      writeState({
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
        recovered: true,
        error: null
      })
    } catch (error) {
      writeState({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        recovered: false,
        error: `新版本已安装但重新启用失败，请手动执行 agy plugin enable ${plugin}：${summarizeError(error, '启用失败')}`
      })
      process.exitCode = 1
    }
  } finally {
    cleanupSelf()
  }
}

await main()
