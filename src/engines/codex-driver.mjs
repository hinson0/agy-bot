import { cliDriver, createProcessRegistry } from './cli.mjs'
import { createCodexSession } from './codex-session.mjs'

const sandboxes = {
  'read-only': 'read-only', 'workspace-write': 'workspace-write', 'full-access': 'danger-full-access'
}

const codexSpec = {
  id: 'codex', label: 'Codex', fallback: '/Applications/Codex.app/Contents/Resources/codex',
  login: ['login', 'status'], models: ['debug', 'models', '--bundled'],
  // 较早的 CLI 可能没有随附的模型目录命令。
  presets: ['gpt-5.4', 'gpt-5.3-codex'],
  modelIds: raw => JSON.parse(raw).models.filter(m => m.visibility !== 'hide').map(m => m.slug),
  command({ model, effort, permissionMode, engineSessionId, input, cwd }) {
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
      case 'thread.started': return { session: data.thread_id ?? data.threadId, activity: '思考中…' }
      case 'turn.started': return { activity: '思考中…' }
      case 'turn.failed':
      case 'error': return {
        failed: true,
        error: data.error?.message ?? (typeof data.error === 'string' ? data.error : data.message)
      }
      case 'turn.completed': return { final: data.response ?? data.text }
      case 'item.started':
      case 'item.updated': {
        const item = data.item
        if (item?.type === 'reasoning') return { activity: '思考中…' }
        if (item?.type === 'command_execution') {
          const cmd = String(item.command || '').replace(/\s+/g, ' ').trim().slice(0, 42)
          return { activity: cmd ? '正在执行命令：' + cmd : '正在执行命令…' }
        }
        if (item?.type === 'web_search') return { activity: '正在搜索网页…' }
        if (item?.type === 'mcp_tool_call') {
          const tool = String(item.tool || item.server || '').trim().slice(0, 32)
          return { activity: tool ? '正在调用工具：' + tool : '正在调用工具…' }
        }
        if (item?.type === 'file_change') return { activity: '正在修改文件…' }
        if (item?.type && item.type !== 'agent_message') return null
        return { delta: data.delta?.text ?? data.delta ?? item?.delta }
      }
      case 'item.completed': return data.item?.type === 'agent_message' ? { item: data.item.text } : { activity: '思考中…' }
      case 'agent_message': return { item: data.text ?? data.message }
      default:
        if (/reasoning/.test(data.type)) return { activity: '思考中…' }
        if (/web_search/.test(data.type)) return { activity: '正在搜索网页…' }
        if (/tool|command/.test(data.type)) return { activity: '正在调用工具…' }
        if (data.item?.type && data.item.type !== 'agent_message') return null
        return { delta: data.delta?.text ?? data.delta ?? data.item?.delta }
    }
  }
}

export function createCodexDriver() {
  const processes = createProcessRegistry()
  const cli = cliDriver(codexSpec, processes)
  const sessions = new Map()
  return {
    ...cli,
    async runTurn(ctx) {
      if (typeof ctx.permissionMode !== 'string' || !Object.hasOwn(sandboxes, ctx.permissionMode)) {
        throw new Error('权限档位无效')
      }
      const session = createCodexSession(processes, codexSpec, ctx, sandboxes[ctx.permissionMode])
      sessions.set(ctx.runId, session)
      try {
        return await session.run()
      } finally {
        sessions.delete(ctx.runId)
      }
    },
    steerTurn(runId, request) {
      return sessions.get(runId)?.steer(request) ?? false
    }
  }
}
