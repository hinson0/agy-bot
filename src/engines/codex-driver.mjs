import { cliDriver } from './cli.mjs'

const sandboxes = {
  'read-only': 'read-only', 'workspace-write': 'workspace-write', 'full-access': 'danger-full-access'
}

export const codexDriver = cliDriver({
  id: 'codex', label: 'Codex', fallback: '/Applications/Codex.app/Contents/Resources/codex',
  login: ['login', 'status'], models: ['debug', 'models', '--bundled'],
  // 较早的 CLI 可能没有随附的模型目录命令。
  presets: ['gpt-5.4', 'gpt-5.3-codex'],
  modelIds: raw => JSON.parse(raw).models.filter(m => m.visibility !== 'hide').map(m => m.slug),
  command({ model, effort, permissionMode, engineSessionId, input, cwd }) {
    if (typeof permissionMode !== 'string' || !Object.hasOwn(sandboxes, permissionMode)) throw new Error('权限档位无效')
    // resume 子命令不接受 -C 和 --sandbox，必须交给父命令 exec 解析。
    const args = ['exec', '-C', cwd, '--sandbox', sandboxes[permissionMode], '--skip-git-repo-check']
    if (engineSessionId) args.push('resume')
    args.push('--json')
    if (model) args.push('--model', model)
    if (effort) args.push('-c', 'model_reasoning_effort=' + effort)
    if (engineSessionId) args.push(engineSessionId)
    args.push('-')
    return { args, input }
  },
  parse(data) {
    switch (data.type) {
      case 'thread.started': return { session: data.thread_id ?? data.threadId }
      case 'turn.failed':
      case 'error': return {
        failed: true,
        error: data.error?.message ?? (typeof data.error === 'string' ? data.error : data.message)
      }
      case 'turn.completed': return { final: data.response ?? data.text }
      case 'item.completed': return data.item?.type === 'agent_message' ? { item: data.item.text } : null
      case 'agent_message': return { item: data.text ?? data.message }
      default:
        if (data.item?.type && data.item.type !== 'agent_message') return null
        if (/reasoning|tool|command/.test(data.type)) return null
        return { delta: data.delta?.text ?? data.delta ?? data.item?.delta }
    }
  }
})
