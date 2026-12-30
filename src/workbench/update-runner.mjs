import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { redactSecrets, saveJson } from '../store/files.mjs'

const execFileAsync = promisify(execFile)

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    out[key.slice(2)] = argv[i + 1] ?? ''
    i++
  }
  return out
}

function cleanEnv(env = process.env) {
  const childEnv = { ...env }
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('ANTIGRAVITY_SIDECAR_') || key === 'PLUGIN_DATA' || key === 'ANTIGRAVITY_LS_ADDRESS') {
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
  const opts = parseArgs(process.argv.slice(2))
  const agyBin = opts['agy-bin']
  const plugin = opts.plugin || 'agy-bot'
  const repoUrl = opts.repo
  const resultPath = opts.result
  const fromVersion = opts.from || ''
  const targetVersion = opts.to || ''
  const delayMs = Math.max(0, Math.min(5000, Number(opts['delay-ms'] ?? 250) || 0))
  const installCommand = `agy plugin install ${repoUrl}`

  if (!agyBin || !repoUrl || !resultPath) {
    process.exitCode = 1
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
    try {
      saveJson(resultPath, { ...base, ...patch })
    } catch { /* 独立更新进程写盘失败时不抛未捕获异常 */ }
  }

  writeState({ status: 'running' })
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))

  const env = cleanEnv(process.env)
  let disabled = false

  try {
    await runStep(agyBin, ['plugin', 'disable', plugin], env, 60_000)
    disabled = true
  } catch (error) {
    writeState({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      recovered: true,
      error: '禁用旧版插件失败：' + summarizeError(error, '无法执行 agy plugin disable')
    })
    return
  }

  try {
    await runStep(agyBin, ['plugin', 'install', repoUrl], env, 180_000)
  } catch (error) {
    let recovered = false
    if (disabled) {
      try {
        await runStep(agyBin, ['plugin', 'enable', plugin], env, 60_000)
        recovered = true
      } catch {
        recovered = false
      }
    }
    const detail = summarizeError(error, '无法拉取或安装新版本')
    writeState({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      recovered,
      error: recovered
        ? `安装失败（已自动恢复原插件）：${detail}`
        : `安装失败且恢复启用失败，请手动执行重新安装：${detail}`
    })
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
      error: '新版本已安装但重新启用失败，请手动执行 agy plugin enable ' + plugin + '：' + summarizeError(error, '启用失败')
    })
  }
}

await main()
