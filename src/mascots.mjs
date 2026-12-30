import { readFileSync } from 'node:fs'

const RAW = readFileSync(new URL('./mascots.json', import.meta.url), 'utf8')
const CATALOG = JSON.parse(RAW)

export const MASCOT_CATEGORIES = Object.freeze(CATALOG.categories)
export const MASCOTS = Object.freeze(CATALOG.mascots)
export const MASCOT_IDS = Object.freeze(MASCOTS.map(item => item.id))
export const MASCOT_SET = new Set(MASCOT_IDS)
export const MASCOT_MAP = new Map(MASCOTS.map(item => [item.id, item]))
export const MASCOTS_SCRIPT = 'window.AGY_BOT_MASCOTS = ' + RAW.trim() + ';\n'

function escapeXmlAttr(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

export function mascotSvgShapes(id) {
  const item = MASCOT_MAP.get(id) || MASCOT_MAP.get('visor') || MASCOTS[0]
  return item.shapes.map(([tag, attrs]) => {
    const pairs = Object.entries(attrs)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`)
      .join(' ')
    return `<${tag} ${pairs}/>`
  })
}
