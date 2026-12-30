import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Store, getDataDir } from '../store/index.mjs'
import { check, exists, read, slug, string } from '../store/files.mjs'
import { runBotTurn } from '../engines/index.mjs'

export async function sendBotSignal({ botId, message, env = process.env }) {
  const id = slug(botId)
  const text = string(message, true).trim()
  const dataDir = getDataDir(env)
  const store = new Store(dataDir, { initialize: false })
  let bot
  try {
    bot = store.getBot(id)
  } finally {
    store.close()
  }

  const runtimePath = join(dataDir, 'runtime.json')
  if (exists(runtimePath)) {
    try {
      const runtime = JSON.parse(read(runtimePath))
      if (Number.isInteger(runtime?.port) && typeof runtime?.token === 'string') {
        const res = await fetch(`http://127.0.0.1:${runtime.port}/api/targets/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Agy-Bot-Local-Token': runtime.token
          },
          body: JSON.stringify({ targetType: 'bot', targetId: id, message: text })
        })
        const data = await res.json()
        if (!res.ok) throw Object.assign(new Error(data?.error || '唤醒请求失败'), { status: res.status })
        return { ...data, botId: id, botName: bot.name, via: 'sidecar' }
      }
    } catch (error) {
      if (error?.status) throw error
    }
  }

  const child = spawn(process.execPath, [
    fileURLToPathSafe(), '--detached-worker', id, text
  ], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, PLUGIN_DATA: dataDir }
  })
  child.unref()
  return { ok: true, status: 'awakened', reason: '已后台唤醒目标分身', botId: id, botName: bot.name, via: 'detached' }
}

function fileURLToPathSafe() {
  return fileURLToPath(import.meta.url)
}

async function runDetached(botId, message) {
  const store = new Store(getDataDir(), { initialize: false })
  try {
    const bot = store.getBot(slug(botId))
    const prompt = `【来自工作台的传话 · hopCount=1】\n${string(message, true).trim()}`
    const userMessage = store.addMessage(bot.id, prompt)
    await runBotTurn({ store, bot, prompt, userMessage })
  } finally {
    store.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--detached-worker') {
    runDetached(args[1], args[2]).catch(() => { process.exitCode = 1 })
  } else {
    const [botId, ...rest] = args
    const message = rest.join(' ').trim()
    check(botId && message, '用法: node signal.mjs <botId> <message>')
    sendBotSignal({ botId, message }).then(
      result => process.stdout.write(JSON.stringify(result) + '\n'),
      error => {
        process.stderr.write((error?.message || '信号发送失败') + '\n')
        process.exitCode = 1
      }
    )
  }
}
