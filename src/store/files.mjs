import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export function getDataDir(env = process.env) {
  const custom = env.PLUGIN_DATA?.trim()
  if (custom) {
    return basename(dirname(custom)) === 'plugin_data' && basename(custom) !== 'agy-bot'
      ? join(dirname(custom), 'agy-bot')
      : custom
  }
  const appData = env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(homedir(), '.gemini', 'antigravity')
  return join(appData, 'plugin_data', 'agy-bot')
}

export function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status })
}

export function slug(value) {
  check(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value), '标识只允许小写字母、数字、短横线和下划线，须以字母或数字开头，最长 64 位')
  return value
}

export function string(value, required = false) {
  check(typeof value === 'string' && (!required || value.trim()), '请填写有效文本')
  return value
}

export function redactSecrets(text) {
  return string(text)
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)[ \t]+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/(["']?\b[\w-]{0,80}(?:api[ _-]?key|token|secret(?:[_-]?key)?|password|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ya29\.)[\w.-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]')
}

export function errorCode(error) {
  return redactSecrets(String(error?.code ?? error?.status ?? error?.name ?? 'Error')).replace(/[\r\n]/g, ' ').slice(0, 80)
}

// lstat 只检查路径的最后一段。调用方须分别检查每一级可编辑的父目录。
export function exists(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  check(!stat?.isSymbolicLink(), '不支持符号链接')
  return Boolean(stat)
}

export function directory(path) {
  if (!exists(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

export function read(path) {
  check(exists(path), '文件不存在', 404)
  return readFileSync(path, 'utf8')
}

export function save(path, value, mode = 0o600) {
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp')
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, value)
      fchmodSync(fd, mode)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不能覆盖写入错误 */ }
  }
}

export function saveJson(path, value, maxBytes = Infinity) {
  const raw = JSON.stringify(value, null, 2)
  check(redactSecrets(raw) === raw, '配置中疑似包含凭据，请移除后保存')
  check(Buffer.byteLength(raw) + 1 <= maxBytes, '格式化后的配置超过文件大小限制', 413)
  save(path, raw + '\n')
}

export function folders(path) {
  return readdirSync(path, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name).sort()
}
