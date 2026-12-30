import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Store, getDataDir } from '../store/index.mjs'
import { check, exists, read, redactSecrets, slug, string } from '../store/files.mjs'
import { createWorkbench } from '../workbench/index.mjs'

function lookupBot(botId, env) {
  const store = new Store(getDataDir(env), { initialize: false })
  try {
    return store.getBot(botId)
  } finally {
    store.close()
  }
}

function cleanMessage(message) {
  const text = string(message, true).replaceAll('\0', '').trim()
  check(text, '请填写有效文本')
  return text
}

/**
 * WakePort 适配器 1：Sidecar 回环 HTTP 适配器。
 * - runtime.json 缺失/损坏或回环连接不可达时返回 null（供上层决定是否降级）；
 * - 收到 Sidecar 非 2xx 响应（如 401/403/503）直接抛出带 status 的异常，不降级；
 * - 收到 2xx 但回执无法解析时返回 delivery_unconfirmed，禁止重复唤醒。
 */
export function createSidecarWakeAdapter({ fetchFn = globalThis.fetch } = {}) {
  check(typeof fetchFn === 'function', 'SidecarWakeAdapter.fetchFn 必须为函数')
  return Object.freeze({
    async wake({ botId, message, env = process.env }) {
      const id = slug(botId)
      const text = cleanMessage(message)
      const runtimePath = join(getDataDir(env), 'runtime.json')
      if (!exists(runtimePath)) return null

      let runtime
      try {
        runtime = JSON.parse(read(runtimePath))
      } catch (error) {
        console.warn('[Agy Bot] 读取 runtime.json 失败，将尝试离线唤醒', redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
        return null
      }
      if (!Number.isInteger(runtime?.port) || runtime.port <= 0 || typeof runtime?.token !== 'string' || !runtime.token) {
        console.warn('[Agy Bot] runtime.json 字段无效，将尝试离线唤醒')
        return null
      }

      let res
      try {
        res = await fetchFn(`http://127.0.0.1:${runtime.port}/api/targets/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Agy-Bot-Local-Token': runtime.token
          },
          body: JSON.stringify({ targetType: 'bot', targetId: id, message: text })
        })
      } catch (error) {
        console.warn('[Agy Bot] 连接 Sidecar 失败，将尝试离线唤醒', redactSecrets(String(error?.cause?.code ?? error?.code ?? error?.name ?? 'Error')))
        return null
      }

      const raw = (await res.text()).trim()
      let data = raw ? undefined : {}
      if (raw) {
        try { data = JSON.parse(raw) } catch { /* 由后续分支按状态码处理 */ }
      }

      if (!res.ok) {
        throw Object.assign(new Error(data?.error || '唤醒请求失败'), { status: res.status })
      }
      if (!data || typeof data !== 'object') {
        console.warn('[Agy Bot] Sidecar 唤醒回执解析失败，未重复拉起后台进程', id)
        return {
          ok: false,
          status: 'delivery_unconfirmed',
          reason: 'Sidecar 已响应但回执无法解析，未重复拉起后台进程',
          botId: id,
          via: 'sidecar'
        }
      }
      return { ...data, botId: id, via: 'sidecar' }
    }
  })
}

/**
 * WakePort 适配器 2：离线 detached 子进程适配器。
 * 无条件拉起独立 detached 子进程（不自行探测 Sidecar 状态，也不查库校验 bot 存在性），
 * 子进程内部复用 Workbench.sendToTarget(..., wait: true) 与 close()。
 */
export function createDetachedWakeAdapter({
  spawnFn = spawn,
  execPath = process.execPath,
  scriptPath = fileURLToPath(import.meta.url)
} = {}) {
  check(typeof spawnFn === 'function', 'DetachedWakeAdapter.spawnFn 必须为函数')
  return Object.freeze({
    async wake({ botId, message, env = process.env }) {
      const id = slug(botId)
      const text = cleanMessage(message)
      const dataDir = getDataDir(env)
      const child = spawnFn(execPath, [scriptPath, '--detached-worker', id, text], {
        detached: true,
        stdio: 'ignore',
        env: { ...env, PLUGIN_DATA: dataDir }
      })
      if (typeof child?.once === 'function') {
        await new Promise((resolve, reject) => {
          const onSpawn = () => {
            child.off?.('error', onError)
            resolve()
          }
          const onError = error => {
            child.off?.('spawn', onSpawn)
            reject(error)
          }
          child.once('spawn', onSpawn)
          child.once('error', onError)
        })
      }
      child?.unref?.()
      return { ok: true, status: 'awakened', reason: '已后台唤醒目标分身', botId: id, via: 'detached' }
    }
  })
}

/**
 * WakePort 适配器 3：内存直连适配器（测试环境直接对接 Workbench 实例）。
 */
export function createInMemoryWakeAdapter(workbench, { wait = false } = {}) {
  check(typeof workbench?.sendToTarget === 'function' && typeof workbench?.getBot === 'function', 'InMemoryWakeAdapter 需要有效的 Workbench 实例')
  return Object.freeze({
    async wake({ botId, message }) {
      const id = slug(botId)
      const text = cleanMessage(message)
      const bot = workbench.getBot(id)
      const result = await workbench.sendToTarget({
        targetType: 'bot', targetId: id, message: text, wait
      })
      return { ...result, botId: id, botName: bot.name, via: 'memory' }
    }
  })
}

/**
 * 默认组合 WakePort：先校验目标分身存在，再优先走 Sidecar 回环 HTTP；
 * 仅当 Sidecar 适配器返回 null（离线或不可达）时降级到 detached 子进程，
 * Sidecar 返回 HTTP 错误或业务结果（如 busy / delivery_unconfirmed）时直接透传不重复唤醒。
 */
export function createDefaultWakePort({ fetchFn, spawnFn, execPath, scriptPath } = {}) {
  const sidecar = createSidecarWakeAdapter({ fetchFn })
  const detached = createDetachedWakeAdapter({ spawnFn, execPath, scriptPath })
  return Object.freeze({
    async wake({ botId, message, env = process.env }) {
      const id = slug(botId)
      const text = cleanMessage(message)
      const bot = lookupBot(id, env)
      const req = { botId: id, message: text, env }
      const result = await sidecar.wake(req) ?? await detached.wake(req)
      return { ...result, botName: bot.name }
    }
  })
}

export async function sendBotSignal({ botId, message, env = process.env, wakePort }) {
  const id = slug(botId)
  const text = cleanMessage(message)
  const port = wakePort ?? createDefaultWakePort()
  check(typeof port?.wake === 'function', 'WakePort 缺少 wake 方法')
  return port.wake({ botId: id, message: text, env })
}

export async function runDetachedWorker(botId, message, { env = process.env, ports } = {}) {
  const workbench = createWorkbench({ env, initialize: false, autoStart: false, ports })
  try {
    return await workbench.sendToTarget({
      targetType: 'bot',
      targetId: slug(botId),
      message: cleanMessage(message),
      wait: true
    })
  } finally {
    try {
      await workbench.close()
    } catch (closeError) {
      console.warn('[Agy Bot] 离线唤醒关闭工作台失败', redactSecrets(String(closeError?.code ?? closeError?.name ?? 'Error')))
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--detached-worker') {
    runDetachedWorker(args[1], args[2]).then(
      result => {
        if (!result?.ok) {
          process.stderr.write(redactSecrets(String(result?.reason || '离线唤醒执行失败')) + '\n')
          process.exitCode = 1
        }
      },
      error => {
        process.stderr.write(redactSecrets(String(error?.message || error?.code || '离线唤醒异常')) + '\n')
        process.exitCode = 1
      }
    )
  } else {
    const [botId, ...rest] = args
    const message = rest.join(' ').trim()
    check(botId && message, '用法: node signal.mjs <botId> <message>')
    sendBotSignal({ botId, message }).then(
      result => process.stdout.write(JSON.stringify(result) + '\n'),
      error => {
        process.stderr.write(redactSecrets(String(error?.message || '信号发送失败')) + '\n')
        process.exitCode = 1
      }
    )
  }
}
