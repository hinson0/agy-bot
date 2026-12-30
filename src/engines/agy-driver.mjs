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

export const agyDriver = cliDriver({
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
    if (type === 'step_update') {
      return { session, delta: step?.step_type === 'agent_response' ? step.text_delta : undefined }
    }
    if (type === 'error' || data.is_error || ['ERROR', 'FAILED', 'CANCELLED'].includes(result.status)) {
      const reason = typeof result.error === 'string' ? result.error : typeof data.error === 'string' ? data.error : data.error?.message
      return { failed: true, error: reason }
    }
    const delta = data.delta?.text ?? data.delta ?? data.text_delta
    const final = typeof result === 'string' ? result : result.response ?? (type === 'result' ? result.text : undefined)
    if (final !== undefined) return { session, final }
    if (type === 'assistant' && Array.isArray(data.message?.content)) {
      return { session, item: data.message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') }
    }
    return { session, delta: delta ?? (!type || type === 'assistant' || type === 'delta' ? data.text : undefined) }
  }
})
