import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { redactSecrets } from '../store/files.mjs'

const grouped = process.platform !== 'win32'

export function executable({ id, fallback }, env = process.env) {
  const override = env[id.toUpperCase() + '_BIN']
  const paths = (env.PATH ?? process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, id))
  const extraDirs = process.platform === 'win32'
    ? []
    : [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].map(dir => join(dir, id))
  for (const path of override ? [resolve(override)] : [...paths, ...extraDirs, fallback]) {
    if (!path) continue
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* 继续尝试下一个安装位置 */ }
  }
  throw new Error('未找到可执行的 ' + id + '，请检查安装位置和 PATH')
}

function summarizeDiagnostic(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('-----BEGIN')) return ''
  const lines = redactSecrets(raw)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^warning:/i.test(line))
  if (!lines.length) return ''
  const picked = lines.find(line => /^error:/i.test(line)) ?? lines.at(-1)
  const compact = picked.replace(/\s+/g, ' ').trim()
  return compact.length > 180 ? compact.slice(0, 179) + '…' : compact
}

export function createProcessRegistry() {
  const processes = new Map()

  function abortProcess(runId) {
    const task = processes.get(runId)
    if (!task || task.stopping) return false
    task.stopping = true
    const kill = signal => {
      try {
        if (grouped) process.kill(-task.child.pid, signal)
        else task.child.kill(signal)
      } catch (error) {
        if (error.code !== 'ESRCH') {
          console.warn('[Agy Bot] 终止进程失败', signal, error.code)
          if (grouped) {
            try { task.child.kill(signal) } catch { /* 已记录进程组错误 */ }
          }
        }
      }
    }
    kill('SIGTERM')
    task.cleanup = new Promise(resolve => {
      task.timer = setTimeout(() => {
        try { kill('SIGKILL') } finally { resolve() }
      }, 800)
    })
    return true
  }

  // 所有参数单独传递。提示词只走 stdin，原始 stderr 和登录状态输出不进入消息与日志。
  async function execute(spec, args, { env = process.env, cwd, signal, runId = randomUUID() }, input, onLine) {
    signal?.throwIfAborted()
    const bin = executable(spec, env)
    const childEnv = { ...process.env, ...env }
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith('ANTIGRAVITY_SIDECAR_') || key === 'PLUGIN_DATA' || key === 'ANTIGRAVITY_LS_ADDRESS') delete childEnv[key]
    }
    const child = spawn(bin, args, {
      cwd, env: childEnv, detached: grouped, windowsHide: true,
      stdio: ['pipe', onLine ? 'pipe' : 'ignore', input === undefined ? 'ignore' : 'pipe']
    })
    let stderr = Buffer.alloc(0)
    let truncated = false
    let privateBlock = false
    child.stderr?.on('data', chunk => {
      const buffer = Buffer.concat([stderr, chunk])
      if (buffer.includes('-----BEGIN')) privateBlock = true
      if (buffer.length > 2048) truncated = true
      stderr = Buffer.from(buffer.subarray(-2048))
    })
    const task = { child }
    const stop = () => abortProcess(runId)
    let failure
    const closed = new Promise(resolve => {
      child.on('error', error => {
        failure ??= Object.assign(new Error('引擎启动失败，请检查安装和工作目录'), { code: error.code })
      })
      child.once('close', resolve)
    })
    if (child.pid) processes.set(runId, task)
    signal?.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', () => { /* 进程提前退出时由 close 统一处理 */ })
    if (typeof input === 'function') {
      input(child.stdin, () => {
        task.finished = true
        stop()
      })
    } else child.stdin.end(input)
    if (onLine) {
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      reader.on('line', line => {
        if (task.stopping || !line.trim()) return
        try {
          onLine(line)
        } catch (error) {
          failure = error
          stop()
        }
      })
    }
    try {
      const code = await closed
      // 进程组长可能先退出，仍有忽略 SIGTERM 且关闭了管道的子进程。
      if (grouped && task.stopping && child.pid) {
        try {
          process.kill(-child.pid, 0)
          await task.cleanup
        } catch (error) {
          if (error.code !== 'ESRCH') console.warn('[Agy Bot] 检查进程组失败', error.code)
        }
      }
      signal?.throwIfAborted()
      if (failure) throw failure
      if (task.finished) return 0
      if (task.stopping) throw new DOMException('已停止', 'AbortError')
      if (input !== undefined && code !== 0) {
        // 截断时丢弃可能缺少凭据前缀的首行，私钥块不保留任何片段。
        const tail = stderr.toString('utf8')
        const diagnostic = privateBlock ? '[REDACTED]' : redactSecrets(truncated ? tail.replace(/^[^\n]*\n?/, '') : tail)
        const hint = privateBlock ? '' : summarizeDiagnostic(diagnostic)
        throw Object.assign(
          new Error(hint ? '引擎异常退出：' + hint : '引擎异常退出，请检查登录、模型、权限和网络连接'),
          { code, diagnostic }
        )
      }
      return code
    } finally {
      signal?.removeEventListener('abort', stop)
      clearTimeout(task.timer)
      processes.delete(runId)
    }
  }

  async function output(spec, args, options) {
    const lines = []
    const code = await execute(spec, args, options, undefined, line => lines.push(line))
    if (code !== 0) throw Object.assign(new Error('无法读取引擎信息，请检查版本和网络连接'), { code })
    return lines.join('\n')
  }

  // delta 为增量；完整条目与普通终稿只补缺失前缀，避免重复展示。
  // 若终稿标记 authoritative 且与已流式前缀不一致，则以终稿整段覆盖返回值，避免中间步骤正文污染归档回复。
  async function stream(spec, ctx) {
    const { args, input } = spec.command(ctx)
    let text = ''
    let pending = ''
    let lastStepIndex
    let authoritativeFinal
    let engineSessionId = ctx.engineSessionId
    function emit(chunk) {
      if (typeof chunk !== 'string' || !chunk) return
      text += chunk
      ctx.onDelta(chunk)
    }
    await execute(spec, args, ctx, input + '\n', line => {
      let data
      try { data = JSON.parse(line) } catch {
        if (spec.plainText) emit((text ? '\n' : '') + line)
        return
      }
      if (typeof data === 'string') return emit(data)
      if (!data || typeof data !== 'object') return
      const event = spec.parse(data)
      if (!event) return
      if (typeof event.activity === 'string' && event.activity.trim()) ctx.onActivity?.(event.activity.trim())
      if (event.failed) {
        const hint = typeof event.error === 'string' ? summarizeDiagnostic(event.error) : ''
        throw new Error(hint ? '引擎执行失败：' + hint : '引擎执行失败，请检查登录、模型、权限和网络连接')
      }
      if (typeof event.session === 'string' && event.session) {
        engineSessionId = event.session
        ctx.onSession?.(engineSessionId)
      }
      if (typeof event.delta === 'string') {
        if (event.stepIndex !== undefined && lastStepIndex !== undefined && event.stepIndex !== lastStepIndex && text && !text.endsWith('\n')) {
          emit('\n\n')
        }
        if (event.stepIndex !== undefined) lastStepIndex = event.stepIndex
        pending += event.delta
        emit(event.delta)
      }
      if (typeof event.item === 'string') {
        emit(event.item.startsWith(pending) ? event.item.slice(pending.length) : '')
        pending = ''
      }
      if (typeof event.final === 'string') {
        if (event.final.startsWith(text)) emit(event.final.slice(text.length))
        else if (event.authoritative && event.final.trim()) authoritativeFinal = event.final
      }
    })
    return { text: authoritativeFinal ?? text, engineSessionId }
  }

  return { execute, output, stream, abortProcess }
}

export function cliDriver(spec, registry = createProcessRegistry()) {
  const { execute, output, stream, abortProcess } = registry
  return {
    id: spec.id,
    label: spec.label,
    presets: spec.presets,
    async probe({ env, signal = AbortSignal.timeout(4500) } = {}) {
      const options = { env, signal }
      try {
        const raw = await output(spec, ['--version'], options)
        const version = raw.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? ''
        const code = await execute(spec, spec.login, options)
        return code === 0 ? { available: true, version } :
          { available: false, version, diagnostic: '登录检查失败，请在终端运行 ' + spec.id + ' login' }
      } catch (error) {
        return { available: false, diagnostic: signal.aborted ? '引擎探测超时' : error.message }
      }
    },
    async listModels({ env, signal = AbortSignal.timeout(4500) } = {}) {
      if (!spec.models) return spec.presets
      const raw = await output(spec, spec.models, { env, signal })
      const models = spec.modelIds(raw)
      return models.length ? models : spec.presets ?? []
    },
    runTurn: ctx => stream(spec, ctx),
    abortTurn: abortProcess
  }
}
