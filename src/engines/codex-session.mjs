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
  let text = ''
  const replies = new Map()
  const items = new Map()
  const input = text => [{ type: 'text', text, text_elements: [] }]

  function request(method, params, callback) {
    const id = ++requestId
    replies.set(id, { method, callback })
    write({ id, method, params })
  }

  function connect(stdin, close) {
    write = data => stdin.write(JSON.stringify(data) + '\n')
    finish = close
    timer = setTimeout(close, 15000)
    request('initialize', { clientInfo: { name: 'agy-bot', version: '1' } }, () => {
      write({ method: 'initialized' })
      const params = { cwd: ctx.cwd, model: ctx.model, sandbox, approvalPolicy: 'never' }
      if (ctx.engineSessionId) params.threadId = ctx.engineSessionId
      request(params.threadId ? 'thread/resume' : 'thread/start', params, result => {
        threadId = result.thread.id
        ctx.onSession?.(threadId)
        submitted = true
        request('turn/start', { threadId, effort: ctx.effort, input: input(ctx.input) }, result => {
          turnId = result.turn.id
          clearTimeout(timer)
          ready.resolve(true)
        })
      })
    })
  }

  function receive(line) {
    let message
    try { message = JSON.parse(line) } catch { throw new Error('Codex 返回无效的协议消息') }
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
      if (error && reply.method !== 'turn/steer') throw new Error('Codex 请求失败：' + reply.method)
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
        ctx.onTurnComplete?.()
        finish()
        break
    }
  }

  async function run() {
    try {
      // 旧版 CLI 保留 exec 路径。用户输入交付后出现故障，绝不另开进程重发。
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(3000)].filter(Boolean))
      const help = await processes.output(spec, ['app-server', '--help'], { env: ctx.env, signal }).catch(() => '')
      if (help.includes('--listen') && help.includes('stdio://')) {
        try {
          await processes.execute(spec, ['app-server', '--listen', 'stdio://'], ctx, connect, receive)
        } catch (error) {
          if (submitted || ctx.signal?.aborted) throw error
        } finally {
          clearTimeout(timer)
        }
      }
      if (!submitted) {
        ready.resolve(false)
        return await processes.stream(spec, ctx)
      }
      if (!completed) throw new Error('Codex 回合未完成，请检查本机引擎和登录状态')
      return { text, engineSessionId: threadId }
    } finally {
      ready.resolve(false)
      for (const { method, callback } of replies.values()) {
        if (method === 'turn/steer') callback(null)
      }
      replies.clear()
    }
  }

  async function steer({ content, context, signal }) {
    if (!await ready.promise || completed || signal.aborted || ctx.signal?.aborted) return false
    return new Promise(resolve => {
      request('turn/steer', {
        threadId, expectedTurnId: turnId, input: input([context, content].filter(Boolean).join('\n\n'))
      }, result => resolve(result?.turnId === turnId))
    })
  }

  return { run, steer }
}
