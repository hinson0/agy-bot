import { redactSecrets } from '../store/files.mjs'

function writeFrame(res, event, onFailure) {
  if (res.destroyed || res.writableEnded) return
  if (res.writableLength > 1024 * 1024) {
    onFailure()
    res.destroy()
    return
  }
  try {
    res.write(event ? 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n' : ': keep-alive\n\n')
  } catch (error) {
    console.warn('[Agy Bot] SSE 帧写入失败', redactSecrets(String(error?.code ?? error?.name ?? 'Error')))
    onFailure()
    if (!res.destroyed) res.destroy()
  }
}

/**
 * 薄 SSE 传输适配器：只依赖 Workbench.subscribe，
 * 负责响应头、同步重连快照帧、事件编码、15 秒保活心跳、1MB 背压断流与连接清理。
 */
export function createSseAdapter(workbench) {
  const connections = new Set()

  function subscribe(botId, res) {
    let heartbeat
    let cleaned = false
    let unsubscribe = () => {}

    function cleanup() {
      if (cleaned) return
      cleaned = true
      clearInterval(heartbeat)
      connections.delete(closeConnection)
      unsubscribe()
    }

    function closeConnection() {
      cleanup()
      if (!res.destroyed && !res.writableEnded) res.end()
    }

    // 先向 Workbench 注册订阅再发响应头，确保 404/503 在发头前抛错返回标准 JSON。
    const sub = workbench.subscribe(botId, event => writeFrame(res, event, cleanup), {
      onClose: closeConnection
    })
    unsubscribe = sub.unsubscribe
    connections.add(closeConnection)

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive'
      })
      heartbeat = setInterval(() => writeFrame(res, undefined, cleanup), 15000)
      heartbeat.unref?.()
      res.once('close', cleanup)
      res.on('error', cleanup)

      const { snapshot } = sub
      // 断线重连或切回分身时，以服务端状态恢复输出，不重复启动回合。
      writeFrame(res, {
        type: 'status',
        botId,
        status: snapshot.status,
        runId: snapshot.runId,
        userMessage: snapshot.userMessage,
        partial: snapshot.partial,
        activity: snapshot.activity,
        startedAt: snapshot.startedAt,
        messages: snapshot.messages,
        queue: snapshot.queue,
        tidyUpStatus: snapshot.tidyUpStatus,
        update: snapshot.update,
        botStates: snapshot.botStates,
        error: snapshot.lastError
      }, cleanup)
    } catch (error) {
      cleanup()
      throw error
    }
  }

  function close() {
    for (const closeConnection of [...connections]) closeConnection()
  }

  return Object.freeze({ subscribe, close })
}
