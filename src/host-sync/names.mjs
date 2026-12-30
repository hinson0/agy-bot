import { createHash, randomUUID } from 'node:crypto'
import { redactSecrets, slug } from '../store/files.mjs'
import { MASCOT_IDS, MASCOT_SET, mascotSvgShapes } from '../mascots.mjs'

export const companionMarker = '<!-- agy-bot:companion -->'

const PALETTE = ['#38bdf8', '#34d399', '#a78bfa', '#fbbf24', '#fb7185', '#94a3b8']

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

export function companionLogoSvg(bot) {
  const idx = hashId(bot?.id || bot?.name)
  const mascot = MASCOT_SET.has(bot?.mascot) ? bot.mascot : MASCOT_IDS[idx % MASCOT_IDS.length]
  const color = /^#[0-9a-fA-F]{6}$/.test(bot?.color || '') ? bot.color.toLowerCase() : PALETTE[idx % PALETTE.length]
  const title = escapeXml(Array.from(redactSecrets(String(bot?.name ?? 'Agy Bot')).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, 48).join(''))
  const shapes = mascotSvgShapes(mascot)
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 24 24" fill="none">',
    '  ' + companionMarker,
    '  <title>' + title + '</title>',
    '  <rect x="2" y="2" width="20" height="20" rx="5.5" fill="#111827"/>',
    '  <rect x="2.6" y="2.6" width="18.8" height="18.8" rx="4.9" fill="' + color + '" fill-opacity="0.18" stroke="' + color + '" stroke-width="1.3" stroke-opacity="0.78"/>',
    '  <g transform="translate(1.8 1.8) scale(0.85)" style="color:' + color + '">',
    ...shapes.map(line => '    ' + line),
    '  </g>',
    '</svg>',
    ''
  ].join('\n')
}
