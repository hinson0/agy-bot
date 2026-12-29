import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const processes = new Map()
const grouped = process.platform !== 'win32'

function executable({ id, fallback }, env) {
  const override = env[id.toUpperCase() + '_BIN']
  const paths = (env.PATH ?? process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, id))
  for (const path of override ? [resolve(override)] : [...paths, fallback]) {
    if (!path) continue
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* 继续尝试下一个安装位置 */ }
  }
  throw new Error('未找到可执行的 ' + id + '，请检查安装位置和 PATH')
}

export function abortProcess(runId) {
  const task = processes.get(runId)
  if (!task || task.stopping) return false
  task.stopping = true
  const kill = signal => {
    try {
      if (grouped) process.kill(-task.child.pid, signal)
      else task.child.kill(signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  kill('SIGTERM')
  task.cleanup = new Promise(resolve => {
    task.timer = setTimeout(() => {
      kill('SIGKILL')
      resolve()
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
    if (key.startsWith('ANTIGRAVITY_SIDECAR_') || key === 'PLUGIN_DATA') delete childEnv[key]
  }
  const child = spawn(bin, args, {
    cwd, env: childEnv, detached: grouped, windowsHide: true,
    stdio: ['pipe', onLine ? 'pipe' : 'ignore', 'ignore']
  })
  const task = { child }
  const stop = () => abortProcess(runId)
  let failure
  const closed = new Promise(resolve => {
    child.once('error', () => { failure = new Error('引擎启动失败，请检查安装和工作目录') })
    child.once('close', resolve)
  })
  if (child.pid) processes.set(runId, task)
  signal?.addEventListener('abort', stop, { once: true })
  child.stdin.on('error', () => { /* 进程提前退出时由 close 统一处理 */ })
  child.stdin.end(input)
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
  const code = await closed
  signal?.removeEventListener('abort', stop)
  // 进程组长可能先退出，仍有忽略 SIGTERM 且关闭了管道的子进程。
  if (grouped && task.stopping) {
    try {
      process.kill(-child.pid, 0)
      await task.cleanup
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  clearTimeout(task.timer)
  processes.delete(runId)
  signal?.throwIfAborted()
  if (failure) throw failure
  if (task.stopping) throw new DOMException('已停止', 'AbortError')
  return code
}

async function output(spec, args, options) {
  const lines = []
  const code = await execute(spec, args, options, undefined, line => lines.push(line))
  if (code !== 0) throw new Error('无法读取引擎信息，请检查版本和网络连接')
  return lines.join('\n')
}

// delta 为增量。完整条目或最终结果只补缺失部分，避免一份回答显示两次。
async function stream(spec, ctx) {
  const { args, input } = spec.command(ctx)
  let text = ''
  let pending = ''
  let engineSessionId = ctx.engineSessionId
  function emit(chunk) {
    if (typeof chunk !== 'string' || !chunk) return
    text += chunk
    ctx.onDelta(chunk)
  }
  const code = await execute(spec, args, ctx, input + '\n', line => {
    let data
    try { data = JSON.parse(line) } catch {
      if (spec.plainText) emit((text ? '\n' : '') + line)
      return
    }
    if (typeof data === 'string') return emit(data)
    if (!data || typeof data !== 'object') return
    const event = spec.parse(data)
    if (!event) return
    if (event.failed) throw new Error('引擎执行失败，请检查登录、模型、权限和网络连接')
    if (event.session) engineSessionId = event.session
    if (typeof event.delta === 'string') {
      pending += event.delta
      emit(event.delta)
    }
    if (typeof event.item === 'string') {
      emit(event.item.startsWith(pending) ? event.item.slice(pending.length) : '')
      pending = ''
    }
    if (typeof event.final === 'string' && event.final.startsWith(text)) emit(event.final.slice(text.length))
  })
  if (code !== 0) throw new Error('引擎异常退出，请检查登录、模型、权限和网络连接')
  return { text, engineSessionId }
}

export function cliDriver(spec) {
  return {
    id: spec.id, label: spec.label,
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
      try {
        const raw = await output(spec, spec.models, { env, signal })
        const models = spec.modelIds(raw)
        return models.length ? models : spec.presets ?? []
      } catch (error) {
        if (signal.aborted || !spec.presets) throw error
        return spec.presets
      }
    },
    runTurn: ctx => stream(spec, ctx),
    abortTurn: abortProcess
  }
}
