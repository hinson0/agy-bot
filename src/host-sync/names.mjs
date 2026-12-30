import { createHash, randomUUID } from 'node:crypto'
import { redactSecrets, slug } from '../store/files.mjs'
import { MASCOT_IDS, MASCOT_SET, mascotSvgShapes } from '../mascots.mjs'

export const companionMarker = '<!-- agy-bot:companion -->'

function hashId(value) {
  let hash = 0
  const text = String(value || '')
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0
  return Math.abs(hash)
}

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

export function autoBotId(name) {
  const ascii = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '')
  const suffix = randomUUID().replace(/-/g, '').slice(0, 6)
  return (ascii || 'bot') + '-' + suffix
}

export function companionPluginName(botId) {
  const id = slug(botId)
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 48) return 'agy-bot-' + id
  const base = id.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/g, '') || 'bot'
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 8)
  return 'agy-bot-' + base + '-' + digest
}

function ruleStem(bot) {
  const cleaned = Array.from(
    redactSecrets(String(bot.name ?? ''))
      .normalize('NFC')
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
  ).slice(0, 40).join('').replace(/[-_]+$/g, '')
  return cleaned || slug(bot.id)
}

export function ruleFileNames(bots) {
  const sorted = [...bots].sort((a, b) => a.id.localeCompare(b.id))
  const stems = new Map()
  const counts = new Map()
  for (const bot of sorted) {
    const stem = ruleStem(bot)
    const key = stem.toLowerCase()
    stems.set(bot.id, stem)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const taken = new Set()
  const names = new Map()
  for (const bot of sorted) {
    const stem = stems.get(bot.id)
    const unique = counts.get(stem.toLowerCase()) === 1
    let candidate = unique ? 'bot-' + stem + '.md' : 'bot-' + stem + '-' + slug(bot.id).slice(0, 16) + '.md'
    if (taken.has(candidate.toLowerCase())) candidate = 'bot-' + stem + '-' + slug(bot.id) + '.md'
    taken.add(candidate.toLowerCase())
    names.set(bot.id, candidate)
  }
  return names
}

function botMascot(bot) {
  if (MASCOT_SET.has(bot?.mascot)) return bot.mascot
  const key = bot?.id || bot?.name
  return key ? MASCOT_IDS[hashId(key) % MASCOT_IDS.length] : 'visor'
}

export function companionLogoSvg(bot) {
  const mascot = botMascot(bot)
  const title = escapeXml(Array.from(redactSecrets(String(bot?.name ?? 'Agy Bot')).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, 48).join(''))
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">',
    '  ' + companionMarker,
    '  <title>' + title + '</title>',
    '  <defs>',
    '    <linearGradient id="sky" x1="9" y1="3" x2="53" y2="62" gradientUnits="userSpaceOnUse">',
    '      <stop stop-color="#8077ff"/>',
    '      <stop offset="1" stop-color="#4538c8"/>',
    '    </linearGradient>',
    '  </defs>',
    '  <rect x="1" y="1" width="62" height="62" rx="18" fill="url(#sky)"/>',
    ...mascotSvgShapes(mascot).map(line => '  ' + line),
    '</svg>',
    ''
  ].join('\n')
}
