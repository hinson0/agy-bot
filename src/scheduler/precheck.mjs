import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { redactSecrets } from '../store/files.mjs'
import { commandArgs, precheckConfig } from './config.mjs'

export async function bounded(action, parent, timeoutMs) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, parent])
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let stop
  try {
    signal.throwIfAborted()
    const aborted = new Promise((_, reject) => {
      stop = () => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
    })
    return await Promise.race([action(signal), aborted])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

export async function runPrecheck({ precheck, cwd, env, signal, execFileFn = execFile, previousHash }) {
  const { command, timeoutMs, triggerOn } = precheckConfig(precheck)
  if (!command) return { trigger: true }
  const [file, ...args] = commandArgs(command)
  const run = execFileFn === execFile || execFileFn.length >= 4 ? promisify(execFileFn) : execFileFn
  const childEnv = {}
  for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SystemRoot', 'TEMP']) {
    childEnv[name] = env[name] ?? process.env[name]
  }
  let output
  try {
    output = await bounded(abort => run(file, args, {
      cwd, env: childEnv, signal: abort, shell: false, encoding: 'buffer', windowsHide: true,
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
    }), signal, timeoutMs)
  } catch (error) {
    // execFile 将正常的非零退出也表示为异常。超时、找不到命令等不算作业务信号。
    if (!Number.isInteger(error.code) || error.killed || error.signal || error.name === 'AbortError') throw error
    output = error
  }
  const code = output.exitCode ?? output.code ?? 0
  const stdout = output.stdout ?? ''
  const out = redactSecrets(String(stdout)).trim()
  const err = redactSecrets(String(output.stderr ?? '')).trim()
  const summary = err && (!out || triggerOn === 'exit_nonzero' || code !== 0)
    ? [out.slice(0, 600), 'stderr · ' + err.slice(0, 540)].filter(Boolean).join('\n')
    : out.slice(0, 1150)
  if (triggerOn === 'exit_nonzero') {
    return { trigger: code !== 0, summary: '前置检查退出码 ' + code + '\n' + summary }
  }
  if (code !== 0) return { failed: true, summary: '前置检查失败，退出码 ' + code + '\n' + summary }
  const hash = createHash('sha256').update(stdout).digest('hex')
  if (hash === previousHash) return { trigger: false, summary: '标准输出未变化' + (!out && err ? '\n' + summary : '') }
  return { trigger: true, hash, summary: (previousHash ? '标准输出有变化' : '首次记录标准输出') + '\n' + summary }
}
