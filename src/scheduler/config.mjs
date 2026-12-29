import { check, string, slug } from '../store/files.mjs'
import { parseCron } from './cron.mjs'

export function webhookURL(value, { allowLoopbackWebhook = false } = {}) {
  if (!value) return ''
  const url = URL.parse(value)
  check(/^https?:\/\//i.test(value) && url && !url.username && !url.password &&
    !/[\s\\]/.test(value) && !/^https?:\/\/[^/?#]*@/i.test(value),
  'Webhook 仅支持不含用户凭据的 HTTP 或 HTTPS 地址')
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const localTest = allowLoopbackWebhook && url.protocol === 'http:' && host === '127.0.0.1' && Number(url.port) >= 1024
  const restricted = /^(?:0\.|127\.|169\.254\.|\[::(?:1|ffff:.*)?\]|\[fe[89ab])/i.test(host) ||
    /(^|\.)localhost$/.test(host) || ['metadata.google.internal', 'metadata.goog', '100.100.100.200', '[fd00:ec2::254]'].includes(host)
  check(!restricted || localTest, 'Webhook 不允许回环、链路本地或云元数据地址')
  return value
}

// 支持带引号的参数，不展开变量、管道、重定向或命令替换。
export function commandArgs(command) {
  const args = []
  let token = ''
  let quote = ''
  let started = false
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = ''
      else token += char
    } else if (char === '"' || char === "'") {
      started = true
      quote = char
    } else if (/\s/.test(char)) {
      if (started) args.push(token)
      token = ''
      started = false
    } else {
      token += char
      started = true
    }
  }
  if (started) args.push(token)
  check(!quote && args[0] && !command.includes('\0'), '请检查前置命令和引号是否完整')
  return args
}

export function precheckConfig(value) {
  const config = typeof value === 'string' ? { command: value } : value ?? {}
  check(typeof config === 'object' && !Array.isArray(config), '前置检查配置无效')
  const command = string(config.command ?? '').trim()
  const triggerOn = config.triggerOn ?? 'stdout_changed'
  const timeoutMs = config.timeoutMs ?? 15000
  check(['stdout_changed', 'exit_nonzero'].includes(triggerOn), '前置检查触发条件无效')
  check(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000, '检查超时须为 1 到 60000 毫秒')
  if (command) commandArgs(command)
  return { command, triggerOn, timeoutMs }
}

export function validatePlan(item, options) {
  const cron = string(item.cron, true).trim()
  const { timezone } = parseCron(cron, string(item.timezone ?? item.CRON_TZ ?? 'Asia/Shanghai', true))
  const precheck = precheckConfig(item.precheck)
  return {
    name: string(item.name, true).trim(), cron, timezone,
    // 旧版字符串保持原样读写，执行时按 stdout_changed 解释。
    precheck: typeof item.precheck === 'string' ? item.precheck : precheck,
    skill: item.skill ? slug(item.skill) : '', prompt: string(item.prompt ?? ''),
    webhookUrl: webhookURL(string(item.webhookUrl ?? '').trim(), options)
  }
}
