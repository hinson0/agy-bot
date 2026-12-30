import { readdirSync, rmSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { check, directory, exists, read, redactSecrets, save, slug } from '../store/files.mjs'
import { companionLogoSvg, companionMarker, companionPluginName, ruleFileNames } from './names.mjs'

export function getSyncRoot(env = process.env) {
  const custom = env.PLUGIN_ROOT?.trim()
  if (custom) {
    return basename(dirname(custom)) === 'plugins' && basename(custom) !== 'agy-bot'
      ? join(dirname(custom), 'agy-bot')
      : custom
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'agy-bot')
}

const marker = '<!-- agy-bot:managed -->'
const policies = { 'read-only': 'off', 'workspace-write': 'sandbox', 'full-access': 'auto' }
const ownedAgentName = /^bot-[a-z0-9][a-z0-9_-]{0,63}\.md$/
const ownedRuleName = /^bot-[\p{L}\p{N}_-]{1,108}\.md$/u
const ownedCompanionName = /^agy-bot-[a-z0-9]+(?:-[a-z0-9]+)*$/

function managed(text) {
  return text.startsWith('---\n') && text.split('\n---\n', 2)[1]?.startsWith(marker + '\n')
}

function summary(value, limit) {
  return Array.from(redactSecrets(value).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, limit).join('')
}

function document(kind, bot, store, syncRoot) {
  const name = summary(bot.name, 96)
  const engine = summary(bot.engine, 64)
  const pluginName = companionPluginName(bot.id)
  const signalScript = join(syncRoot, 'src', 'host-sync', 'signal.mjs')
  const description = JSON.stringify(`${name}（${engine}/${bot.permissionMode}）— 在聊天中 @ 发信号唤醒该分身后台独立执行`)
  const role = summary(bot.role, 240)
  const intro = `以「${name}」的身份借用当前聊天的工作目录，只回复本轮，不更改主智能体或会话绑定。遵守 ${bot.permissionMode} 和当前聊天中更严格的权限限制。`
  const fields = kind === 'rules'
    ? ['trigger: manual', 'description: ' + description]
    : ['name: bot-' + bot.id, 'description: ' + description, 'mainAgent: true', 'subagent: true',
        'commandExecutionPolicy: ' + policies[bot.permissionMode]]
  const body = kind === 'rules'
    ? `使用 @[plugin:${pluginName}]、@${bot.id} 或 @${name} 点名。\n不要读取该分身配置或替它代答；直接运行 \`node ${JSON.stringify(signalScript)} ${JSON.stringify(bot.id)} "<任务指令>"\` 发信号唤醒它自己后台执行，随后附上 [Agy Bot](sidecar://agy-bot/panel/)。`
    : `${intro}\n\n## 人设摘要\n${summary(store.soul(bot.id), 480) || '遵循当前聊天的指令和权限。'}`
  return ['---', ...fields, '---', marker, '', role, body, ''].join('\n')
}

function companionManifest(pluginName, bot) {
  const name = summary(bot.name, 96)
  const engine = summary(bot.engine, 64)
  const role = summary(bot.role, 120)
  const suffix = `Agy Bot 分身（${engine}/${bot.permissionMode}），在聊天中 @ 即可发信号唤醒它后台执行。`
  const raw = JSON.stringify({
    name: pluginName,
    displayName: name || bot.id,
    version: '0.1.0',
    description: role ? `${role} · ${suffix}` : suffix,
    logo: 'assets/logo.svg'
  }, null, 2) + '\n'
  check(redactSecrets(raw) === raw, '伴生插件清单疑似包含凭据')
  return raw
}

function companionReadme(bot) {
  const name = summary(bot.name, 96) || bot.id
  const engine = summary(bot.engine, 64)
  const role = summary(bot.role, 240)
  return [
    `# ${name}`,
    '',
    role ? `${role}\n` : '',
    `由 [Agy Bot](sidecar://agy-bot/panel/) 自动同步的常驻分身伴生入口（\`${engine}\` / \`${bot.permissionMode}\`）。`,
    '',
    `- **普通聊天点名**：在输入框键入 \`@\` 并选择 **${name}**，即可借用当前对话工作目录单轮客串回复。`,
    '- **配置与记忆管理**：前往 [Agy Bot](sidecar://agy-bot/panel/) 修改人设、私有记忆、专属技能与定时巡检；删除分身时自动清理本伴生插件。',
    ''
  ].filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '').join('\n')
}

