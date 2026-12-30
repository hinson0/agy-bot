import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { check, errorCode, redactSecrets, slug, string } from './files.mjs'

const maxDepth = 24
const maxEntries = 512
export const maxFileBytes = 512 * 1024
const excluded = new Set(['.git', '.hg', '.svn', 'node_modules', '.ssh', '.gnupg', '.aws', '.ds_store'])

function allowed(name) {
  return name && name !== '.' && name !== '..' && !/[\\:\x00-\x1f]/.test(name) &&
    !excluded.has(name.toLowerCase()) && !/(?:^\.env(?:\.|$)|^\.~|\.(?:lock|tmp|swp)$|~$)/i.test(name) &&
    redactSecrets(name) === name
}

function inspect(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  check(stat, '文件或目录不存在', 404)
  check(!stat.isSymbolicLink(), '不允许访问符号链接', 403)
  return stat
}

// 根目录也可能经过软链接，不能只检查用户传入的相对路径。
function directoryRoot(path) {
  check(isAbsolute(path) && !path.includes('\0') && !path.split(sep).includes('..'), '挂载目录无效', 403)
  const base = parse(path).root
  let current = base
  for (const name of path.slice(base.length).split(sep).filter(Boolean)) {
    current = join(current, name)
    check(inspect(current).isDirectory(), '挂载路径不是目录', 403)
  }
  return realpathSync.native(current)
}

function inside(parent, path) {
  const rel = relative(parent, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function rootsFor(store, id) {
  const home = directoryRoot(join(resolve(store.root), slug(id)))
  const data = dirname(dirname(home))
  // 读取挂载配置前同样检查节点类型和大小，避免在路径校验前读入超大文件或管道。
  validateFile(inspect(join(home, 'bot.json')))
  const { defaultCwd } = store.getBot(id)
  function workspace() {
    check(defaultCwd.trim(), '未挂载外部工作目录', 404)
    const path = directoryRoot(defaultCwd)
    check(path !== parse(path).root && path !== homedir() && !inside(data, path) && !inside(path, data),
      '外部工作目录不能覆盖系统根、用户主目录或分身数据目录', 403)
    return path
  }
  return { home, workspace }
}

function locate(roots, root, path) {
  check(root === 'home' || root === 'workspace', '目录根无效')
  const parts = string(path) === '' ? [] : path.split('/')
  check(parts.length <= maxDepth && parts.every(allowed), '文件路径无效或已受保护', 403)
  let target = root === 'home' ? roots.home : roots.workspace()
  let stat = inspect(target)
  for (const name of parts) {
    check(stat.isDirectory(), '父路径不是目录')
    target = join(target, name)
    stat = inspect(target)
  }
  return { target, stat, depth: parts.length }
}

function children(roots, root, path) {
  const { target, stat, depth } = locate(roots, root, path)
  check(stat.isDirectory(), '请选择文件夹')
  const result = { root, path, children: [], truncated: depth >= maxDepth }
  if (result.truncated) return result
  const dir = opendirSync(target)
  try {
    let scanned = 0
    for (let entry; (entry = dir.readSync());) {
      if (++scanned > maxEntries * 2 || result.children.length >= maxEntries) {
        result.truncated = true
        break
      }
      const { name } = entry
      if (!allowed(name)) continue
      const child = lstatSync(join(target, name), { throwIfNoEntry: false })
      if (!child || !(child.isDirectory() || (child.isFile() && child.nlink === 1))) continue
      result.children.push({ name, path: path ? path + '/' + name : name, type: child.isDirectory() ? 'directory' : 'file' })
    }
  } finally {
    dir.closeSync()
  }
  result.children.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name, 'zh-CN'))
  return result
}

export function listBotFiles(store, id, root, path = '') {
  const roots = rootsFor(store, id)
  if (root !== undefined) return children(roots, root, path)
  check(!path, '请指定目录根')
  const result = { roots: [children(roots, 'home', '')] }
  try {
    result.roots.push(children(roots, 'workspace', ''))
  } catch (error) {
    if (!error.status) console.warn('[Agy Bot] 读取外部工作目录失败', id, errorCode(error))
    result.workspaceError = error.status ? error.message : '外部工作目录不可用'
  }
  return result
}

export function validateRevision(revision) {
  check(revision === undefined || typeof revision === 'string', '请提供有效文件版本')
}

export function validateText(content) {
  string(content)
  check(Buffer.byteLength(content) <= maxFileBytes, '文件超过 512 KB', 413)
  check(content.isWellFormed() && !/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/.test(content),
    '仅支持 UTF-8 文本，不支持二进制文件', 415)
}

function validateFile(stat) {
  check(stat.isFile() && stat.nlink === 1, '仅支持无硬链接的普通文件', 403)
  check(stat.size <= maxFileBytes, '文件超过 512 KB', 413)
}

export function readText(target, stat = inspect(target)) {
  validateFile(stat)
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd)
    validateFile(current)
    check(current.dev === stat.dev && current.ino === stat.ino, '文件已变更，请重新打开', 409)
    const buffer = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size)
      if (!n) break
      size += n
    }
    check(size === stat.size, '文件已变更，请重新打开', 409)
    let content
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size))
    } catch {
      check(false, '无法读取二进制文件或非 UTF-8 文本', 415)
    }
    validateText(content)
    check(redactSecrets(content) === content, '文件疑似包含凭据，无法在工作台打开', 403)
    return content
  } finally {
    closeSync(fd)
  }
}

export function openBotFile(store, id, root, path) {
  const roots = rootsFor(store, id)
  const { target, stat } = locate(roots, root, string(path, true))
  // 大小写不敏感的文件系统上也只接受实际路径，避免以别名绕过配置校验。
  const canonical = realpathSync.native(target)
  check(canonical.normalize() === target.normalize(), '请使用文件树中的实际路径', 403)
  const content = readText(target, stat)
  const revision = createHash('sha256').update(JSON.stringify([target, stat.dev, stat.ino, content])).digest('hex')
  return { target, mode: stat.mode & 0o777, content, revision }
}
