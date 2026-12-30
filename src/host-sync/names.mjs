import { createHash, randomUUID } from 'node:crypto'
import { redactSecrets, slug } from '../store/files.mjs'

export const companionMarker = '<!-- agy-bot:companion -->'

const PALETTE = ['#38bdf8', '#34d399', '#a78bfa', '#fbbf24', '#fb7185', '#94a3b8']
const MASCOTS = ['visor', 'radar', 'owl', 'prism', 'core', 'bolt']
const MASCOT_SVG = {
  visor: [
    '<rect x="5.5" y="8" width="13" height="8.5" rx="3.5" stroke="currentColor" stroke-width="1.7"/>',
    '<rect x="8.8" y="10.9" width="2" height="2.8" rx="1" fill="currentColor"/>',
    '<rect x="13.2" y="10.9" width="2" height="2.8" rx="1" fill="currentColor"/>',
    '<path d="M12 5v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
  ],
  radar: [
    '<circle cx="12" cy="12" r="7" stroke="currentColor" stroke-width="1.5" opacity="0.58"/>',
    '<circle cx="12" cy="12" r="3.4" stroke="currentColor" stroke-width="1.5"/>',
    '<path d="M12 12 17.5 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    '<circle cx="12" cy="12" r="1.4" fill="currentColor"/>'
  ],
  owl: [
    '<path d="M6.8 9.5a5.2 5.2 0 0 1 10.4 0v5.3a3 3 0 0 1-3 3H9.8a3 3 0 0 1-3-3V9.5Z" stroke="currentColor" stroke-width="1.6"/>',
    '<circle cx="9.7" cy="11.3" r="1.5" fill="currentColor"/>',
    '<circle cx="14.3" cy="11.3" r="1.5" fill="currentColor"/>',
    '<path d="m10.8 14.3 1.2 1.1 1.2-1.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
  ],
  prism: [
    '<path d="M12 5 18.8 17.5H5.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
    '<path d="M12 5v12.5" stroke="currentColor" stroke-width="1.3" opacity="0.62"/>'
  ],
  core: [
    '<circle cx="12" cy="12" r="6" stroke="currentColor" stroke-width="1.4" opacity="0.55"/>',
    '<path d="M12 5.5 13.8 10.2 18.5 12 13.8 13.8 12 18.5 10.2 13.8 5.5 12 10.2 10.2Z" fill="currentColor"/>'
  ],
  bolt: [
    '<path d="M13.2 4.5 6.8 13h4.5l-.8 6.5 6.7-8.5h-4.6l.6-6.5Z" fill="currentColor"/>'
  ]
}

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
  const mascot = MASCOTS.includes(bot?.mascot) ? bot.mascot : MASCOTS[idx % MASCOTS.length]
  const color = /^#[0-9a-fA-F]{6}$/.test(bot?.color || '') ? bot.color.toLowerCase() : PALETTE[idx % PALETTE.length]
  const title = escapeXml(Array.from(redactSecrets(String(bot?.name ?? 'Agy Bot')).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, 48).join(''))
  const shapes = MASCOT_SVG[mascot] || MASCOT_SVG.visor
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
