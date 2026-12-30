import { check, errorCode } from '../store/files.mjs'

function writeFrame(res, event, onFailure) {
  if (res.destroyed || res.writableEnded) {
    onFailure()
    return false
  }
  if (res.writableLength > 1024 * 1024) {
    console.warn('[Agy Bot] SSE 待写数据超过 1 MB，断开慢连接')
    onFailure()
    res.destroy()
    return false
  }
  try {
    // Node 的 write 返回 false 只代表需要等待排空，帧已经进入写队列。
    res.write(event ? 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n' : ': keep-alive\n\n')
    return true
  } catch (error) {
    console.warn('[Agy Bot] SSE 帧写入失败', errorCode(error))
    onFailure()
    if (!res.destroyed) res.destroy()
    return false
  }
}

// 给同源的普通 HTTP 请求留出连接，兼容分身流也占用同一份名额。
const maxStreams = 3

function checkClientId(id) {
  check(typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id), '客户端标识无效')
}

function streamNotFound() {
  return Object.assign(new Error('工作台连接不存在'), { status: 404, code: 'STREAM_NOT_FOUND' })
}

/**
 * 工作台单流与兼容分身流共享 3 条连接，同 clientId 替换，超限按 FIFO 驱逐。
 * 每 15 秒发送心跳，背压超过 1 MB 时断开连接。
 */
export function createSseAdapter(workbench) {
  const connections = new Set()
  const clients = new Map()

  function open(kind, clientId, res, subscribe) {
    const isAlive = () => !res.destroyed && !res.writableEnded
    if (!isAlive()) return
    let heartbeat
    let cleaned = false

    function cleanup() {
      if (cleaned) return
      cleaned = true
      connections.delete(connection)
      clearInterval(heartbeat)
      if (clients.get(clientId) === connection) clients.delete(clientId)
      unsubscribe()
    }

    function send(event) {
      return writeFrame(res, event, cleanup)
    }

    function finish(reason) {
      if (reason) send({ type: 'replaced', reason })
      cleanup()
      if (!isAlive()) return
      try {
        res.end()
      } catch (error) {
        console.warn('[Agy Bot] 结束 SSE 响应失败', errorCode(error))
        res.destroy()
      }
    }

    function sendSnapshot({ lastError, ...data }) {
      return send({ type: 'status', ...data, error: lastError })
    }

    // 同步取得订阅和完整快照。校验失败时既不写响应头，也不影响已有连接。
    const { snapshot, unsubscribe, focus } = subscribe(send, finish)
    const connection = { kind, isAlive, finish, focus, sendSnapshot }
    try {
      clients.get(clientId)?.finish('replaced')
      if (connections.size >= maxStreams) connections.values().next().value.finish('evicted')
      connections.add(connection)
      if (clientId !== undefined) clients.set(clientId, connection)
      res.once('close', cleanup)
      res.on('error', error => {
        if (!['ECONNRESET', 'EPIPE'].includes(error?.code)) {
          console.warn('[Agy Bot] SSE 响应异常', errorCode(error))
        }
        cleanup()
      })
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive'
      })
      if (snapshot) sendSnapshot(snapshot)
      else {
        // 空焦点没有首帧，立即刷出 200 响应头，避免客户端等到下一次心跳。
        res.flushHeaders()
      }
      if (!isAlive() || cleaned) return cleanup()
      heartbeat = setInterval(send, 15000)
      heartbeat.unref?.()
    } catch (error) {
      cleanup()
      throw error
    }
  }

  function subscribe(botId, res, { clientId } = {}) {
    if (clientId !== undefined) checkClientId(clientId)
    open('bot', clientId, res, (listener, onClose) => workbench.subscribe(botId, listener, { onClose }))
  }

  function subscribeWorkbench(clientId, botId, res) {
    checkClientId(clientId)
    open('workbench', clientId, res, (listener, onClose) => workbench.subscribeWorkbench(listener, { botId, onClose }))
  }

  function focus(clientId, botId) {
    checkClientId(clientId)
    const connection = clients.get(clientId)
    if (connection?.kind !== 'workbench') throw streamNotFound()
    if (!connection.isAlive()) {
      connection.finish()
      throw streamNotFound()
    }
    const snapshot = connection.focus(botId)
    if ((snapshot && !connection.sendSnapshot(snapshot)) || !connections.has(connection)) throw streamNotFound()
    return { ok: true, botId: snapshot?.botId ?? null }
  }

  function closeClient(clientId) {
    checkClientId(clientId)
    const connection = clients.get(clientId)
    connection?.finish()
    return { ok: true, closed: Boolean(connection) }
  }

  function close() {
    for (const connection of [...connections]) {
      try {
        connection.finish()
      } catch (error) {
        console.warn('[Agy Bot] 关闭 SSE 连接失败', errorCode(error))
      }
    }
  }

  return Object.freeze({ subscribe, subscribeWorkbench, focus, closeClient, activeCount: () => connections.size, close })
}
