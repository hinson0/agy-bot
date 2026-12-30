import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { check, redactSecrets } from '../store/files.mjs'

/**
 * HostSessionPort 生产适配器：通过宿主注入的 agentapi 可执行文件向普通会话投递消息。
 * 契约：deliver({ targetId, title, message, env, signal? }) -> Promise<{ ok, status, reason }>
 * status ∈ 'awakened' | 'queued_offline' | 'delivery_unconfirmed'。
 * 本适配器不写 outbox，离线入队由调用方 sendToTarget 统一负责。
 */
export function createAgentApiHostSessionPort({ execFileFn = execFile } = {}) {
  check(typeof execFileFn === 'function', 'HostSessionPort 的 execFileFn 必须为函数')
  // 按形参数区分 Node 回调式 execFile 与测试注入的异步桩函数。
  const run = execFileFn === execFile || execFileFn.length >= 4 ? promisify(execFileFn) : execFileFn

  return Object.freeze({
    async deliver({ targetId, title, message, env = process.env, signal }) {
      const exe = env.ANTIGRAVITY_AGENTAPI_EXE
      if (!exe || !env.ANTIGRAVITY_LS_ADDRESS) {
        return {
          ok: false,
          status: 'queued_offline',
          reason: '当前环境未注入 agentapi，无法直接唤醒普通会话，消息已存入离线发件箱'
        }
      }
      // 宿主 SDK 注入语言服务器路径，需要 agentapi 子命令。独立 agentapi 则直接运行。
      const args = ['send-message', '--title', title, targetId, message]
      if (!/^agentapi(?:\.exe)?$/i.test(basename(exe))) args.unshift('agentapi')
      let raw
      try {
        const hostEnv = { ...env }
        delete hostEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN
        const result = await run(exe, args, {
          env: hostEnv, shell: false, windowsHide: true, timeout: 10000, encoding: 'utf8', signal
        })
        raw = result?.stdout ?? result
      } catch (error) {
        console.warn('[Agy Bot] 宿主会话投递执行失败', redactSecrets(JSON.stringify({
          targetId, code: error?.code ?? error?.name ?? 'Error', killed: Boolean(error?.killed)
        })))
        return {
          ok: false,
          status: 'queued_offline',
          reason: '无法确认宿主投递结果，消息已存入离线发件箱，请核实后再重发'
        }
      }
      let response = raw
      if (typeof raw === 'string' && raw.trim()) {
        try {
          response = JSON.parse(raw)
        } catch (error) {
          console.warn('[Agy Bot] 宿主会话投递回执解析失败', redactSecrets(JSON.stringify({
            targetId, code: error?.name ?? 'SyntaxError'
          })))
          return {
            ok: false,
            status: 'delivery_unconfirmed',
            reason: '宿主已正常退出但回执无法解析，未重复入队，请核实送达情况'
          }
        }
      }
      if (response?.error || response?.ok === false || response?.success === false) {
        console.warn('[Agy Bot] 宿主拒绝会话投递', redactSecrets(JSON.stringify({ targetId })))
        return {
          ok: false,
          status: 'queued_offline',
          reason: '宿主拒绝投递，消息已存入离线发件箱'
        }
      }
      return { ok: true, status: 'awakened', reason: '已唤醒目标会话' }
    }
  })
}
