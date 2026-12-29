import { readdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { directory, exists, read, redactSecrets, save, slug } from '../store/files.mjs'

export function getSyncRoot(env = process.env) {
  return env.PLUGIN_ROOT || join(homedir(), '.gemini', 'config', 'plugins', 'agy-bot')
}

const marker = '<!-- agy-bot:managed -->'
const policies = { 'read-only': 'off', 'workspace-write': 'sandbox', 'full-access': 'auto' }
const ownedName = /^bot-[a-z0-9][a-z0-9_-]{0,63}\.md$/

function managed(text) {
  return text.startsWith('---\n') && text.split('\n---\n', 2)[1]?.startsWith(marker + '\n')
}

function summary(value, limit) {
  return Array.from(redactSecrets(value).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, limit).join('')
}

function document(kind, bot, store) {
  const name = summary(bot.name, 96)
  const engine = summary(bot.engine, 64)
  const description = JSON.stringify(`${name}（${engine}/${bot.permissionMode}）— 在普通聊天通过 @ 喊它单轮客串回复`)
  const role = summary(bot.role, 240)
  const intro = `以「${name}」的身份借用当前聊天的工作目录，只回复本轮，不更改主智能体或会话绑定。遵守 ${bot.permissionMode} 和当前聊天中更严格的权限限制。`
  const fields = kind === 'rules'
    ? ['trigger: manual', 'description: ' + description]
    : ['name: bot-' + bot.id, 'description: ' + description, 'mainAgent: true', 'subagent: true',
        'commandExecutionPolicy: ' + policies[bot.permissionMode]]
  const body = kind === 'rules'
    ? `使用 @${bot.id} 或 @${name} 点名。\n${intro}`
    : `${intro}\n\n## 人设摘要\n${summary(store.soul(bot.id), 480) || '遵循当前聊天的指令和权限。'}`
  return ['---', ...fields, '---', marker, '', role, body, ''].join('\n')
}

// 只认固定命名且正文带生成标记的文件。单个目录或分身失败，其他项仍可同步。
export function syncHost({ store, env = process.env, syncRoot = getSyncRoot(env) }) {
  const result = { ok: true, written: 0, removed: 0, errors: [] }
  function failed(target, error) {
    const reason = error.code || (error.status ? error.message : '同步失败')
    const diagnostic = target + ' 同步失败（' + reason + '）'
    result.ok = false
    result.errors.push(diagnostic)
    console.warn('[Agy Bot]', diagnostic)
  }

  let bots
  try {
    bots = new Map(store.listBots().map(bot => ['bot-' + slug(bot.id) + '.md', bot]))
    directory(syncRoot)
  } catch (error) {
    failed('宿主目录或分身清单', error)
    return result
  }
  for (const kind of ['rules', 'agents']) {
    try {
      const dir = directory(join(syncRoot, kind))
      const names = new Set(bots.keys())
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && ownedName.test(entry.name)) names.add(entry.name)
      }
      for (const name of names) {
        try {
          const path = join(dir, name)
          const bot = bots.get(name)
          const previous = exists(path) ? read(path) : undefined
          if (previous !== undefined && !managed(previous)) {
            if (bot) failed(kind + '/' + name, { status: 409, message: '已保留同名用户文件' })
            continue
          }
          if (!bot) {
            if (previous !== undefined) {
              unlinkSync(path)
              result.removed++
            }
            continue
          }
          const next = document(kind, bot, store)
          if (previous !== next) {
            save(path, next)
            result.written++
          }
        } catch (error) {
          failed(kind + '/' + name, error)
        }
      }
    } catch (error) {
      failed(kind, error)
    }
  }
  return result
}