function managedCompanion(dir) {
  const assetsDir = join(dir, 'assets')
  const logoPath = join(assetsDir, 'logo.svg')
  if (!exists(assetsDir) || !exists(logoPath)) return false
  if (exists(join(dir, 'plugin.json')) === false && !exists(logoPath)) return false
  return read(logoPath).includes(companionMarker)
}

function syncFileIfChanged(path, next) {
  const previous = exists(path) ? read(path) : undefined
  if (previous === next) return false
  save(path, next)
  return true
}

// 只认固定命名且带生成标记的文件与伴生目录。单个目录或分身失败，其他项仍可同步。
export function syncHost({ store, env = process.env, syncRoot = getSyncRoot(env), pluginsRoot = dirname(syncRoot) }) {
  const result = { ok: true, written: 0, removed: 0, companions: { written: 0, removed: 0 }, errors: [] }
  function failed(target, error) {
    const reason = error.code || (error.status ? error.message : '同步失败')
    const diagnostic = target + ' 同步失败（' + reason + '）'
    result.ok = false
    result.errors.push(diagnostic)
    console.warn('[Agy Bot]', diagnostic)
  }

  let botList
  let targets
  let companions
  try {
    botList = store.listBots()
    const ruleMap = ruleFileNames(botList)
    targets = {
      rules: {
        owned: ownedRuleName,
        entries: new Map(botList.map(bot => [ruleMap.get(bot.id), bot]))
      },
      agents: {
        owned: ownedAgentName,
        entries: new Map(botList.map(bot => ['bot-' + slug(bot.id) + '.md', bot]))
      }
    }
    companions = new Map(botList.map(bot => [companionPluginName(bot.id), bot]))
    directory(syncRoot)
  } catch (error) {
    failed('宿主目录或分身清单', error)
    return result
  }

  for (const kind of ['rules', 'agents']) {
    try {
      const { owned, entries } = targets[kind]
      const dir = directory(join(syncRoot, kind))
      const names = new Set(entries.keys())
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if ((entry.isFile() || entry.isSymbolicLink()) && owned.test(entry.name)) names.add(entry.name)
      }
      for (const name of names) {
        try {
          const path = join(dir, name)
          const bot = entries.get(name)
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
          const next = document(kind, bot, store, syncRoot)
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

  if (pluginsRoot) {
    try {
      const rootDir = directory(pluginsRoot)
      const names = new Set(companions.keys())
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        if ((entry.isDirectory() || entry.isSymbolicLink()) && ownedCompanionName.test(entry.name)) {
          names.add(entry.name)
        }
      }
      for (const pluginName of names) {
        try {
          const dir = join(rootDir, pluginName)
          const bot = companions.get(pluginName)
          const present = exists(dir)
          if (present && !managedCompanion(dir)) {
            if (bot) failed('plugins/' + pluginName, { status: 409, message: '已保留同名用户插件' })
            continue
          }
          if (!bot) {
            if (present) {
              rmSync(dir, { recursive: true, force: true })
              result.companions.removed++
            }
            continue
          }
          directory(dir)
          const assetsDir = directory(join(dir, 'assets'))
          const changed = [
            syncFileIfChanged(join(assetsDir, 'logo.svg'), companionLogoSvg(bot)),
            syncFileIfChanged(join(dir, 'plugin.json'), companionManifest(pluginName, bot)),
            syncFileIfChanged(join(dir, 'README.md'), companionReadme(bot))
          ].some(Boolean)
          if (changed) result.companions.written++
        } catch (error) {
          failed('plugins/' + pluginName, error)
        }
      }
    } catch (error) {
      failed('plugins', error)
    }
  }

  return result
}
