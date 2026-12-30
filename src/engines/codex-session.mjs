import { errorCode, redactSecrets } from '../store/files.mjs'

function protocolError(method, error) {
  const code = Number.isSafeInteger(error?.code) ? error.code : errorCode(error)
  const message = typeof error === 'string' ? error : error?.message
  const reason = redactSecrets(String(message || '未返回有效结果')).replace(/[\r\n]+/g, ' ').slice(0, 240)
  return Object.assign(new Error(`Codex ${method} 失败（${code}）：${reason}`), { code })
}

// 每个活跃回合独占一个 stdio 连接。回合结束后回收整个进程组，下轮按线程标识恢复。
export function createCodexSession(processes, spec, ctx, sandbox) {
  const ready = Promise.withResolvers()
  let write
  let finish
  let threadId
  let turnId
  let timer
  let requestId = 0
  let completed = false
  let submitted = false
  let ended = false
  let timedOut = false
  const handshake = new AbortController()
  let text = ''
  const replies = new Map()
  const items = new Map()
  const input = text => [{ type: 'text', text, text_elements: [] }]

  function request(method, params, callback) {
    const id = ++requestId
    replies.set(id, { method, callback })
    write({ id, method, params })
    return id
  }

  function connect(stdin, close) {
    write = data => stdin.write(JSON.stringify(data) + '\n')
    finish = close
    timer = setTimeout(() => {
      timedOut = true
      handshake.abort()
    }, 15000)
    request('initialize', { clientInfo: { name: 'agy-bot', version: '1' } }, () => {
      write({ method: 'initialized' })
      const params = { cwd: ctx.cwd, model: ctx.model, sandbox, approvalPolicy: 'never' }
      if (ctx.engineSessionId) params.threadId = ctx.engineSessionId
      request(params.threadId ? 'thread/resume' : 'thread/start', params, result => {
        threadId = result?.thread?.id
        if (!threadId || typeof threadId !== 'string') throw new Error('Codex 未返回有效的线程标识')
        ctx.onSession?.(threadId)
        submitted = true
        request('turn/start', { threadId, effort: ctx.effort, input: input(ctx.input) }, result => {
          turnId = result?.turn?.id
          if (!turnId || typeof turnId !== 'string') throw new Error('Codex 未返回有效的回合标识')
          clearTimeout(timer)
          ready.resolve(true)
        })
      })
    })
  }

  function receive(line) {
    let message
    try { message = JSON.parse(line) } catch { throw new Error('Codex 返回无效的协议消息') }
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Codex 返回无效的协议消息')
    const { id, method, params, result, error } = message
    if (method && id !== undefined) {
      // 工作台不代用户批准额外权限或提供交互式凭据。
      write({ id, error: { code: -32601, message: '不支持该请求' } })
      return
    }
    if (!method) {
      const reply = replies.get(id)
      if (!reply) return
      replies.delete(id)
      if (error) {
        const failure = protocolError(reply.method, error)
        if (reply.method !== 'turn/steer') throw failure
        console.warn('[Agy Bot] Codex 加塞请求被拒绝', failure.message)
        reply.callback(null)
        return
      }
      reply.callback(result)
      return
    }
    if (!turnId || params?.threadId !== threadId || (params.turnId && params.turnId !== turnId)) return
    switch (method) {
      case 'item/agentMessage/delta':
        items.set(params.itemId, (items.get(params.itemId) || '') + params.delta)
        text += params.delta
        ctx.onDelta(params.delta)
        break
      case 'item/started': {
        // app-server 使用驼峰类型，统一为 exec 的事件格式以复用工具活动摘要。
        const item = params.item
        const type = item.type.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())
        const activity = spec.parse({ type: 'item.started', item: { ...item, type } })?.activity
        if (activity) ctx.onActivity?.(activity)
        break
      }
      case 'item/completed': {
        const { item } = params
        if (item.type !== 'agentMessage') break
        const prefix = items.get(item.id) || ''
        if (item.text.startsWith(prefix)) {
          const delta = item.text.slice(prefix.length)
          text += delta
          if (delta) ctx.onDelta(delta)
        }
        items.delete(item.id)
        break
      }
      case 'turn/completed':
        if (params.turn.id !== turnId) return
        completed = params.turn.status === 'completed'
        if (!completed) throw protocolError(method, params.turn.error ?? params.turn.status)
        ctx.onTurnComplete?.()
        finish()
        break
    }
  }

  async function supportsServer() {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(3000)].filter(Boolean))
    try {
      const help = await processes.output(spec, ['app-server', '--help'], { env: ctx.env, signal })
      return help.includes('--listen') && help.includes('stdio://')
    } catch (error) {
      // 兼容旧版命令行的未知子命令退出码。取消与探测超时不能触发兼容回退。
      signal.throwIfAborted()
      if (error?.code === 1 || error?.code === 2) return false
      throw error
    }
  }

  async function run() {
    try {
      try {
        if (await supportsServer()) {
          const signal = AbortSignal.any([ctx.signal, handshake.signal].filter(Boolean))
          await processes.execute(spec, ['app-server', '--listen', 'stdio://'], { ...ctx, signal }, connect, receive)
          if (!completed) throw new Error('Codex 回合未完成，请检查本机引擎和登录状态')
          return { text, engineSessionId: threadId }
        }
      } catch (error) {
        ctx.signal?.throwIfAborted()
        const failure = timedOut ? new Error('Codex 握手超时，请检查本机引擎和登录状态') : error
        console.warn('[Agy Bot] Codex 协议异常', errorCode(failure),
          redactSecrets(String(failure?.message ?? '协议处理失败')).replace(/[\r\n]+/g, ' ').slice(0, 300))
        // 只有握手阶段明确不支持该方法时才能降级。提交过用户输入后绝不重发。
        if (submitted || failure?.code !== -32601) throw failure
      } finally {
        clearTimeout(timer)
      }
      ready.resolve(false)
      return await processes.stream(spec, ctx)
    } finally {
      ended = true
      ready.resolve(false)
      for (const { method, callback } of replies.values()) {
        if (method === 'turn/steer') callback(null)
      }
      replies.clear()
    }
  }

  async function steer({ content, context, signal }) {
    if (ended || completed || signal?.aborted || ctx.signal?.aborted) return false
    const cancelled = Promise.withResolvers()
    let id
    const abort = () => {
      replies.delete(id)
      cancelled.resolve(false)
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (!await Promise.race([ready.promise, cancelled.promise]) || ended || completed ||
          signal?.aborted || ctx.signal?.aborted) return false
      const reply = Promise.withResolvers()
      id = request('turn/steer', {
        threadId, expectedTurnId: turnId, input: input([context, content].filter(Boolean).join('\n\n'))
      }, result => reply.resolve(result?.turnId === turnId))
      return await Promise.race([reply.promise, cancelled.promise])
    } finally {
      signal?.removeEventListener('abort', abort)
      replies.delete(id)
    }
  }

  return { run, steer }
}
