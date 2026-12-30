import { homedir } from 'node:os'
import { join } from 'node:path'
import { cliDriver } from './cli.mjs'

const modes = {
  'read-only': ['--mode', 'plan', '--sandbox'],
  'workspace-write': ['--mode', 'accept-edits', '--sandbox'],
  'full-access': ['--mode', 'auto', '--dangerously-skip-permissions']
}

const effortSuffixRe = /^(.+)-(low|medium|high|xhigh|max|none)$/i

function normalizeAgyModelEffort(model, effort) {
  if (model && /orchestrator(?:$|-)/i.test(model)) {
    return { model, effort: undefined }
  }
  if (model && effort) {
    const match = effortSuffixRe.exec(model)
    if (match) return { model: match[1], effort }
  }
  return { model, effort }
}

function cleanParam(value, limit = 42) {
  if (value === undefined || value === null) return ''
  let text = typeof value === 'string' ? value.trim() : String(value).trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim()
  }
  text = text.replace(/\s+/g, ' ')
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text
}

function summarizeAgyStep(step, session) {
  const stepType = step?.step_type
  if (stepType === 'agent_response' || stepType === 'planner_response') {
    if (typeof step.text_delta === 'string' && step.text_delta) {
      return { session, delta: step.text_delta, stepIndex: step.step_index }
    }
    return { session, activity: '思考中…' }
  }
  if (stepType === 'tool') {
    if (step.state === 'DONE') return { session, activity: '思考中…' }
    const toolName = String(step.tool_name || step.tool_info?.name || '').trim()
    const params = step.tool_info?.parameters || step.tool_info?.arguments || step.tool_info?.args || {}
    if (toolName === 'search_web') {
      const q = cleanParam(params.query)
      return { session, activity: q ? '正在搜索网页：' + q : '正在搜索网页…' }
    }
    if (['read_file', 'view_file'].includes(toolName) || /read_slices|quick_outline/.test(toolName)) {
      const file = cleanParam(params.Path || params.AbsolutePath || params.path).split(/[\\/]/).pop()
      return { session, activity: file ? '正在读取文件：' + file : '正在读取文件…' }
    }
    if (['grep_search', 'find_by_name', 'list_dir'].includes(toolName) || /batch_search/.test(toolName)) {
      return { session, activity: '正在检索工作区…' }
    }
    if (toolName === 'run_command' || /run_checks/.test(toolName)) {
      const summary = cleanParam(params.toolSummary || params.CommandLine || params.command)
      return { session, activity: summary ? '正在执行命令：' + summary : '正在执行命令…' }
    }
    if (['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(toolName) || /apply_edits/.test(toolName)) {
      const file = cleanParam(params.Path || params.TargetFile || params.path).split(/[\\/]/).pop()
      return { session, activity: file ? '正在修改文件：' + file : '正在修改文件…' }
    }
    if (/^browser_|open_browser_url|read_url_content/.test(toolName)) {
      return { session, activity: '正在访问网页…' }
    }
    if (toolName === 'invoke_subagent') {
      return { session, activity: '正在调用子智能体…' }
    }
    const shortName = cleanParam(toolName.replace(/^mcp_[^_]+_/, ''), 32)
    return { session, activity: shortName ? '正在调用工具：' + shortName : '正在调用工具…' }
  }
  if (['user_input', 'system_message', 'thought', 'thinking'].includes(stepType)) {
    return { session, activity: '思考中…' }
  }
  return { session }
}

const agySpec = {
  id: 'agy', label: 'Antigravity', fallback: join(homedir(), '.local', 'bin', 'agy'),
  login: ['login', '--status'], plainText: true,
  // agy models 可能等待在线目录，首屏使用正交基础模型族，允许手填其他模型。
  presets: [
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen',
    'claude-opus-5-5', 'claude-sonnet-5-5',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'
  ],
  command({ model, effort, permissionMode, engineSessionId, input }) {
    if (typeof permissionMode !== 'string' || !Object.hasOwn(modes, permissionMode)) throw new Error('权限档位无效')
    const normalized = normalizeAgyModelEffort(model, effort)
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...modes[permissionMode]]
    if (engineSessionId) args.push('--conversation', engineSessionId)
    if (normalized.model) args.push('--model', normalized.model)
    if (normalized.effort) args.push('--effort', normalized.effort)
    return { args, input: JSON.stringify({ event: 'user', message: { content: input } }) }
  },
  parse(data) {
    const type = data.event ?? data.type
    const step = data.step_update
    const result = data.result ?? data
    const session = data.conversation_id ?? data.conversationId ?? result.conversation_id ?? step?.conversation_id ?? data.session_id
    if (type === 'init') return { session, activity: '思考中…' }
    if (type === 'step_update') return summarizeAgyStep(step, session)
    if (type === 'error' || data.is_error || ['ERROR', 'FAILED', 'CANCELLED'].includes(result.status)) {
      const reason = typeof result.error === 'string' ? result.error : typeof data.error === 'string' ? data.error : data.error?.message
      return { failed: true, error: reason }
    }
    const delta = data.delta?.text ?? data.delta ?? data.text_delta
    const final = typeof result === 'string' ? result : result.response ?? (type === 'result' ? result.text : undefined)
    const authoritative = type === 'result' && typeof result?.response === 'string' && Boolean(result.response.trim())
    if (final !== undefined) return { session, final, authoritative }
    if (type === 'assistant' && Array.isArray(data.message?.content)) {
      return { session, item: data.message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') }
    }
    return { session, delta: delta ?? (!type || type === 'assistant' || type === 'delta' ? data.text : undefined) }
  }
}

export function createAgyDriver() {
  return cliDriver(agySpec)
}
