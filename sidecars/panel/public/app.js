'use strict'

const $ = selector => document.querySelector(selector)
const all = selector => document.querySelectorAll(selector)
const colorSchemeQuery = window.matchMedia?.('(prefers-color-scheme: dark)')

function syncTheme() {
  const root = document.documentElement
  const hostBg = getComputedStyle(root).getPropertyValue('--background')?.trim() || ''
  if (hostBg) {
    const probe = document.createElement('span')
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)'
    root.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    const nums = (color.match(/[\d.]+/g) || []).map(Number)
    if (nums.length >= 3) {
      const scale = color.startsWith('color(') ? 1 : 255
      const [r, g, b] = nums.slice(0, 3).map(v => v / scale)
      const theme = (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.5 ? 'dark' : 'light'
      if (root.dataset.theme !== theme) root.dataset.theme = theme
      return
    }
  }
  const fallback = colorSchemeQuery?.matches ? 'dark' : 'light'
  if (root.dataset.theme !== fallback) root.dataset.theme = fallback
}

syncTheme()
if (typeof MutationObserver === 'function') {
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true, attributeFilter: ['style']
  })
}
colorSchemeQuery?.addEventListener?.('change', syncTheme)

// 安全构造 DOM 与矢量图标

const SVG_NS = 'http://www.w3.org/2000/svg'

function el(tag, props, ...children) {
  const node = document.createElement(tag)
  if (props && typeof props === 'object' && !(props instanceof Node)) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key === 'style') node.style.cssText = value
      else if (key === 'dataset' && typeof value === 'object') {
        for (const [dk, dv] of Object.entries(value)) {
          if (dv !== undefined) node.dataset[dk] = String(dv)
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2), value)
      } else if (value === true) {
        node.setAttribute(key, '')
      } else {
        node.setAttribute(key, String(value))
      }
    }
  } else if (props !== undefined && props !== null && props !== false) {
    children.unshift(props)
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value))
  }
  for (const child of children) if (child) node.append(child)
  return node
}

const ICON_PATHS = {
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'm20 20-3.6-3.6' }]],
  sidebar: [['rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }], ['path', { d: 'M9 4v16' }]],
  panelRight: [['rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }], ['path', { d: 'M15 4v16' }]],
  close: [['path', { d: 'M18 6 6 18M6 6l12 12' }]],
  chevDown: [['path', { d: 'm6 9 6 6 6-6' }]],
  chevRight: [['path', { d: 'm9 18 6-6-6-6' }]],
  send: [['path', { d: 'M12 19V5M6 11l6-6 6 6' }]],
  stop: [['rect', { x: 6.5, y: 6.5, width: 11, height: 11, rx: 2, fill: 'currentColor', stroke: 'none' }]],
  at: [['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8' }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M5 20a7 7 0 0 1 14 0' }]],
  skill: [['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z' }]],
  shield: [['path', { d: 'M12 3 5 6v6c0 4.5 3 8 7 9 4-1 7-4.5 7-9V6l-7-3Z' }]],
  cpu: [
    ['rect', { x: 5, y: 5, width: 14, height: 14, rx: 2 }],
    ['rect', { x: 9, y: 9, width: 6, height: 6 }],
    ['path', { d: 'M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3' }]
  ],
  copy: [['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]],
  check: [['path', { d: 'm5 12 4.5 4.5L19 7' }]],
  update: [
    ['path', { d: 'M12 3v11' }],
    ['path', { d: 'm7.5 9.5 4.5 4.5 4.5-4.5' }],
    ['path', { d: 'M4 17.5v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1' }]
  ],
  trash: [['path', { d: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3' }]],
  play: [['path', { d: 'M7 5v14l11-7-11-7Z', fill: 'currentColor', stroke: 'none' }]],
  spark: [['path', { d: 'M12 3.5 13.7 9.8 20 11.5 13.7 13.2 12 19.5 10.3 13.2 4 11.5 10.3 9.8Z' }]],
  shuffle: [['path', { d: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5' }]],
  step: [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M12 3v3M12 18v3M3 12h3M18 12h3' }]]
}

function svgIcon(name, size = 14) {
  const shapes = (ICON_PATHS[name] || []).map(([tag, attrs]) => svgEl(tag, attrs))
  return svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.7,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true'
  }, ...shapes)
}

const PALETTE = [
  { id: 'sky', label: '天青', hex: '#38bdf8' },
  { id: 'emerald', label: '翠绿', hex: '#34d399' },
  { id: 'violet', label: '紫罗兰', hex: '#a78bfa' },
  { id: 'amber', label: '琥珀', hex: '#fbbf24' },
  { id: 'rose', label: '玫红', hex: '#fb7185' },
  { id: 'slate', label: '石墨', hex: '#94a3b8' },
  { id: 'cyan', label: '湖蓝', hex: '#22d3ee' },
  { id: 'indigo', label: '靛蓝', hex: '#818cf8' },
  { id: 'orange', label: '暖橙', hex: '#fb923c' },
  { id: 'teal', label: '青碧', hex: '#2dd4bf' }
]
const FALLBACK_MASCOTS = {
  categories: [{ id: 'bot', label: '机械' }],
  mascots: [
    {
      id: 'visor',
      label: '双眸',
      category: 'bot',
      keywords: 'robot visor',
      shapes: [
        ['rect', { x: 5.5, y: 8, width: 13, height: 8.5, rx: 3.5, stroke: 'currentColor', 'stroke-width': 1.7 }],
        ['rect', { x: 8.8, y: 10.9, width: 2, height: 2.8, rx: 1, fill: 'currentColor' }],
        ['rect', { x: 13.2, y: 10.9, width: 2, height: 2.8, rx: 1, fill: 'currentColor' }],
        ['path', { d: 'M12 5v3', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }]
      ]
    }
  ]
}
const MASCOT_CATALOG = Array.isArray(window.AGY_BOT_MASCOTS?.mascots) && window.AGY_BOT_MASCOTS.mascots.length
  ? window.AGY_BOT_MASCOTS
  : FALLBACK_MASCOTS
const MASCOT_CATEGORIES = MASCOT_CATALOG.categories || []
const MASCOTS = MASCOT_CATALOG.mascots
const MASCOT_MAP = new Map(MASCOTS.map(item => [item.id, item]))
const MASCOT_CATEGORY_LABEL = new Map(MASCOT_CATEGORIES.map(item => [item.id, item.label]))
const TEMPLATES = [
  { id: 'blank', name: '空白分身', role: '', mascot: 'visor', color: '#94a3b8', engine: 'agy', soul: '' },
  { id: 'news', name: 'AI 情报官', role: '每日汇总大模型与开源动态', mascot: 'radar', color: '#38bdf8', engine: 'agy', soul: '先给一句话结论，再列 3 条可验证信源要点；不编造时间或链接，不把普通对话当作实施计划。' },
  { id: 'ci', name: '构建巡检员', role: '检查构建失败与测试结果', mascot: 'owl', color: '#34d399', engine: 'agy', soul: '只读检查；先说通过/失败状态，再附失败步骤和关键日志摘录。' },
  { id: 'review', name: 'PR 审查搭档', role: '审查变更风险与边界条件', mascot: 'prism', color: '#a78bfa', engine: 'codex', soul: '先说关键问题与行号依据，不客套；重点看竞态、权限和错误处理。' }
]

function hashId(value) {
  let hash = 0
  const text = String(value || '')
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0
  return Math.abs(hash)
}

function botLook(target) {
  const idx = hashId(target?.id || target?.name)
  const mascot = MASCOT_MAP.has(target?.mascot) ? target.mascot : MASCOTS[idx % MASCOTS.length].id
  const color = /^#[0-9a-fA-F]{6}$/.test(target?.color || '') ? target.color : PALETTE[idx % PALETTE.length].hex
  return { mascot, color }
}

function createAvatar(target, size = 26) {
  const { mascot, color } = botLook(target)
  const radius = Math.max(6, Math.round(size * 0.28))
  const inner = Math.round(size * 0.72)
  const tile = el('span', {
    class: 'avatar-tile',
    style: 'width:' + size + 'px;height:' + size + 'px;border-radius:' + radius + 'px;' +
      'color:color-mix(in srgb,' + color + ' 88%,var(--ab-text));' +
      'background:color-mix(in srgb,' + color + ' 16%,var(--ab-card));' +
      'border:1px solid color-mix(in srgb,' + color + ' 34%,transparent);'
  })
  const entry = MASCOT_MAP.get(mascot) || MASCOT_MAP.get('visor') || MASCOTS[0]
  const shapes = entry.shapes.map(([tag, attrs]) => svgEl(tag, attrs))
  tile.append(svgEl('svg', { width: inner, height: inner, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' }, ...shapes))
  return tile
}

function createLookPicker({ mascot, color, compact = false, filterState, onSelect }) {
  const pickerState = filterState || { category: 'all', query: '', scrollTop: 0 }
  let currentMascot = MASCOT_MAP.has(mascot) ? mascot : MASCOTS[0].id
  let currentColor = /^#[0-9a-fA-F]{6}$/.test(color || '') ? color.toLowerCase() : PALETTE[0].hex
  const iconSize = compact ? 22 : 26

  const root = el('div', { class: 'icon-picker' + (compact ? ' compact' : '') })
  const countBadge = el('span', { class: 'icon-picker-meta' })
  const searchInput = el('input', {
    type: 'search',
    class: 'icon-picker-search',
    placeholder: compact ? '搜图标…' : '搜图标（虎鲸 / rocket）…',
    'aria-label': '搜索分身图标',
    value: pickerState.query
  })
  const randomBtn = el('button', {
    type: 'button',
    class: 'pill sm icon-random-btn',
    title: '随机挑一个图标',
    'aria-label': '随机挑一个图标'
  }, svgIcon('shuffle', 12), el('span', { text: '随机' }))

  const head = el('div', { class: 'icon-picker-head' },
    countBadge,
    el('div', { class: 'icon-picker-actions' }, searchInput, randomBtn)
  )

  const catRow = el('div', { class: 'icon-picker-cats', role: 'tablist', 'aria-label': '图标分类' })
  const grid = el('div', { class: 'mascot-grid' + (compact ? ' compact' : ''), role: 'listbox', 'aria-label': '选择分身图标' })
  const colorRow = el('div', { class: 'look-colors' })

  grid.addEventListener('scroll', () => { pickerState.scrollTop = grid.scrollTop })

  function matchingMascots() {
    const q = pickerState.query.trim().toLowerCase()
    return MASCOTS.filter(item => {
      if (pickerState.category !== 'all' && item.category !== pickerState.category) return false
      if (!q) return true
      const catLabel = MASCOT_CATEGORY_LABEL.get(item.category) || ''
      const hay = (item.label + ' ' + item.id + ' ' + (item.keywords || '') + ' ' + catLabel).toLowerCase()
      return hay.includes(q)
    })
  }

  function updateMeta(matchedCount) {
    const active = MASCOT_MAP.get(currentMascot)
    const activeLabel = active ? active.label : currentMascot
    countBadge.replaceChildren(
      el('span', { class: 'icon-picker-title', text: '图标 · ' + matchedCount + '/' + MASCOTS.length }),
      el('span', { class: 'icon-picker-current', text: activeLabel })
    )
  }

  function renderCats() {
    catRow.replaceChildren()
    const items = [{ id: 'all', label: '全部' }, ...MASCOT_CATEGORIES]
    for (const cat of items) {
      const active = pickerState.category === cat.id
      catRow.append(el('button', {
        type: 'button',
        role: 'tab',
        class: 'icon-cat-pill' + (active ? ' active' : ''),
        'aria-selected': String(active),
        onclick: () => {
          pickerState.category = cat.id
          pickerState.scrollTop = 0
          renderCats()
          renderGrid()
        }
      }, cat.label))
    }
  }

  function renderGrid() {
    const list = matchingMascots()
    updateMeta(list.length)
    grid.replaceChildren()
    if (!list.length) {
      grid.append(el('div', { class: 'icon-picker-empty', text: '没有找到匹配图标' }))
      return
    }
    for (const m of list) {
      const selected = currentMascot === m.id
      grid.append(el('button', {
        type: 'button',
        role: 'option',
        class: 'mascot-pick' + (selected ? ' active' : ''),
        dataset: { mascot: m.id },
        title: m.label + ' (' + m.id + ')',
        'aria-label': m.label,
        'aria-selected': String(selected),
        onclick: () => {
          currentMascot = m.id
          for (const node of grid.children) {
            const isSel = node.dataset?.mascot === currentMascot
            node.classList.toggle('active', isSel)
            node.setAttribute('aria-selected', String(isSel))
          }
          updateMeta(list.length)
          onSelect({ mascot: currentMascot, color: currentColor })
        }
      }, createAvatar({ id: m.id, mascot: m.id, color: currentColor }, iconSize)))
    }
    if (pickerState.scrollTop > 0) grid.scrollTop = pickerState.scrollTop
  }

  function renderColors() {
    colorRow.replaceChildren(el('span', { class: 'look-colors-label', text: '配色' }))
    const swatches = el('div', { class: 'look-swatches' })
    for (const c of PALETTE) {
      const active = currentColor === c.hex
      swatches.append(el('button', {
        type: 'button',
        class: 'color-swatch' + (active ? ' active' : ''),
        style: 'background:' + c.hex + ';',
        title: c.label,
        'aria-label': c.label,
        'aria-pressed': String(active),
        onclick: () => {
          currentColor = c.hex
          renderColors()
          renderGrid()
          onSelect({ mascot: currentMascot, color: currentColor })
        }
      }))
    }
    colorRow.append(swatches)
  }

  searchInput.addEventListener('input', e => {
    pickerState.query = e.target.value
    pickerState.scrollTop = 0
    renderGrid()
  })

  randomBtn.addEventListener('click', () => {
    const pool = matchingMascots()
    const source = pool.length > 1 ? pool : MASCOTS
    const candidates = source.filter(m => m.id !== currentMascot)
    const picked = candidates[Math.floor(Math.random() * candidates.length)] || source[0]
    if (!picked) return
    currentMascot = picked.id
    if (pickerState.category !== 'all' && picked.category !== pickerState.category) {
      pickerState.category = 'all'
      renderCats()
    }
    renderGrid()
    const targetBtn = grid.querySelector('[data-mascot="' + currentMascot + '"]')
    targetBtn?.scrollIntoView({ block: 'nearest' })
    onSelect({ mascot: currentMascot, color: currentColor })
  })

  renderCats()
  renderGrid()
  renderColors()
  root.append(head, catRow, grid, colorRow)
  return root
}

function botIndicators(item) {
  const indicators = []
  if (item.status === 'running') {
    indicators.push(el('span', { class: 'status-dot pulse', role: 'img', 'aria-label': '运行中', title: '运行中' }))
  }
  if (item.unreadCount > 0) {
    indicators.push(el('span', { class: 'unread-count', text: item.unreadCount, title: item.unreadCount + ' 条未读' }))
  }
  return indicators
}

// 鉴权、请求和页面状态

const csrf = $('meta[name=agy-bot-csrf]').content
const clientId = globalThis.crypto?.randomUUID?.() ??
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
const rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
  ? (window.__ANTIGRAVITY_SIDECAR_SEARCH__.startsWith('?') ? window.__ANTIGRAVITY_SIDECAR_SEARCH__ : '?' + window.__ANTIGRAVITY_SIDECAR_SEARCH__)
  : location.search
const token = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token || new URLSearchParams(rawSearch).get('token')
if (token && location.protocol === 'http:') {
  const url = new URL(location.href)
  url.searchParams.delete('token')
  history.replaceState(history.state, '', url)
}

const PERMISSIONS = [
  { id: 'read-only', label: '只读', desc: '仅检索与读取，不改文件' },
  { id: 'workspace-write', label: '工作区可写', desc: '可在当前目录读写代码' },
  { id: 'full-access', label: '完全访问', desc: '跳过命令审批（谨慎）' }
]
const CRON_PRESETS = [
  { label: '每小时', cron: '0 * * * *' },
  { label: '每天 09:00', cron: '0 9 * * *' },
  { label: '工作日 09:30', cron: '30 9 * * 1-5' },
  { label: '自定义', cron: '' }
]

const toastNode = $('#toast')
let toastTimer
let state
let bot
let generation = 0
let engines
let engineError = ''
let source
let closingStream
let running
let saving = false
let connected = false
let drawerOpen = false
let railOpen = true
let lookPickerOpen = false
let activePopover = null
let currentSkillsCount = 0
let schedules = []
const planRows = new Map()
const turnTraces = new Map()
let pendingTrace = null
let updateState = null
let updateConfirmState = null
let updateReloadTimer = null

function notify(text) {
  clearTimeout(toastTimer)
  const container = $('dialog[open]') || document.body
  container.append(toastNode)
  toastNode.textContent = text
  toastNode.hidden = false
  toastTimer = setTimeout(() => { toastNode.hidden = true }, 2600)
}

function requestApi(path, method = 'GET', data, { signal, keepalive } = {}) {
  const headers = { 'X-Agy-Bot-Csrf': csrf, 'Content-Type': 'application/json' }
  if (token) headers['X-Sidecar-Token'] = token
  const request = window.sidecar?.fetch || window.fetch.bind(window)
  return request('/api' + path, {
    method, headers, credentials: 'same-origin', body: JSON.stringify(data), signal, keepalive
  })
}

function updateAlertStrip() {
  const hasSync = !$('#syncWarning').hidden && $('#syncWarning').textContent
  const hasDiag = !$('#diagnostic').hidden && $('#diagnostic').textContent
  $('#alertStrip').hidden = !hasSync && !hasDiag
}

async function api(path, method, data) {
  const response = await requestApi(path, method, data)
  let result
  try { result = await response.json() } catch {
    throw new Error('工作台返回了无效响应（HTTP ' + response.status + '）')
  }
  if (!response.ok) {
    throw Object.assign(new Error(result?.error || '请求失败（HTTP ' + response.status + '）'), {
      status: response.status, code: result?.code, payload: result
    })
  }
  const sync = path === '/sync-host' ? result : result?.sync
  if (sync) {
    const warning = $('#syncWarning')
    warning.hidden = sync.ok
    warning.textContent = sync.ok ? '' : '宿主同步失败：' + (sync.errors?.[0] || '请检查插件目录权限。')
    updateAlertStrip()
    if (!sync.ok) notify(warning.textContent)
  }
  return result
}

function on(node, event, action) {
  node.addEventListener(event, async e => {
    if (event === 'submit') e.preventDefault()
    if (node.dataset.busy) return
    const lock = event === 'submit' || event === 'click'
    if (lock) node.dataset.busy = 'true'
    try {
      await action(e)
    } catch (error) {
      notify(error.message)
    } finally {
      delete node.dataset.busy
    }
  })
}

function submit(selector, action) {
  const form = $(selector)
  on(form, 'submit', () => action(Object.fromEntries(new FormData(form)), form))
}

function botApi(path, method, data) {
  return api('/bots/' + bot.id + path, method, data)
}

// 初始化静态图标

$('#railNewBtn').append(svgIcon('plus', 15))
$('#compactSwitcherBtn').append(svgIcon('search', 14))
$('#compactNewBtn').append(svgIcon('plus', 15))
$('.search-icon').append(svgIcon('search', 13))
$('#profileBtn').append(svgIcon('user', 14), el('span', { text: '全局用户档案' }))
$('#compactProfileBtn').append(svgIcon('user', 15))
$('#compactUpdateBtn').append(svgIcon('update', 15))
$('#toggleRailBtn').append(svgIcon('sidebar', 15))
$('#toggleDrawerBtn').append(svgIcon('panelRight', 15))
$('#closeDrawerBtn').append(svgIcon('close', 15))
$('#atTriggerBtn').append(svgIcon('at', 12), el('span', { text: '引用' }))
$('#send').append(svgIcon('send', 14))
$('#stop').append(svgIcon('stop', 11))
$('#deleteBot').append(svgIcon('trash', 14), el('span', { text: '删除分身…' }))
for (const btn of all('.dlg-head .icon-btn.cancel')) btn.append(svgIcon('close', 15))

function renderSkillsQuickBadge() {
  const btn = $('#skillsQuickBtn')
  btn.replaceChildren(svgIcon('skill', 12), el('span', { class: 'tabular', text: '技能 ' + currentSkillsCount }))
}
renderSkillsQuickBadge()

// 弹窗与点击外部关闭

for (const dialog of all('dialog[closedby="any"]')) {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return
      const rect = dialog.getBoundingClientRect()
      const inside = rect.top <= event.clientY && event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX && event.clientX <= rect.left + rect.width
      if (!inside) dialog.close()
    })
  }
}
for (const button of all('.cancel')) button.onclick = () => button.closest('dialog').close()

function addField(parent, title, name, value = '', type = 'text', required = false) {
  const label = el('label', { class: type === 'checkbox' ? 'inline-check' : '' })
  if (type === 'checkbox') {
    const input = el('input', { type: 'checkbox', name, checked: Boolean(value), required })
    label.append(input, el('span', { text: title }))
    parent.append(label)
    return input
  }
  label.append(el('span', { class: 'field-label', text: title }))
  const input = type === 'textarea'
    ? el('textarea', { class: 'textarea', name, rows: 6, required })
    : el('input', { class: 'input', type, name, required })
  input.value = value ?? ''
  label.append(input)
  parent.append(label)
  return input
}

let saveEditor
function edit(title, render, save) {
  $('#editorTitle').textContent = title
  $('#fields').replaceChildren()
  render($('#fields'))
  saveEditor = save
  $('#editor').showModal()
}
submit('#editorForm', async data => {
  await saveEditor(data)
  $('#editor').close()
  notify('已保存')
})

const confirmBox = $('#confirm')
const consent = $('#confirmConsent')
let destroy
function confirmDelete(title, warning, action) {
  destroy = action
  $('#confirmTitle').textContent = title
  $('#warning').textContent = warning
  consent.checked = false
  $('#destroy').disabled = true
  confirmBox.showModal()
  $('#confirm .cancel').focus()
}
consent.onchange = () => { $('#destroy').disabled = !consent.checked }
on($('#destroy'), 'click', async () => {
  if (!consent.checked) return
  await destroy()
  confirmBox.close()
  notify('已删除')
})

// 通讯录与右栏

const narrowQuery = matchMedia('(width < 900px)')

const panelKey = 'agy-bot:right-panel-open'
let widePanelOpen = false
try {
  widePanelOpen = localStorage.getItem(panelKey) === 'true'
} catch { /* 宿主禁止本地存储时，仍保留本次打开期间的选择。 */ }

function syncCompactUpdateVisibility() {
  const btn = $('#compactUpdateBtn')
  if (btn) btn.hidden = railOpen && !narrowQuery.matches
}

function setRail(open) {
  railOpen = open
  $('#rail').hidden = !open
  $('#toggleRailBtn').setAttribute('aria-expanded', String(open))
  syncCompactUpdateVisibility()
}
$('#toggleRailBtn').onclick = () => setRail(!railOpen)
syncCompactUpdateVisibility()

function renderDrawer(open) {
  drawerOpen = open
  $('#drawer').hidden = !open
  $('#drawer').inert = !open
  const modal = open && narrowQuery.matches
  $('#shade').hidden = !modal
  $('#chatCard').inert = modal
  $('#toggleDrawerBtn').setAttribute('aria-expanded', String(open))
  $('#toggleDrawerBtn').classList.toggle('panel-on', open)
  $('#identityPill').setAttribute('aria-expanded', String(open))
}

function setDrawer(open, tabName) {
  if (!bot && open) return
  if (!narrowQuery.matches) {
    widePanelOpen = open
    try { localStorage.setItem(panelKey, String(open)) } catch { /* 受限的 Webview 只使用内存。 */ }
  }
  renderDrawer(open)
  if (tabName) {
    $('#detailTab').click()
    switchTab(tabName)
  }
  if (open) renderDrawerHeader()
  if (open && narrowQuery.matches) $('#closeDrawerBtn').focus()
  if (!open) $('#toggleDrawerBtn').focus()
}

function restoreDrawer() {
  renderDrawer(Boolean(bot) && !narrowQuery.matches && widePanelOpen)
}

$('#toggleDrawerBtn').onclick = () => setDrawer(!drawerOpen)
$('#identityPill').onclick = () => setDrawer(!drawerOpen)
$('#closeDrawerBtn').onclick = () => setDrawer(false)
$('#shade').onclick = () => setDrawer(false)
$('#skillsQuickBtn').onclick = () => setDrawer(true, 'skills')

narrowQuery.addEventListener('change', () => {
  restoreDrawer()
  syncCompactUpdateVisibility()
})

function switchTab(name) {
  for (const btn of all('#tabs button')) {
    const active = btn.dataset.tab === name
    btn.setAttribute('aria-selected', String(active))
    btn.setAttribute('aria-pressed', String(active))
    $('#' + btn.dataset.tab).hidden = !active
  }
}
for (const btn of all('#tabs button')) btn.onclick = () => switchTab(btn.dataset.tab)

// 浮层和键盘快捷键

function closePopovers() {
  activePopover = null
  $('#runtime').hidden = true
  $('#permPopover').hidden = true
  $('#runtimeBtn').setAttribute('aria-expanded', 'false')
  $('#permBtn').setAttribute('aria-expanded', 'false')
}

function togglePopover(name) {
  if (!bot) return
  closeTargets()
  const next = activePopover === name ? null : name
  closePopovers()
  if (!next) return
  activePopover = next
  if (next === 'runtime') {
    renderRuntimePopover()
    $('#runtime').hidden = false
    $('#runtimeBtn').setAttribute('aria-expanded', 'true')
    $('#runtime summary').focus()
  } else if (next === 'perm') {
    renderPermPopover()
    $('#permPopover').hidden = false
    $('#permBtn').setAttribute('aria-expanded', 'true')
  }
}

$('#runtimeBtn').onclick = () => togglePopover('runtime')
$('#permBtn').onclick = () => togglePopover('perm')

document.addEventListener('focusin', ({ target }) => {
  if (activePopover && !target.closest('#runtime, #runtimeBtn, #permPopover, #permBtn')) closePopovers()
})

document.addEventListener('pointerdown', event => {
  const target = event.target
  if (!target.closest('#runtime, #runtimeBtn, #permPopover, #permBtn')) closePopovers()
  if (target !== composerInput && !targetList.contains(target) && !$('#atTriggerBtn').contains(target)) closeTargets()
})

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (activePopover) {
      event.preventDefault()
      const trigger = activePopover === 'runtime' ? $('#runtimeBtn') : $('#permBtn')
      closePopovers()
      trigger.focus()
      return
    }
    if (!targetList.hidden && !$('dialog[open]')) { event.preventDefault(); closeTargets(); return }
    if (drawerOpen && !$('dialog[open]')) { event.preventDefault(); setDrawer(false) }
    return
  }
  if ($('dialog[open]')) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    openPalette()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'i') {
    event.preventDefault()
    setDrawer(!drawerOpen)
  }
})

// 执行引擎和权限

function availableProviders() {
  if (engines?.length) return engines
  const list = [{ id: 'agy', label: 'Antigravity', available: true, models: [], efforts: ['low', 'medium', 'high', 'xhigh'] }]
  if (bot && bot.engine !== 'agy') {
    list.push({ id: bot.engine, label: bot.engine, available: true, models: [], efforts: [] })
  }
  return list
}

function findProvider(id) {
  return availableProviders().find(item => item.id === id) || {
    id, label: id, available: false, models: [], efforts: []
  }
}

function shortModelName(modelId) {
  if (!modelId || modelId === 'default') return '默认模型'
  return modelId.replace(/^gemini-\d+-/, '').replace(/^claude-/, '')
}

function permLabel(mode) {
  return PERMISSIONS.find(p => p.id === mode)?.label || mode || '只读'
}

function controls() {
  const send = $('#send')
  send.disabled = !bot || !connected || saving
  $('#stop').hidden = !running
  $('#runtimeBtn').disabled = !bot || saving
  $('#permBtn').disabled = !bot || saving
}

function renderRuntimeTrigger() {
  const rtBtn = $('#runtimeBtn')
  const permBtn = $('#permBtn')
  const diag = $('#diagnostic')
  diag.textContent = ''
  diag.hidden = true
  if (!bot) {
    rtBtn.replaceChildren()
    permBtn.replaceChildren()
    updateAlertStrip()
    return
  }
  const driver = findProvider(bot.engine)
  const parts = [driver.label || bot.engine, shortModelName(bot.model)]
  if (bot.effort && bot.effort !== 'default') parts.push(bot.effort)
  rtBtn.replaceChildren(svgIcon('cpu', 12), el('span', { text: parts.join(' · ') }), svgIcon('chevDown', 11))
  rtBtn.title = parts.join(' · ')

  const isDanger = bot.permissionMode === 'full-access'
  permBtn.classList.toggle('danger', isDanger)
  permBtn.classList.toggle('pill-muted', !isDanger)
  permBtn.replaceChildren(svgIcon('shield', 12), el('span', { text: permLabel(bot.permissionMode) }))

  const warnText = engineError || driver.diagnostic || (engines && !driver.available ? '未检测到该 Provider，请切换或检查本机安装。' : '')
  if (warnText) {
    diag.textContent = warnText
    diag.hidden = false
  }
  updateAlertStrip()
  controls()
}

async function patchRuntime(data) {
  if (!bot) return
  const active = bot
  saving = true
  controls()
  try {
    const updated = await botApi('', 'PATCH', data)
    applyConfig(active, updated.bot)
    if (active === bot && ('mascot' in data || 'color' in data)) refreshIdentity()
  } catch (error) {
    notify(error.message)
  } finally {
    saving = false
    renderContacts()
    renderDrawerHeader()
    if (activePopover === 'runtime') renderRuntimePopover()
    if (activePopover === 'perm') renderPermPopover()
  }
}

// 运行设置和新建分身共用下拉列表。筛选时只隐藏不匹配的项，保留输入焦点。
function providerPicker(engine, select) {
  const providers = $('#providerPicker').content.firstElementChild.cloneNode(true)
  const active = findProvider(engine)
  const catalog = availableProviders()
  const summary = providers.querySelector('summary')
  const filter = providers.querySelector('input')
  const group = providers.querySelector('[role=radiogroup]')
  const entries = catalog.some(item => item.id === engine) ? catalog : [...catalog, active]
  summary.append(el('span', { class: 'provider-name truncate', text: active.label || engine }),
    el('span', { class: 'provider-meta truncate', text: engine + (active.version ? ' · ' + active.version : '') }),
    svgIcon('chevDown', 13))
  for (const item of entries) {
    const status = !engines && !engineError ? '探测中…' : item.available ? '可用' : '不可用'
    const meta = [item.id, item.version || '版本未知', status, item.diagnostic].filter(Boolean).join(' · ')
    const radio = el('input', { type: 'radio', name: 'engine', value: item.id, checked: item.id === engine })
    group.append(el('label', { class: 'pop-item' }, radio, el('span', { class: 'pop-item-col' },
      el('span', { text: item.label || item.id }), el('small', { class: 'pop-item-sub', text: meta }))))
  }
  filter.hidden = entries.length < 5
  filter.oninput = () => {
    const query = filter.value.trim().toLowerCase()
    for (const row of group.children) row.hidden = !row.textContent.toLowerCase().includes(query)
    providers.querySelector(':scope > small').hidden = Boolean(group.querySelector('label:not([hidden])'))
  }
  filter.onkeydown = event => { if (event.key === 'Enter') event.preventDefault() }
  on(group, 'change', async ({ target }) => {
    providers.open = false
    await select({ engine: target.value, model: 'default', effort: 'default', permissionMode: 'read-only' })
  })
  return providers
}

function renderRuntimePopover() {
  const box = $('#runtime')
  box.replaceChildren()
  if (!bot) return
  const active = findProvider(bot.engine)
  const provSec = el('div', { class: 'pop-section' },
    el('div', { class: 'pop-label', text: 'Provider（执行引擎）' }),
    providerPicker(bot.engine, patchRuntime))

  if (engineError || active.diagnostic || (engines && active.available === false)) {
    provSec.append(el('div', {
      class: 'provider-diag',
      text: engineError || active.diagnostic || '未检测到该 Provider，请检查安装或切换其他 Provider。'
    }))
  }
  box.append(provSec)

  const modelSec = el('div', { class: 'pop-section' })
  modelSec.append(el('div', { class: 'pop-label', text: '模型' }))
  const modelList = el('div', { class: 'model-list' })
  const choices = new Map([['default', '默认']])
  for (const id of active.models || []) choices.set(id, id)
  if (bot.model && !choices.has(bot.model)) choices.set(bot.model, bot.model)
  for (const [id, label] of choices) {
    const selected = (bot.model || 'default') === id
    modelList.append(el('button', {
      type: 'button',
      class: 'pop-item' + (selected ? ' active' : ''),
      onclick: async () => {
        await patchRuntime({ model: id })
        closePopovers()
      }
    }, el('span', { class: 'truncate', text: label }), selected ? svgIcon('check', 13) : null))
  }
  modelList.append(el('button', {
    type: 'button',
    class: 'pop-item',
    onclick: () => {
      closePopovers()
      edit('指定模型', parent => {
        addField(parent, '当前 Provider 支持的模型 ID', 'model', bot.model === 'default' ? '' : bot.model, 'text', true)
      }, patchRuntime)
    }
  }, el('span', { class: 'pop-item-sub', text: '手动输入模型 ID…' }), svgIcon('chevRight', 12)))
  modelSec.append(modelList)
  box.append(modelSec)

  const efforts = active.efforts || []
  if (efforts.length || (bot.effort && bot.effort !== 'default')) {
    const effortSec = el('div', { class: 'pop-section' })
    effortSec.append(el('div', { class: 'pop-label', text: '思考档位' }))
    const bar = el('div', { class: 'effort-bar' })
    const items = ['default', ...efforts]
    if (bot.effort && !items.includes(bot.effort)) items.push(bot.effort)
    for (const ef of items) {
      const selected = (bot.effort || 'default') === ef
      bar.append(el('button', {
        type: 'button',
        class: 'effort-btn' + (selected ? ' active' : ''),
        text: ef === 'default' ? '默认' : ef,
        onclick: () => patchRuntime({ effort: ef })
      }))
    }
    effortSec.append(bar)
    box.append(effortSec)
  }
}

function renderPermPopover() {
  const box = $('#permPopover')
  box.replaceChildren()
  if (!bot) return
  for (const p of PERMISSIONS) {
    const selected = bot.permissionMode === p.id
    box.append(el('button', {
      type: 'button',
      class: 'pop-item' + (selected ? ' active' : ''),
      onclick: async () => {
        await patchRuntime({ permissionMode: p.id })
        closePopovers()
      }
    },
      el('span', { class: 'pop-item-col' },
        el('span', { class: 'pop-item-row' + (p.id === 'full-access' ? ' danger' : '') },
          el('span', { text: p.label }),
          selected ? svgIcon('check', 13) : null
        ),
        el('span', { class: 'pop-item-sub', text: p.desc })
      )
    ))
  }
}

// 通讯录、顶栏与快速切换

function renderContacts() {
  const list = $('#contacts')
  list.replaceChildren()
  const bots = state?.bots || []
  const q = $('#railSearch').value.trim().toLowerCase()
  const filtered = bots.filter(item =>
    !q || item.name.toLowerCase().includes(q) || (item.role || '').toLowerCase().includes(q) || item.engine.toLowerCase().includes(q)
  )
  if (!filtered.length) {
    list.append(el('div', { class: 'rail-empty', text: bots.length ? '没有匹配的分身' : '暂无常驻分身' }))
  }
  for (const item of filtered) {
    const active = item.id === bot?.id
    const sub = item.role || findProvider(item.engine).label || item.engine
    const row = el('button', {
      type: 'button',
      class: 'bot-row',
      'aria-current': active ? 'true' : 'false'
    },
      createAvatar(item, 26),
      el('span', { class: 'bot-row-body' },
        el('span', { class: 'bot-row-top' },
          el('span', { class: 'bot-row-name truncate', text: item.name }),
          ...botIndicators(item)
        ),
        el('span', { class: 'bot-row-sub truncate' + (item.unreadCount > 0 ? ' unread' : ''), text: sub })
      )
    )
    on(row, 'click', () => selectBot(item))
    list.append(row)
  }

  const pill = $('#identityPill')
  if (bot) {
    pill.hidden = false
    pill.replaceChildren(
      createAvatar(bot, 20),
      el('span', { class: 'head-identity-name truncate', text: bot.name }),
      el('span', { class: 'head-identity-role truncate', text: '· ' + (bot.role || findProvider(bot.engine).label || bot.engine) })
    )
  } else {
    pill.hidden = true
  }

  const picker = $('#picker')
  picker.replaceChildren()
  for (const item of bots) {
    const extra = [item.status === 'running' && '运行中', item.unreadCount > 0 && item.unreadCount + ' 条未读']
    picker.add(new Option([item.name, ...extra].filter(Boolean).join(' · '), item.id, false, item === bot))
  }
  if (!bot) picker.add(new Option('Agy Bot'))
  $('#switcherAvatar').replaceChildren(createAvatar(bot || { id: 'welcome', mascot: 'visor' }, 20))
  $('#activeTurn').hidden = bot?.status !== 'running'
  $('#unreadBtn').hidden = !bot?.unreadCount
  $('#unreadBtn').textContent = (bot?.unreadCount || 0) + ' 条未读'
  const others = bots.reduce((sum, item) => sum + (item === bot ? 0 : item.unreadCount), 0)
  $('#otherUnread').hidden = !others
  $('#otherUnread').textContent = others
  renderRuntimeTrigger()
}

on($('#picker'), 'change', () => selectBot(state.bots.find(item => item.id === $('#picker').value)))
$('#railSearch').addEventListener('input', () => renderContacts())

on($('#unreadBtn'), 'click', async () => {
  if (!bot) return
  await botApi('/mark-read', 'POST')
})

function openPalette() {
  renderPalette('')
  $('#paletteDialog').showModal()
  $('#paletteDialog input')?.focus()
}

function renderPalette(query) {
  const container = $('#paletteBody')
  container.replaceChildren()
  const input = el('input', {
    type: 'search',
    class: 'palette-search',
    placeholder: '快速切换分身…',
    value: query
  })
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭', onclick: () => $('#paletteDialog').close() }, svgIcon('close', 14))
  container.append(el('div', { class: 'dlg-head' }, svgIcon('search', 15), input, closeBtn))

  const list = el('div', { class: 'palette-list' })
  const fill = q => {
    list.replaceChildren()
    const needle = q.trim().toLowerCase()
    const items = (state?.bots || []).filter(item =>
      !needle || item.name.toLowerCase().includes(needle) || (item.role || '').toLowerCase().includes(needle)
    )
    for (const item of items) {
      const sub = (item.role || item.id) + ' · ' + (findProvider(item.engine).label || item.engine)
      list.append(el('button', {
        type: 'button',
        class: 'bot-row',
        'aria-current': item.id === bot?.id ? 'true' : 'false',
        onclick: () => {
          $('#paletteDialog').close()
          selectBot(item)
        }
      },
        createAvatar(item, 28),
        el('span', { class: 'bot-row-body' },
          el('span', { class: 'bot-row-top' },
            el('span', { class: 'bot-row-name truncate', text: item.name }),
            ...botIndicators(item)
          ),
          el('span', { class: 'bot-row-sub truncate', text: sub })
        )
      ))
    }
    if (!items.length) list.append(el('div', { class: 'inset-empty', text: '没有匹配的分身' }))
    list.append(el('button', {
      type: 'button',
      class: 'rail-foot-btn',
      style: 'margin-top:6px;border-top:1px solid var(--ab-border);border-radius:0 0 8px 8px;padding-top:6px;',
      onclick: () => {
        $('#paletteDialog').close()
        openCreateDialog()
      }
    }, svgIcon('plus', 14), el('span', { text: '新建常驻分身…' })))
  }
  input.addEventListener('input', e => fill(e.target.value))
  fill(query)
  container.append(list)
}

$('#compactSwitcherBtn').onclick = openPalette

// 新建常驻分身

function options(select, entries, value) {
  const choices = new Map(entries)
  if (!choices.has(value)) choices.set(value, value)
  for (const [id, label] of choices) select.add(new Option(label, id, id === value, id === value))
  select.title = select.selectedOptions[0].text
}

function createEngineFields(draft) {
  const fields = $('#engineFields').content.firstElementChild.cloneNode(true)
  const driver = findProvider(draft.engine)
  fields.prepend(el('span', { class: 'section-label', text: 'Provider（执行引擎）' }),
    providerPicker(draft.engine, next => {
      Object.assign(draft, next)
      const updated = createEngineFields(draft)
      fields.replaceWith(updated)
      updated.querySelector('summary').focus()
    }))
  const diagnostic = engineError || driver.diagnostic || (engines && !driver.available ? '未检测到该执行引擎' : '')
  if (diagnostic) fields.append(el('small', { class: 'provider-diag', role: 'status', text: diagnostic }))
  options(fields.querySelector('[name=model]'), [['default', '默认'], ...driver.models.map(id => [id, id])], draft.model)
  options(fields.querySelector('[name=effort]'), [['default', '默认'], ...driver.efforts.map(id => [id, id])], draft.effort)
  options(fields.querySelector('[name=permissionMode]'), PERMISSIONS.map(p => [p.id, p.label]), draft.permissionMode)
  for (const select of fields.querySelectorAll('select')) select.onchange = () => { draft[select.name] = select.value }
  return fields
}

let createDraft = null
const createLookFilter = { category: 'all', query: '', scrollTop: 0 }
const drawerLookFilter = { category: 'all', query: '', scrollTop: 0 }

function openCreateDialog() {
  createLookFilter.category = 'all'
  createLookFilter.query = ''
  createLookFilter.scrollTop = 0
  createDraft = {
    tpl: 'blank', name: '', role: '', mascot: 'visor', color: '#94a3b8',
    engine: engines?.[0]?.id || 'agy', model: 'default', effort: 'default', permissionMode: 'read-only',
    soul: '', botId: '', defaultCwd: ''
  }
  renderCreateDialog()
  $('#createDialog').showModal()
}

function renderCreateDialog() {
  const body = $('#createBody')
  body.replaceChildren()
  const d = createDraft

  const tplRow = el('div', { class: 'template-strip' })
  for (const tpl of TEMPLATES) {
    tplRow.append(el('button', {
      type: 'button',
      class: 'pill sm template-pill' + (d.tpl === tpl.id ? ' active' : ''),
      onclick: () => {
        d.tpl = tpl.id
        d.name = tpl.id === 'blank' ? '' : tpl.name
        d.role = tpl.role
        d.mascot = tpl.mascot
        d.color = tpl.color
        d.soul = tpl.soul
        if (availableProviders().some(p => p.id === tpl.engine)) d.engine = tpl.engine
        Object.assign(d, { model: 'default', effort: 'default', permissionMode: 'read-only' })
        renderCreateDialog()
      }
    }, createAvatar({ id: tpl.id, mascot: tpl.mascot, color: tpl.color }, 16), el('span', { text: tpl.name })))
  }
  body.append(tplRow)

  const previewSlot = el('div', { class: 'create-preview-slot' }, createAvatar({ id: 'preview', mascot: d.mascot, color: d.color }, 54))
  const nameInput = el('input', {
    class: 'input', name: 'name', required: true, placeholder: '给分身起个名字',
    style: 'font-size:14px;font-weight:600;', value: d.name
  })
  nameInput.addEventListener('input', e => { d.name = e.target.value })
  const roleInput = el('input', {
    class: 'input', name: 'role', placeholder: '一句话职责（显示在列表副标题）', value: d.role
  })
  roleInput.addEventListener('input', e => { d.role = e.target.value })
  body.append(el('div', { class: 'create-identity' },
    previewSlot,
    el('div', { class: 'create-identity-fields' }, nameInput, roleInput)
  ))

  body.append(createLookPicker({
    mascot: d.mascot,
    color: d.color,
    filterState: createLookFilter,
    onSelect: ({ mascot, color }) => {
      d.mascot = mascot
      d.color = color
      previewSlot.replaceChildren(createAvatar({ id: 'preview', mascot: d.mascot, color: d.color }, 54))
    }
  }))

  body.append(createEngineFields(d))

  const soulArea = el('textarea', {
    class: 'textarea', name: 'soul', rows: 3, placeholder: '沟通风格、工作步骤与禁区，也可稍后在右侧修改'
  })
  soulArea.value = d.soul
  soulArea.addEventListener('input', e => { d.soul = e.target.value })
  body.append(el('div', {}, el('label', { class: 'field-label', text: '人设与禁区（可选）' }), soulArea))

  const adv = el('details', { class: 'disclosure' }, el('summary', { text: '高级选项（自定义标识 / 工作目录）' }))
  const idInput = el('input', { class: 'input', name: 'botId', placeholder: '标识（留空自动生成）', value: d.botId })
  idInput.addEventListener('input', e => { d.botId = e.target.value })
  const cwdInput = el('input', { class: 'input', name: 'defaultCwd', placeholder: '默认工作目录（留空用沙箱）', value: d.defaultCwd })
  cwdInput.addEventListener('input', e => { d.defaultCwd = e.target.value })
  adv.append(el('div', { class: 'two-col', style: 'padding-top:8px;' }, idInput, cwdInput))
  body.append(adv)
}

for (const button of all('.new')) button.onclick = openCreateDialog

submit('#createForm', async () => {
  const name = createDraft.name.trim()
  if (!name) return notify('请输入分身名称')
  const created = await api('/bots', 'POST', {
    id: createDraft.botId.trim() || undefined,
    name,
    role: createDraft.role.trim(),
    mascot: createDraft.mascot,
    color: createDraft.color,
    engine: createDraft.engine,
    model: createDraft.model,
    effort: createDraft.effort,
    permissionMode: createDraft.permissionMode,
    defaultCwd: createDraft.defaultCwd.trim(),
    soul: createDraft.soul
  })
  $('#createDialog').close()
  await load(created.bot.id)
  notify('已创建「' + created.bot.name + '」')
})

for (const button of all('.profile')) {
  on(button, 'click', async () => {
    const profile = await api('/user-profile')
    edit('全局用户档案（USER.md）', parent => {
      addField(parent, '所有常驻分身共享的背景和沟通偏好', 'userProfile', profile.userProfile, 'textarea')
    }, data => api('/user-profile', 'PUT', data))
  })
}

// 分身详情与头像选择

function renderDrawerHeader() {
  if (!bot) return
  const avatarBtn = $('#drawerAvatarBtn')
  avatarBtn.replaceChildren(createAvatar(bot, 52))
  avatarBtn.setAttribute('aria-expanded', String(lookPickerOpen))
  $('#drawerName').textContent = bot.name
  $('#drawerSubtitle').textContent = (findProvider(bot.engine).label || bot.engine) + ' · 点击头像可切换造型与配色'

  const picker = $('#lookPicker')
  picker.hidden = !lookPickerOpen
  if (!lookPickerOpen) return
  const look = botLook(bot)
  picker.replaceChildren(createLookPicker({
    mascot: look.mascot,
    color: look.color,
    compact: true,
    filterState: drawerLookFilter,
    onSelect: next => patchRuntime({ mascot: next.mascot, color: next.color })
  }))
}

$('#drawerAvatarBtn').onclick = () => {
  lookPickerOpen = !lookPickerOpen
  renderDrawerHeader()
}

// 安全渲染 Markdown

function safeExternalUrl(raw) {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : ''
  } catch {
    return ''
  }
}

const INLINE_PATTERN_SOURCE = /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(https?:\/\/[^\s<>()]+)/.source

function appendInline(parent, text, depth = 0) {
  const sourceText = String(text ?? '')
  if (depth >= 8) {
    parent.append(document.createTextNode(sourceText))
    return
  }
  let cursor = 0
  const pattern = new RegExp(INLINE_PATTERN_SOURCE, 'g')
  for (const match of sourceText.matchAll(pattern)) {
    if (match.index > cursor) parent.append(document.createTextNode(sourceText.slice(cursor, match.index)))
    const [full, code, linkLabel, linkHref, bold, strike, italic, bareUrl] = match
    if (code !== undefined) {
      parent.append(el('code', { class: 'md-code-inline', text: code }))
    } else if (linkLabel !== undefined) {
      const href = safeExternalUrl(linkHref)
      if (href) {
        const anchor = el('a', { class: 'md-link', href, target: '_blank', rel: 'noopener noreferrer' })
        appendInline(anchor, linkLabel, depth + 1)
        parent.append(anchor)
      } else {
        parent.append(document.createTextNode(full))
      }
    } else if (bold !== undefined) {
      const strong = el('strong')
      appendInline(strong, bold, depth + 1)
      parent.append(strong)
    } else if (strike !== undefined) {
      const del = el('del')
      appendInline(del, strike, depth + 1)
      parent.append(del)
    } else if (italic !== undefined) {
      const em = el('em')
      appendInline(em, italic, depth + 1)
      parent.append(em)
    } else if (bareUrl !== undefined) {
      const tailMatch = /[.,;:!?，。；：！？]+$/.exec(bareUrl)
      const tail = tailMatch ? tailMatch[0] : ''
      const clean = tail ? bareUrl.slice(0, -tail.length) : bareUrl
      const href = safeExternalUrl(clean)
      if (href) {
        parent.append(el('a', { class: 'md-link', href, target: '_blank', rel: 'noopener noreferrer', text: clean }))
      } else {
        parent.append(document.createTextNode(clean))
      }
      if (tail) parent.append(document.createTextNode(tail))
    }
    cursor = match.index + full.length
  }
  if (cursor < sourceText.length) parent.append(document.createTextNode(sourceText.slice(cursor)))
}

function splitTableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
}

const tableSepPattern = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/
const fencePattern = /^```([\w.+-]*)\s*$/
const hrPattern = /^(?:---|\*\*\*|___)\s*$/
const headingPattern = /^(#{1,4})\s+(.+)$/
const quotePattern = /^>\s?(.*)$/
const listPattern = /^\s*([-*•]|\d+\.)\s+(.+)$/

function renderMarkdown(container, raw) {
  container.replaceChildren()
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    const fence = fencePattern.exec(line)
    if (fence) {
      const lang = fence[1] || 'text'
      const body = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++])
      if (i < lines.length) i++
      const codeText = body.join('\n')
      const copyLabel = el('span', { text: '复制' })
      const copy = el('button', { type: 'button', class: 'md-copy' }, svgIcon('copy', 12), copyLabel)
      copy.onclick = () => {
        navigator.clipboard?.writeText(codeText).then(() => {
          copyLabel.textContent = '已复制'
          setTimeout(() => { copyLabel.textContent = '复制' }, 1500)
        }).catch(() => notify('复制失败'))
      }
      container.append(el('section', { class: 'md-codeblock' },
        el('div', { class: 'md-codehead' }, el('span', { text: lang }), copy),
        el('pre', {}, el('code', { text: codeText }))
      ))
      continue
    }

    if (hrPattern.test(line)) {
      container.append(el('hr', { class: 'md-hr' }))
      i++
      continue
    }

    const heading = headingPattern.exec(line)
    if (heading) {
      const level = heading[1].length
      const tag = level <= 2 ? 'h3' : level === 3 ? 'h4' : 'h5'
      const node = el(tag, { class: 'md-h md-h' + level })
      appendInline(node, heading[2].trim())
      container.append(node)
      i++
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && tableSepPattern.test(lines[i + 1])) {
      const headers = splitTableCells(line)
      const aligns = splitTableCells(lines[i + 1]).map(cell => {
        if (cell.startsWith(':') && cell.endsWith(':')) return 'center'
        if (cell.endsWith(':')) return 'right'
        return 'left'
      })
      i += 2
      const headRow = el('tr')
      headers.forEach((cell, idx) => {
        const th = el('th', { style: 'text-align:' + (aligns[idx] || 'left') })
        appendInline(th, cell)
        headRow.append(th)
      })
      const tbody = el('tbody')
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableCells(lines[i++])
        const tr = el('tr')
        for (let idx = 0; idx < headers.length; idx++) {
          const td = el('td', { style: 'text-align:' + (aligns[idx] || 'left') })
          appendInline(td, cells[idx] ?? '')
          tr.append(td)
        }
        tbody.append(tr)
      }
      container.append(el('div', { class: 'md-table-wrap' },
        el('table', { class: 'md-table' }, el('thead', {}, headRow), tbody)
      ))
      continue
    }

    if (quotePattern.test(line)) {
      const quote = el('blockquote', { class: 'md-quote' })
      const parts = []
      while (i < lines.length && quotePattern.test(lines[i])) parts.push(quotePattern.exec(lines[i++])[1])
      parts.forEach((part, idx) => {
        if (idx) quote.append(el('br'))
        appendInline(quote, part)
      })
      container.append(quote)
      continue
    }

    const listMatch = listPattern.exec(line)
    if (listMatch) {
      const ordered = /^\d+\.$/.test(listMatch[1])
      const list = el(ordered ? 'ol' : 'ul', { class: 'md-list' })
      if (ordered) list.start = parseInt(listMatch[1], 10)
      while (i < lines.length) {
        const m = listPattern.exec(lines[i])
        if (!m || /^\d+\.$/.test(m[1]) !== ordered) break
        const li = el('li', { class: 'md-li' })
        appendInline(li, m[2])
        list.append(li)
        i++
      }
      container.append(list)
      continue
    }

    const p = el('p', { class: 'md-p' })
    const para = []
    while (i < lines.length) {
      const cur = lines[i]
      if (!cur.trim() || fencePattern.test(cur) || hrPattern.test(cur) || headingPattern.test(cur) ||
        quotePattern.test(cur) || listPattern.test(cur) ||
        (cur.includes('|') && i + 1 < lines.length && tableSepPattern.test(lines[i + 1]))) break
      para.push(cur)
      i++
    }
    if (!para.length) para.push(lines[i++])
    para.forEach((part, idx) => {
      if (idx) p.append(el('br'))
      appendInline(p, part)
    })
    container.append(p)
  }
}

// 欢迎页和消息

function formatTime(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function renderEmptyState() {
  const empty = $('#empty')
  empty.replaceChildren()
  if (!bot) {
    empty.append(
      createAvatar({ id: 'welcome', mascot: 'visor', color: '#94a3b8' }, 54),
      el('h1', { text: '创建第一个常驻分身' }),
      el('p', { text: '每个分身都有独立的人设、私有记忆、技能与定时巡检，支持任意 CLI Provider。' }),
      el('button', { type: 'button', class: 'pill primary', onclick: openCreateDialog }, svgIcon('plus', 14), el('span', { text: '新建分身' }))
    )
    return
  }
  const starters = [
    '先总结一下你的职责边界与工作方式',
    '结合私有记忆，帮我列出当前重点事项',
    '帮我起草一条带前置检查的定时巡检计划',
    '引用一个分身或会话，演示如何协同工作'
  ]
  const grid = el('div', { class: 'quick-grid' })
  for (const text of starters) {
    grid.append(el('button', {
      type: 'button',
      class: 'quick-card',
      text,
      onclick: () => {
        composerInput.value = text
        composerInput.focus()
      }
    }))
  }
  empty.append(
    createAvatar(bot, 52),
    el('h1', { text: bot.name }),
    el('p', { text: bot.role || '从一条消息开始对话，或点下方卡片直接开聊。' }),
    grid
  )
}

function appendTraceBlock(parent, trace) {
  if (!trace || !trace.steps.length) return
  const panel = el('div', { class: 'trace-panel', hidden: true })
  for (const step of trace.steps) {
    panel.append(el('div', { class: 'trace-step' }, svgIcon('step', 12), el('span', { text: step })))
  }
  const chevron = svgIcon('chevRight', 12)
  const label = '已思考 ' + trace.elapsed + 's · ' + trace.steps.length + ' 个步骤'
  const btn = el('button', {
    type: 'button',
    class: 'trace-btn',
    'aria-expanded': 'false',
    onclick: () => {
      const open = panel.hidden
      panel.hidden = !open
      btn.setAttribute('aria-expanded', String(open))
      chevron.replaceWith(svgIcon(open ? 'chevDown' : 'chevRight', 12))
    }
  }, svgIcon('spark', 12), el('span', { class: 'tabular', text: label }), chevron)
  parent.append(btn, panel)
}

function appendMessage(message) {
  $('#empty').hidden = true
  if (message.tidyUpRunId) return renderTidyReceipt(message)
  if (message.role === 'receipt') {
    const row = el('article', { class: 'msg-receipt' }, el('span', { text: message.content }))
    $('#messages').append(row)
    $('#history').scrollTop = $('#history').scrollHeight
    return row
  }
  if (message.role === 'user') {
    const row = el('article', { class: 'msg-user-wrap' },
      el('div', { class: 'msg-user', text: message.content }),
      message.createdAt ? el('time', { class: 'msg-time tabular', text: formatTime(message.createdAt) }) : null
    )
    $('#messages').append(row)
    $('#history').scrollTop = $('#history').scrollHeight
    return row
  }
  const body = el('div', { class: 'msg-bot-body' })
  body.append(el('div', { class: 'msg-bot-meta' },
    el('span', { class: 'msg-bot-name', text: bot?.name || 'Agy Bot' }),
    message.createdAt ? el('time', { class: 'msg-bot-time tabular', text: formatTime(message.createdAt) }) : null
  ))
  const trace = turnTraces.get(message.id || message.createdAt)
  if (trace) appendTraceBlock(body, trace)
  const prose = el('div', { class: 'md-body' })
  renderMarkdown(prose, message.content)
  body.append(prose)
  if (message.interrupted) body.append(el('small', { class: 'helper-text', text: '加塞前的回复片段' }))
  const row = el('article', { class: 'msg-bot' },
    el('div', { class: 'msg-bot-avatar' }, createAvatar(bot, 26)),
    body
  )
  $('#messages').append(row)
  $('#history').scrollTop = $('#history').scrollHeight
  return row
}

function renderTidyReceipt(message) {
  const active = bot
  const path = '/tidy-up/runs/' + encodeURIComponent(message.tidyUpRunId)
  const id = 'tidy-' + message.id
  const previous = document.getElementById(id)
  const row = el('details')
  row.className = 'tidy-receipt'
  row.id = id
  const summary = el('summary', message.content)
  summary.append(el('span', message.undone ? '查看' : '查看 / 撤销'))
  const panel = el('section')
  row.append(summary, panel)
  on(row, 'toggle', async () => {
    if (!row.open || panel.childElementCount || bot !== active) return
    panel.textContent = '正在读取…'
    let run
    try {
      run = (await botApi(path)).run
    } catch (error) {
      panel.textContent = error.message
      return
    }
    if (!row.isConnected || bot !== active) return
    const { added, merged, archived } = run.summary
    panel.replaceChildren(el('small', `新增 ${added.length} 条 · 合并 ${merged} 条 · 归档 ${archived} 条`))
    if (added.length) {
      const list = el('ul')
      for (const fact of added) list.append(el('li', fact))
      panel.append(list)
    }
    if (run.undone) {
      panel.append(el('br'), el('small', '已撤销，记忆与归档已还原'))
      return
    }
    const undo = el('button', '撤销本次整理')
    const hint = el('small')
    hint.setAttribute('role', 'alert')
    panel.append(el('br'), undo, hint)
    if (row.open && row.offsetHeight < $('#history').clientHeight) row.scrollIntoView({ block: 'nearest' })
    on(undo, 'click', async () => {
      if (bot !== active) return
      undo.disabled = true
      try {
        const result = await botApi(path + '/undo', 'POST')
        if (bot === active && row.isConnected) renderTidyReceipt(result.message)
      } catch (error) {
        hint.textContent = error.message
        undo.disabled = false
      }
    })
  })
  if (previous) previous.replaceWith(row)
  else {
    const history = $('#history')
    const nearBottom = history.scrollHeight - history.clientHeight - history.scrollTop < 48
    $('#messages').append(row)
    if (nearBottom) history.scrollTop = history.scrollHeight
  }
  return row
}

function renderMessages(messages) {
  $('#messages').replaceChildren()
  renderEmptyState()
  $('#empty').hidden = Boolean(messages.length)
  for (const message of messages) appendMessage(message)
}

function progress(text, failed = false) {
  const node = $('#progress')
  node.textContent = text
  node.hidden = !text
  node.classList.toggle('failed', failed)
}

// 事件流和运行轨迹

function cancelReader(reader) {
  if (!reader) return
  const onError = error => {
    if (error?.name === 'AbortError' || (error?.name === 'TypeError' && /closed|lock|cancel/i.test(error.message))) return
    console.warn('[Agy Bot] 取消事件流读取失败', error?.message || error)
  }
  try {
    return Promise.resolve(reader.cancel()).catch(onError)
  } catch (error) {
    onError(error)
  }
}

async function readHostStream(path, stream, receive) {
  const { signal } = stream
  const response = await requestApi(path, 'GET', undefined, { signal })
  if (!response.ok || !response.body) throw Object.assign(new Error('连接失败'), { status: response.status })
  let buffer = ''
  let type = ''
  let lines = []
  function line(value) {
    if (!value) {
      if (lines.length) {
        try {
          receive({ type: type || 'message', data: lines.join('\n') })
        } catch (error) {
          console.error('[Agy Bot] 事件流帧处理异常', error)
        }
      }
      type = ''
      lines = []
      return
    }
    if (value.startsWith(':')) return
    const colon = value.indexOf(':')
    const key = colon === -1 ? value : value.slice(0, colon)
    const body = colon === -1 ? '' : value.slice(colon + 1).replace(/^ /, '')
    if (key === 'event') type = body
    if (key === 'data') lines.push(body)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  stream.reader = reader
  try {
    if (signal.aborted) return cancelReader(reader)
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let end
      while ((end = buffer.search(/[\r\n]/)) !== -1) {
        if (buffer[end] === '\r' && end === buffer.length - 1) break
        line(buffer.slice(0, end))
        buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1))
      }
    }
    if (buffer.endsWith('\r')) line(buffer.slice(0, -1))
  } catch (error) {
    cancelReader(reader)
    throw error
  } finally {
    stream.reader = undefined
    reader.releaseLock()
  }
}

function resetRun() {
  running = undefined
  connected = false
  pendingTrace = null
  controls()
}

async function notifyStreamClosed({ unloading = false } = {}) {
  // 宿主可能不转发关闭回执，不能让恢复页面一直等下去。
  const controller = new AbortController()
  let timer
  let timedOut = false
  try {
    const response = await Promise.race([
      requestApi('/stream/close', 'POST', { clientId }, { keepalive: true, signal: controller.signal }),
      new Promise(resolve => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          resolve()
        }, 2000)
      })
    ])
    if (unloading) return
    if (timedOut) console.warn('[Agy Bot] 关闭工作台事件流超时')
    else if (response && !response.ok) console.warn('[Agy Bot] 关闭工作台事件流失败', response.status)
  } catch (error) {
    // 关闭通知在隐藏或卸载时可能被取消：同页恢复建流会按 clientId 替换旧流，跨页重载则由服务端连接上限驱逐兜底。
    if (!unloading && error?.name !== 'AbortError') {
      console.warn('[Agy Bot] 关闭工作台事件流异常', error?.message || error)
    }
  } finally {
    clearTimeout(timer)
  }
}

function closeStream({ notifyServer = false, unloading = false } = {}) {
  const stream = source
  source = undefined
  stream?.close()
  resetRun()
  progress('')
  if (notifyServer && stream && !closingStream) {
    closingStream = notifyStreamClosed({ unloading }).finally(() => { closingStream = undefined })
  }
}

const streamFatalErrors = new Map([
  [400, '事件流参数无效，请刷新工作台'],
  [401, '未获授权，请重新打开工作台'],
  [403, '未获授权，请重新打开工作台'],
  [404, '分身不存在']
])

function connectStream() {
  closeStream()
  if (!bot || document.hidden) return
  progress('连接中…')
  const controller = new AbortController()
  const { signal } = controller
  let events
  let timer
  let delay = 500
  let connectedAt
  let draft
  let draftStep
  let draftElapsed
  let draftBody
  let draftRaw = ''
  let draftFrame = 0
  let draftStartedAt = 0
  let elapsedTimer

  function stopElapsed() {
    clearInterval(elapsedTimer)
    elapsedTimer = undefined
  }
  function tickElapsed() {
    if (!draftElapsed) return
    draftElapsed.textContent = Math.max(0, Math.floor((Date.now() - draftStartedAt) / 1000)) + 's'
  }
  function recordStep(label) {
    if (!label || !pendingTrace) return
    if (pendingTrace.steps.at(-1) !== label && pendingTrace.steps.length < 24) {
      pendingTrace.steps.push(label)
    }
  }
  function clearDraft() {
    stopElapsed()
    if (draftFrame) {
      cancelAnimationFrame(draftFrame)
      draftFrame = 0
    }
    draftRaw = ''
    draft?.remove()
    draft = draftStep = draftElapsed = draftBody = undefined
  }
  function createDraft(partial, activity, startedAt) {
    clearDraft()
    $('#empty').hidden = true
    draftStartedAt = Number.isFinite(startedAt) ? startedAt : Date.now()
    pendingTrace = { startedAt: draftStartedAt, steps: [] }
    const stepText = activity || (partial ? '正在生成回复…' : '思考中…')
    recordStep(stepText)
    draftStep = el('span', { text: stepText })
    draftElapsed = el('span', { class: 'elapsed', text: '0s' })
    const pill = el('div', { class: 'stream-pill', role: 'status' },
      el('span', { class: 'status-dot pulse', 'aria-hidden': 'true' }),
      draftStep,
      draftElapsed
    )
    draftBody = el('div', { class: 'reply-body md-body' })
    draftRaw = partial || ''
    draftBody.hidden = !draftRaw
    if (draftRaw) renderMarkdown(draftBody, draftRaw)
    draft = el('article', { class: 'msg-bot streaming' },
      el('div', { class: 'msg-bot-avatar' }, createAvatar(bot, 26)),
      el('div', { class: 'msg-bot-body' }, pill, draftBody)
    )
    $('#messages').append(draft)
    $('#history').scrollTop = $('#history').scrollHeight
    tickElapsed()
    elapsedTimer = setInterval(tickElapsed, 1000)
  }

  const stream = {
    signal,
    clearDraft,
    pendingFocus: Promise.resolve(),
    close() {
      clearTimeout(timer)
      clearDraft()
      events?.close()
      cancelReader(stream.reader)
      controller.abort()
    }
  }
  source = stream

  function reconnect(error) {
    if (stream.replaced || signal.aborted || source !== stream) return
    stopElapsed()
    connected = false
    controls()
    const fatal = streamFatalErrors.get(error?.status)
    if (fatal) {
      closeStream()
      progress(fatal, true)
      return
    }
    console.warn('[Agy Bot] 工作台事件流断开，准备重连', error?.status || error?.message || 'eof')
    progress('连接中断，正在重连…', true)
    clearTimeout(timer)
    if (connectedAt && Date.now() - connectedAt >= 15000) delay = 500
    connectedAt = undefined
    timer = setTimeout(open, delay)
    delay = Math.min(delay * 2, 15000)
  }

  function open() {
    if (signal.aborted || document.hidden || !bot) return
    const path = '/stream?clientId=' + encodeURIComponent(clientId) + '&botId=' + encodeURIComponent(bot.id)
    if (token || window.sidecar?.fetch) {
      readHostStream(path, stream, receive).then(() => reconnect(), reconnect)
      return
    }
    events = new EventSource('/api' + path)
    for (const type of ['status', 'activity', 'delta', 'message', 'receipt', 'routine', 'bot-state', 'queue', 'tidy-up', 'plugin-update', 'error', 'done', 'replaced']) {
      events.addEventListener(type, receive)
    }
  }

  function receive(event) {
    if (source !== stream || signal.aborted) return
    if (event.type === 'replaced') {
      let reason = 'replaced'
      if (event.data) {
        try { reason = JSON.parse(event.data)?.reason || reason } catch {}
      }
      stream.replaced = true
      closeStream()
      console.warn('[Agy Bot] 工作台事件流已关闭', reason)
      progress(
        reason === 'evicted'
          ? '同时打开的工作台过多，当前实时连接已断开，切换分身或刷新可恢复'
          : '实时连接已被新连接接管，切换分身或刷新可恢复',
        true
      )
      return
    }
    if (event.type === 'error' && event.data === undefined) {
      events?.close()
      reconnect(event)
      return
    }
    if (!event.data) return
    let data
    try { data = JSON.parse(event.data) } catch {
      console.warn('[Agy Bot] 无法解析事件流消息，已跳过该帧')
      return
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    if (event.type === 'plugin-update') {
      if (data.update) applyUpdateSnapshot(data.update)
      return
    }
    if (event.type === 'bot-state' || event.type === 'routine') {
      updateBotState(data)
      if (data.run && data.botId === bot?.id) showRun(data.run)
      renderContacts()
      return
    }
    if (!bot || data.botId !== bot.id) return
    if (event.type === 'queue') {
      renderQueue(data.queue)
      if (data.error) notify(data.error)
      return
    }
    if (event.type === 'tidy-up') {
      renderTidyStatus(data.tidyUpStatus, data.error)
      if (data.message) {
        appendMessage(data.message)
        files.refreshMemory()
        refreshNotes().catch(error => notify(error.message))
      }
      return
    }
    if (event.type === 'receipt') {
      if (data.message) appendMessage(data.message)
      if (draft) $('#messages').append(draft)
      return
    }
    if (event.type !== 'status' && running !== data.runId) return
    switch (event.type) {
      case 'status':
        connectedAt ??= Date.now()
        connected = true
        running = data.runId
        bot.status = data.status
        if (Array.isArray(data.messages)) {
          renderMessages(data.messages)
          renderQueue(data.queue)
          if (bot.tidyCursor !== data.tidyUpStatus.lastMessageCursor) refreshNotes().catch(error => notify(error.message))
          renderTidyStatus(data.tidyUpStatus)
          if (data.update) applyUpdateSnapshot(data.update)
          files.refreshMemory()
          data.botStates?.forEach(updateBotState)
          // 快照到达时订阅已生效，连线或切换分身前刚完成的回复也已展示。
          if (!document.hidden && bot.unreadCount > 0) botApi('/mark-read', 'POST').catch(error => notify(error.message))
        } else if (data.userMessage) appendMessage(data.userMessage)
        if (running) {
          const label = data.activity || (data.partial ? '正在生成回复…' : '思考中…')
          createDraft(data.partial || '', label, data.startedAt || Date.now())
          progress(label)
        } else {
          clearDraft()
          pendingTrace = null
          if (data.error) progress(data.error, true)
          else progress('')
        }
        renderContacts()
        break
      case 'activity': {
        const label = typeof data.activity === 'string' && data.activity ? data.activity : '思考中…'
        if (draftStep) draftStep.textContent = label
        recordStep(label)
        progress(label)
        break
      }
      case 'delta':
        if (!draftBody || typeof data.delta !== 'string') return
        draftBody.hidden = false
        draftRaw += data.delta
        if (!draftFrame) {
          draftFrame = requestAnimationFrame(() => {
            draftFrame = 0
            if (!draftBody) return
            renderMarkdown(draftBody, draftRaw)
            $('#history').scrollTop = $('#history').scrollHeight
          })
        }
        if (draftStep) draftStep.textContent = '正在生成回复…'
        progress('正在生成回复…')
        break
      case 'message':
        if (typeof data.message?.content !== 'string') return
        if (pendingTrace) {
          const elapsed = Math.max(1, Math.floor((Date.now() - pendingTrace.startedAt) / 1000))
          const traceKey = data.message.id || data.message.createdAt
          if (traceKey) turnTraces.set(traceKey, { elapsed, steps: [...pendingTrace.steps] })
        }
        clearDraft()
        pendingTrace = null
        appendMessage(data.message)
        break
      case 'error':
        progress(data.error, true)
        break
      case 'done':
        clearDraft()
        pendingTrace = null
        running = undefined
        bot.status = 'idle'
        if (data.status !== 'error') progress(data.status === 'aborted' ? '已停止' : '回复完成')
        renderContacts()
        break
    }
    controls()
  }

  // 快速隐藏再恢复时，避免上次关闭请求晚到，误关同一页面的新流。
  if (closingStream) closingStream.then(open)
  else open()
}

function focusStream(run) {
  const stream = source
  const current = () => run === generation && source === stream && !document.hidden
  stream.clearDraft()
  resetRun()
  progress('连接中…')
  // 串行提交，避免连续切换时较早的请求最后抵达，抢回服务端焦点。
  stream.pendingFocus = stream.pendingFocus.then(async () => {
    if (!current()) return
    try {
      await api('/stream/focus', 'PUT', { clientId, botId: bot.id })
    } catch (error) {
      if (!current()) return
      if (error.code === 'STREAM_NOT_FOUND' || !error.status || error.status >= 500) return connectStream()
      if (error.status !== 404) closeStream({ notifyServer: true })
      progress(error.message, true)
    }
  })
  return stream.pendingFocus
}

// 初始化与切换分身

function updateBotState({ botId, status, unreadCount }) {
  const item = state.bots.find(item => item.id === botId)
  if (item) Object.assign(item, { status, unreadCount })
}

// 较早发出的配置请求可能晚于未读广播返回，计数只跟随事件流。
function applyConfig(item, { unreadCount, ...config }) {
  Object.assign(item, config)
}

function refreshIdentity() {
  if (!$('#empty').hidden) renderEmptyState()
  for (const avatar of all('#messages .msg-bot-avatar')) avatar.replaceChildren(createAvatar(bot, 26))
  for (const name of all('#messages .msg-bot-name')) name.textContent = bot.name
}

function renderPersona() {
  $('#personaName').value = bot.name
  $('#personaRole').value = bot.role
  $('#personaCwd').value = bot.defaultCwd
}

async function load(id) {
  const run = ++generation
  const next = await api('/bootstrap')
  if (run !== generation) return
  state = next
  if (state.update) applyUpdateSnapshot(state.update)
  await selectBot(state.bots.find(item => item.id === id) || state.bots[0])
}

async function selectBot(item) {
  const run = ++generation
  const base = item && '/bots/' + item.id
  const results = item ? await Promise.all(['', '/messages', '/memories', '/skills', '/schedules']
    .map(path => api(base + path))) : []
  if (run !== generation) return
  bot = item
  const [detail, chat, notes, catalog, plans] = results
  if (bot) Object.assign(bot, detail.bot)
  files.setBot(bot?.id)
  renderQueue([])
  lookPickerOpen = false
  closePopovers()
  $('#composer').hidden = !bot
  restoreDrawer()
  $('#composer').reset()
  resetMentions()
  renderContacts()
  if (!bot) {
    closeStream({ notifyServer: true })
    currentSkillsCount = 0
    renderSkillsQuickBadge()
    return renderMessages([])
  }
  renderPersona()
  renderTidyConfig()
  renderTidyStatus(detail.tidyUpStatus)
  $('#personaSoul').value = detail.soul || ''
  $('#query').value = ''
  $('#note').reset()
  $('#skill').reset()
  renderDrawerHeader()
  renderPlans(plans)
  renderMessages(chat.messages)
  renderMemories(notes.memories)
  renderSkills(catalog)
  if (document.hidden) return
  if (!source) return connectStream()
  // 旧关闭请求未完成时 open() 尚未发起，待其结束后会直接按最新 bot.id 建流。
  if (!closingStream) return focusStream(run)
}

// 引用目标与发送消息

const composerInput = $('#composerInput')
const targetList = $('#targets')
const mentions = new Map()
let searchTimer
let searchVersion = 0
let optionIndex = 0

function closeTargets() {
  clearTimeout(searchTimer)
  searchVersion++
  targetList.hidden = true
  targetList.replaceChildren()
  composerInput.removeAttribute('aria-activedescendant')
}

function renderMentions() {
  const list = $('#mentions')
  list.replaceChildren()
  list.hidden = !mentions.size
  let relayCount = 0
  for (const [key, target] of mentions) {
    const relay = target.mode === 'relay'
    if (relay) relayCount++
    const chip = el('div', { class: 'mention-chip' + (relay ? ' relay' : '') },
      el('span', { class: 'mention-label', title: target.name + ' · ' + key, text: '@' + target.name }),
      el('button', {
        type: 'button',
        class: 'mention-mode',
        title: relay ? '切换为只读引用' : '切换为读完传话',
        'aria-pressed': String(relay),
        text: relay ? '传话' : '只读',
        onclick: () => {
          target.mode = relay ? 'read' : 'relay'
          if (target.mode === 'relay') {
            target.preview = '正在读取最近一条消息…'
            api('/targets/read', 'POST', { targetType: target.type, targetId: target.id, maxTurns: 1, maxChars: 180 })
              .then(({ summary }) => {
                if (mentions.get(key) !== target || target.mode !== 'relay') return
                target.preview = summary || '目标暂无消息'
                renderMentions()
              }).catch(error => {
                if (mentions.get(key) !== target || target.mode !== 'relay') return
                if (target.type === 'session' && error.status === 404) {
                  target.preview = '暂无可读消息，仍可传话'
                } else {
                  target.mode = 'read'
                  notify(error.message)
                }
                renderMentions()
              })
          }
          renderMentions()
          composerInput.focus()
        }
      }),
      el('button', {
        type: 'button',
        class: 'icon-btn',
        style: 'width:18px;height:18px;',
        'aria-label': '移除引用 ' + target.name,
        onclick: () => {
          mentions.delete(key)
          renderMentions()
          composerInput.focus()
        }
      }, svgIcon('close', 11))
    )
    list.append(chip)
    if (relay) {
      list.append(el('small', { class: 'mention-preview', title: target.preview, text: '最近消息 · ' + target.preview }))
    }
  }
  $('#relayHint').hidden = !relayCount
  $('#relayHint').textContent = '发送时将把正文传给 ' + relayCount + ' 个目标并唤醒对方'
  $('#send').title = relayCount ? '确认发送传话' : '发送消息'
  $('#send').setAttribute('aria-label', $('#send').title)
}

function resetMentions() {
  closeTargets()
  mentions.clear()
  renderMentions()
}

function highlight(index) {
  const options = targetList.querySelectorAll('button.target-opt')
  if (!options.length) return
  optionIndex = (index + options.length) % options.length
  options.forEach((option, i) => option.setAttribute('aria-selected', String(i === optionIndex)))
  const selected = options[optionIndex]
  composerInput.setAttribute('aria-activedescendant', selected.id)
  selected.scrollIntoView({ block: 'nearest' })
}

function searchTargets() {
  closeTargets()
  closePopovers()
  const end = composerInput.selectionStart ?? composerInput.value.length
  const match = /(?<![\w@])@([^\s@]*)$/.exec(composerInput.value.slice(0, end))
  if (!match || !bot) return
  const version = searchVersion
  targetList.hidden = false
  targetList.append(el('strong', { class: 'group-label', text: '正在查找…' }))
  searchTimer = setTimeout(async () => {
    try {
      const query = new URLSearchParams({ currentBotId: bot.id, q: match[1] })
      const result = await api('/targets?' + query)
      if (version !== searchVersion) return
      targetList.replaceChildren()
      let count = 0
      for (const [group, items] of [['其他分身', result.bots], ['最近 AGY 会话', result.sessions]]) {
        const choices = items.filter(item => !mentions.has(item.type + ':' + item.id))
        if (!choices.length) continue
        targetList.append(el('strong', { class: 'group-label', text: group }))
        for (const item of choices) {
          const details = item.type === 'bot' ? item.engine + ' · ' + (item.role || item.id) :
            new Date(item.updatedAt).toLocaleString() + ' · ' + item.id
          const option = el('button', {
            type: 'button',
            id: 'target-' + count++,
            class: 'target-opt',
            tabindex: -1,
            role: 'option',
            onmousedown: event => event.preventDefault(),
            onclick: () => {
              if (mentions.size >= 8) return notify('一次最多引用 8 个目标')
              mentions.set(item.type + ':' + item.id, { ...item, mode: 'read' })
              composerInput.setRangeText('', match.index, end, 'end')
              closeTargets()
              renderMentions()
              composerInput.focus()
            }
          }, el('span', { class: 'truncate', text: item.name }), el('small', { class: 'truncate', text: details }))
          targetList.append(option)
        }
      }
      if (!count) targetList.append(el('strong', { class: 'group-label', text: '没有匹配的目标' }))
      highlight(0)
    } catch (error) {
      if (version === searchVersion) targetList.replaceChildren(el('strong', { class: 'group-label', text: error.message }))
    }
  }, 130)
}

$('#atTriggerBtn').onclick = () => {
  if (!bot) return
  closePopovers()
  const pos = composerInput.selectionStart ?? composerInput.value.length
  const before = composerInput.value.slice(0, pos)
  const needsAt = !/(?<![\w@])@[^\s@]*$/.test(before)
  if (needsAt) {
    const prefix = before && !/\s$/.test(before) ? ' @' : '@'
    composerInput.setRangeText(prefix, pos, pos, 'end')
  }
  composerInput.focus()
  searchTargets()
}

composerInput.oninput = searchTargets
composerInput.onclick = searchTargets

function queueButton(title, action) {
  const button = el('button', title)
  button.type = 'button'
  button.className = 'pill sm'
  on(button, 'click', action)
  return button
}

function editQueueRow(row, item, path) {
  const form = el('form')
  const input = el('textarea')
  input.setAttribute('aria-label', '编辑待发消息')
  input.className = 'textarea'
  input.rows = 2
  input.required = true
  input.value = item.content
  const refs = [...item.mentions]
  const actions = el('div')
  const save = el('button', '保存')
  save.className = 'pill sm primary'
  function cancel() {
    form.remove()
    row.querySelector('div').hidden = false
    row.querySelector('button').focus()
  }
  for (const ref of item.mentions) {
    const remove = queueButton('@' + ref.targetId + ' ×', () => {
      refs.splice(refs.indexOf(ref), 1)
      remove.remove()
    })
    remove.title = '移除引用'
    actions.append(remove)
  }
  actions.append(queueButton('取消', cancel), save)
  form.append(input, actions)
  on(form, 'submit', async () => {
    await botApi(path, 'PATCH', { content: input.value, mentions: refs, updatedAt: item.updatedAt })
    if (form.isConnected) cancel()
  })
  input.onkeydown = event => {
    if (event.isComposing) return
    if (event.key === 'Escape') { event.stopPropagation(); cancel() }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      form.requestSubmit()
    }
  }
  row.querySelector('div').hidden = true
  row.append(form)
  input.focus()
}

function renderQueue(queue = []) {
  $('#queueTray').hidden = !queue.length
  $('#queueCount').textContent = '待发队列 · ' + queue.length
  const list = $('#queueItems')
  // 保留尚未变化的行和编辑焦点。已出队或被其他窗口修改的行以服务端为准。
  const pending = new Map(queue.map(item => [item.id, item]))
  for (const row of [...list.children]) {
    if (pending.get(row.dataset.id)?.updatedAt !== row.dataset.updatedAt) row.remove()
  }
  queue.forEach((item, index) => {
    if (list.children[index]?.dataset.id === item.id) return
    const row = el('li')
    row.dataset.id = item.id
    row.dataset.updatedAt = item.updatedAt
    const path = '/queue/' + encodeURIComponent(item.id)
    const line = el('div')
    const refs = item.mentions.map(ref => (ref.mode === 'relay' || ref.relayMessage ? '传话 ' : '') + '@' + ref.targetId)
    const preview = el('span', [...refs, item.content].join(' '))
    preview.title = preview.textContent
    line.append(preview,
      queueButton('加塞', () => botApi(path + '/steer', 'POST')),
      queueButton('编辑', () => editQueueRow(row, item, path)),
      queueButton('移除', () => botApi(path, 'DELETE')))
    row.append(line)
    list.insertBefore(row, list.children[index] || null)
  })
}

submit('#composer', async ({ content }, form) => {
  if (!bot || saving || !connected) return
  closePopovers()
  const active = bot
  const selected = [...mentions.values()].map(({ type, id, mode }) => ({ type, id, mode }))
  const relay = selected.some(target => target.mode === 'relay')
  if (relay && !running) progress('正在投递…')
  let result
  try {
    result = await botApi('/messages', 'POST', { content, stream: true, mentions: selected })
  } finally {
    if (active === bot && relay && !running) progress('')
  }
  if (active !== bot) return
  if (form.elements.content.value === content) form.elements.content.value = ''
  resetMentions()
  if ((result.item ?? result.userMessage).content !== content) notify('已遮蔽敏感内容')
  form.elements.content.focus()
})
on($('#stop'), 'click', async () => {
  if (!running) return
  const runId = running
  await botApi('/abort', 'POST', { runId })
  if (running === runId) progress('正在停止…')
})

composerInput.onkeydown = event => {
  if (event.isComposing) return
  if (!targetList.hidden) {
    if (event.key === 'Escape') { event.preventDefault(); closeTargets(); return }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      highlight(optionIndex + (event.key === 'ArrowUp' ? -1 : 1))
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      targetList.querySelector('button[aria-selected=true]')?.click()
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    $('#composer').requestSubmit()
  }
}

// 人设、记忆、技能与巡检

submit('#personaForm', async ({ name, role, defaultCwd, soul }) => {
  if (!bot) return
  const active = bot
  const [updated, savedSoul] = await Promise.all([
    botApi('', 'PATCH', { name, role, defaultCwd }),
    botApi('/soul', 'PUT', { soul })
  ])
  applyConfig(active, updated.bot)
  if (active === bot) {
    $('#personaSoul').value = savedSoul.soul
    renderContacts()
    renderDrawerHeader()
    refreshIdentity()
  }
  notify('已保存人设与资料')
})

$('#deleteBot').onclick = () => {
  if (!bot) return
  const { id, name } = bot
  confirmDelete('删除「' + name + '」？',
    '对话、四件套和分身专属工作目录将一起删除。自选的外部目录和全局用户档案会保留。', async () => {
      await api('/bots/' + id, 'DELETE')
      files.forget(id)
      await load()
    })
}

function renderTidyConfig() {
  const { on, every, at } = bot.tidyUp
  $('#tidyOn').checked = on
  $('#tidyEvery').value = every
  $('#tidyAt').value = at
  $('#tidyEvery').disabled = $('#tidyAt').disabled = !on
}

function renderTidyStatus({ running, lastRunAt, lastMessageCursor }, error) {
  bot.tidyCursor = lastMessageCursor
  const time = lastRunAt && new Date(lastRunAt).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  })
  const last = time ? '上次整理 ' + time : '尚未整理'
  $('#tidyStatus').textContent = [error || (running && '整理中…'), last].filter(Boolean).join('\n')
  $('#tidyStatus').classList.toggle('failed', Boolean(error))
  $('#tidyNow').disabled = running
}

on($('#tidyUp'), 'change', async () => {
  const active = bot
  const tidyUp = { on: $('#tidyOn').checked, every: $('#tidyEvery').value, at: $('#tidyAt').value }
  if (!$('#tidyAt').reportValidity()) return renderTidyConfig()
  $('#tidyUp').disabled = true
  try {
    const updated = await botApi('', 'PATCH', { tidyUp })
    active.tidyUp = updated.bot.tidyUp
    if (bot === active) notify('已保存整理设置')
  } finally {
    $('#tidyUp').disabled = false
    if (bot === active) renderTidyConfig()
  }
})

on($('#tidyNow'), 'click', async () => {
  const active = bot
  const result = await botApi('/tidy-up/run', 'POST')
  if (active !== bot) return
  if (result.reason) notify(result.reason)
  else if (result.message && !document.getElementById('tidy-' + result.message.id)) appendMessage(result.message)
})

function renderMemories(notes) {
  const list = $('#results')
  list.replaceChildren()
  if (!notes.length) {
    list.append(el('div', { class: 'inset-empty', text: $('#query').value ? '没有匹配的记忆' : '还没有私有记忆' }))
    return
  }
  for (const note of notes) {
    const remove = el('button', {
      type: 'button',
      class: 'icon-btn',
      style: 'width:24px;height:24px;',
      'aria-label': '删除记忆',
      onclick: () => confirmDelete('删除这条记忆？', note.content, async () => {
        await botApi('/memories/' + note.id, 'DELETE')
        await refreshNotes()
      })
    }, svgIcon('trash', 13))
    list.append(el('div', { class: 'inset-row memory-row' },
      el('span', { class: 'mem-text', text: note.content }),
      remove
    ))
  }
}

async function refreshNotes() {
  if (!bot) return
  const active = bot
  const q = $('#query').value
  const result = await botApi('/memories?q=' + encodeURIComponent(q))
  if (bot === active && q === $('#query').value) renderMemories(result.memories)
}
on($('#query'), 'input', refreshNotes)

submit('#note', async (data, form) => {
  if (!bot) return
  const active = bot
  await botApi('/memories', 'POST', data)
  if (bot !== active) return
  form.reset()
  $('#query').value = ''
  await refreshNotes()
  notify('已添加记忆')
})

on($('#editDoc'), 'click', async () => {
  if (!bot) return
  const active = bot
  const { memoryDoc } = await botApi('')
  if (active !== bot) return
  edit('编辑私有记忆（MEMORY.md）', parent => {
    addField(parent, '用空行分隔不同的记忆条目', 'memoryDoc', memoryDoc, 'textarea')
  }, async data => {
    await botApi('/memory-doc', 'PUT', data)
    await refreshNotes()
  })
})

function renderSkills({ skills, mountedSkills }) {
  currentSkillsCount = (mountedSkills || []).length
  renderSkillsQuickBadge()
  const list = $('#mounts')
  list.replaceChildren()
  if (!skills.length) {
    list.append(el('div', { class: 'inset-empty', text: '还没有专属技能，在下方创建一个即可挂载。' }))
    return
  }
  for (const skill of skills) {
    const mounted = mountedSkills.includes(skill.name)
    const toggle = el('button', {
      type: 'button',
      class: 'switch',
      role: 'switch',
      'aria-checked': String(mounted),
      'aria-label': '挂载技能 ' + skill.name
    }, el('span', { class: 'switch-thumb' }))
    on(toggle, 'click', async () => {
      const active = bot
      const nextOn = toggle.getAttribute('aria-checked') !== 'true'
      toggle.setAttribute('aria-checked', String(nextOn))
      const selected = [...list.querySelectorAll('.switch[aria-checked="true"]')]
        .map(btn => btn.dataset.skillName)
      const switches = list.querySelectorAll('.switch')
      switches.forEach(item => { item.disabled = true })
      try {
        const result = await botApi('/skills/mounted', 'PUT', { mountedSkills: selected })
        applyConfig(active, result.bot)
        if (active !== bot) return
        currentSkillsCount = (result.bot.mountedSkills || []).length
        renderSkillsQuickBadge()
      } catch (error) {
        toggle.setAttribute('aria-checked', String(!nextOn))
        throw error
      } finally {
        switches.forEach(item => { item.disabled = false })
      }
    })
    toggle.dataset.skillName = skill.name
    list.append(el('div', { class: 'inset-row' },
      el('div', { class: 'skill-meta' },
        el('span', { class: 'skill-name truncate', text: skill.name }),
        el('span', { class: 'skill-summary truncate', text: skill.summary || 'SKILL.md' })
      ),
      toggle
    ))
  }
}

submit('#skill', async (data, form) => {
  if (!bot) return
  const active = bot
  await botApi('/skills', 'POST', data)
  if (active !== bot) return
  form.reset()
  $('#skillCreateBox').open = false
  const catalog = await botApi('/skills')
  if (active === bot) renderSkills(catalog)
  notify('已创建技能')
})

const statuses = {
  success: '成功', failed: '失败', skipped_precheck: '跳过 · 前置条件未满足',
  skipped_overlap: '跳过 · 上一轮未结束', skipped_busy: '跳过 · 分身忙碌', cancelled: '已停止'
}
const triggers = { stdout_changed: '输出变化', exit_nonzero: '非零退出' }

function checkSettings(plan) {
  return typeof plan.precheck === 'string' ? { command: plan.precheck } : plan.precheck || {}
}

function runLabel(run) {
  const status = statuses[run.status] || run.status
  const webhook = { pending: '投递中', failed: '投递失败', success: '已投递' }[run.webhookStatus]
  return [status, new Date(run.timestamp).toLocaleString(), webhook, run.webhookDetail].filter(Boolean).join(' · ')
}

function showRun(run) {
  const card = planRows.get(run.scheduleId)
  if (!card || (card.latest?.timestamp > run.timestamp && card.latest.id !== run.id)) return
  card.latest = run
  card.status.textContent = runLabel(run)
  card.status.classList.toggle('failed', run.status === 'failed' || run.webhookStatus === 'failed')
  card.history.hidden = true
}

async function savePlans(items) {
  const active = bot
  const result = await botApi('/schedules', 'PUT', { schedules: items })
  if (active === bot) renderPlans(result)
}

function editPlan(plan = {}) {
  const pre = checkSettings(plan)
  edit(plan.id ? '编辑巡检计划' : '新建巡检计划', parent => {
    addField(parent, '名称', 'name', plan.name || '', 'text', true)
    addField(parent, '启用自动巡检', 'enabled', plan.enabled, 'checkbox')

    const cronInput = addField(parent, 'Cron 表达式（分 时 日 月 星期）', 'cron', plan.cron ?? '0 9 * * *', 'text', true)
    const presetBar = el('div', { class: 'cron-presets' })
    const syncPresets = value => {
      for (const btn of presetBar.querySelectorAll('button')) {
        const match = btn.dataset.cron ? btn.dataset.cron === value : !CRON_PRESETS.some(p => p.cron && p.cron === value)
        btn.classList.toggle('active', match)
      }
    }
    for (const preset of CRON_PRESETS) {
      presetBar.append(el('button', {
        type: 'button',
        class: 'pill sm cron-preset',
        dataset: { cron: preset.cron },
        text: preset.label,
        onclick: () => {
          if (preset.cron) cronInput.value = preset.cron
          else cronInput.focus()
          syncPresets(cronInput.value)
        }
      }))
    }
    cronInput.addEventListener('input', () => syncPresets(cronInput.value))
    cronInput.parentElement.insertBefore(presetBar, cronInput)
    syncPresets(cronInput.value)

    addField(parent, '时区', 'timezone', plan.timezone ?? 'Asia/Shanghai', 'text', true)
    const cmd = addField(parent, '前置检查命令（可选）', 'command', pre.command || '')
    cmd.placeholder = 'git status --porcelain'
    parent.append(el('p', { class: 'helper-text', text: '命令以本机用户权限执行，不受引擎沙箱限制。仅填写可信命令，勿包含凭据。' }))

    const select = el('select', { class: 'select', name: 'triggerOn' })
    for (const [key, title] of Object.entries(triggers)) select.add(new Option(title, key))
    select.value = pre.triggerOn || 'stdout_changed'
    parent.append(el('div', {}, el('label', { class: 'field-label', text: '唤醒条件' }), select))

    const timeout = addField(parent, '前置检查超时（毫秒）', 'timeoutMs', pre.timeoutMs ?? 15000, 'number', true)
    timeout.min = 1
    timeout.max = 60000
    addField(parent, '专属技能标识（可选）', 'skill', plan.skill || '')
    const promptArea = addField(parent, '巡检要求', 'prompt', plan.prompt || '', 'textarea')
    promptArea.rows = 3
    addField(parent, 'Webhook URL（可选，将发送巡检摘要）', 'webhookUrl', plan.webhookUrl || '', 'url')
  }, async ({ command, triggerOn, timeoutMs, enabled, ...fields }) => {
    const updated = {
      ...fields,
      id: plan.id || crypto.randomUUID(),
      enabled: Boolean(enabled),
      precheck: { command, triggerOn, timeoutMs: Number(timeoutMs) }
    }
    await savePlans(plan.id ? schedules.map(item => item === plan ? updated : item) : [...schedules, updated])
  })
}

function renderPlans({ schedules: items, latestRuns }) {
  schedules = items
  planRows.clear()
  const list = $('#items')
  list.replaceChildren()
  if (!items.length) {
    list.append(el('div', { class: 'inset-group' }, el('div', { class: 'inset-empty', text: '还没有定时计划，新建后可先手动运行一次。' })))
    return
  }
  for (const plan of items) {
    const base = '/schedules/' + encodeURIComponent(plan.id)
    const toggle = el('button', {
      type: 'button',
      class: 'switch',
      role: 'switch',
      'aria-checked': String(plan.enabled),
      'aria-label': '启用 ' + plan.name
    }, el('span', { class: 'switch-thumb' }))
    on(toggle, 'click', async () => {
      const nextOn = !plan.enabled
      toggle.setAttribute('aria-checked', String(nextOn))
      toggle.disabled = true
      try {
        await savePlans(items.map(item => item === plan ? { ...plan, enabled: nextOn } : item))
      } catch (error) {
        toggle.setAttribute('aria-checked', String(!nextOn))
        toggle.disabled = false
        throw error
      }
    })

    const pre = checkSettings(plan)
    const badges = el('div', { class: 'plan-badges' },
      el('span', { class: 'plan-badge mono', text: plan.cron + ' · ' + plan.timezone }),
      el('span', { class: 'plan-badge', text: pre.command ? '前置 · ' + (triggers[pre.triggerOn || 'stdout_changed'] || '') : '直跑' })
    )
    const status = el('small', { class: 'plan-status', text: '尚未运行' })
    const skipCheck = pre.command ? el('input', { type: 'checkbox' }) : null
    const skipLabel = skipCheck ? el('label', { class: 'inline-check' }, skipCheck, el('span', { text: '本次跳过前置检查' })) : null
    const history = el('div', { class: 'plan-history', hidden: true })
    const runBtn = el('button', { type: 'button', class: 'pill primary sm' }, svgIcon('play', 10), el('span', { text: '立即运行' }))
    const recordsBtn = el('button', { type: 'button', class: 'pill sm', text: '历史' })
    const modifyBtn = el('button', { type: 'button', class: 'pill sm', text: '编辑' })
    const removeBtn = el('button', { type: 'button', class: 'pill sm danger', text: '删除' })

    on(runBtn, 'click', async () => {
      const active = bot
      runBtn.disabled = true
      runBtn.lastChild.textContent = '运行中…'
      try {
        const result = await botApi(base + '/run', 'POST', { skipPrecheck: Boolean(skipCheck?.checked) })
        if (active === bot) showRun(result.run)
      } finally {
        if (skipCheck) skipCheck.checked = false
        runBtn.disabled = false
        runBtn.lastChild.textContent = '立即运行'
      }
    })
    on(recordsBtn, 'click', async () => {
      if (!history.hidden) { history.hidden = true; return }
      const active = bot
      const selected = generation
      const { runs } = await botApi(base + '/runs')
      if (selected !== generation || active !== bot || !history.isConnected) return
      history.replaceChildren()
      for (const row of runs) {
        history.append(el('b', { text: runLabel(row) }), el('p', { text: row.summary || '' }))
      }
      if (!runs.length) history.append(el('small', { class: 'helper-text', text: '暂无运行记录' }))
      history.hidden = false
    })
    modifyBtn.onclick = () => editPlan(plan)
    removeBtn.onclick = () => confirmDelete('删除「' + plan.name + '」？', '将停止后续调度，已归档的对话会保留。',
      () => savePlans(items.filter(item => item !== plan)))

    const card = el('div', { class: 'plan-card' },
      el('div', { class: 'plan-head' }, el('span', { class: 'plan-title truncate', text: plan.name }), toggle),
      badges,
      pre.command ? el('small', { class: 'helper-text mono truncate', text: pre.command + ' (' + (pre.timeoutMs || 15000) + ' ms)' }) : null,
      status,
      skipLabel,
      el('div', { class: 'plan-actions' }, runBtn, recordsBtn, modifyBtn, removeBtn),
      history
    )
    list.append(card)
    planRows.set(plan.id, { status, history })
  }
  latestRuns.forEach(showRun)
}

$('#addPlan').onclick = () => editPlan()

// 插件版本检测与一键更新

function formatUpdateTime(iso) {
  if (!iso) return '尚未检查'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '尚未检查'
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function buildUpdateWarnings(snap) {
  const warnings = []
  if (snap?.busy?.busy) {
    const botsText = snap.busy.affectedBots?.length ? `（涉及：${snap.busy.affectedBots.join('、')}）` : ''
    warnings.push(`当前有任务正在运行：${snap.busy.reasons.join('，')}${botsText}。立即更新将中断当前任务并重启插件。`)
  }
  if (snap?.isLocalSource) {
    warnings.push('检测到当前插件来自本地开发分支或非官方源码目录。一键更新将从 GitHub 重新安装并覆盖本地开发版。')
  }
  return warnings
}

function renderUpdateTriggers() {
  const snap = updateState
  const ver = snap?.currentVersion ? 'v' + snap.currentVersion : 'v—'
  const highlight = Boolean(snap?.showHighlight)
  const applying = Boolean(snap?.applying)

  const railBtn = $('#updateBtn')
  const main = el('span', { class: 'update-btn-main' }, svgIcon('update', 14), el('span', { class: 'update-btn-ver', text: ver }))
  let badge = null
  if (applying) badge = el('span', { class: 'update-badge', text: '更新中…' })
  else if (highlight && snap.latestRelease?.version) badge = el('span', { class: 'update-badge', text: 'v' + snap.latestRelease.version })
  else if (snap?.checking) badge = el('span', { class: 'update-btn-ver', text: '检查中…' })
  railBtn.replaceChildren(main, ...(badge ? [badge] : []))
  railBtn.classList.toggle('has-update', highlight || applying)
  railBtn.title = applying
    ? '插件正在更新并准备重载…'
    : highlight && snap.latestRelease?.version
      ? `发现新版本 v${snap.latestRelease.version}，点击查看更新日志`
      : `当前版本 ${ver}，点击检查更新`

  const compactBtn = $('#compactUpdateBtn')
  compactBtn.classList.toggle('has-update', highlight || applying)
  compactBtn.title = railBtn.title
  compactBtn.setAttribute('aria-label', railBtn.title)
}

function renderUpdateDialog() {
  const snap = updateState
  if (!snap) return

  const summary = $('#updateSummary')
  const verLine = el('div', { class: 'update-ver-line' },
    el('span', { class: 'update-ver-chip', text: '当前 v' + snap.currentVersion })
  )
  if (snap.hasUpdate && snap.latestRelease?.version) {
    verLine.append(
      el('span', { text: '→' }),
      el('span', { class: 'update-ver-chip latest', text: '最新 v' + snap.latestRelease.version })
    )
  } else if (snap.latestRelease?.version) {
    verLine.append(el('span', { class: 'update-meta', text: '已是最新版本' }))
  }
  const metaParts = ['上次检查：' + formatUpdateTime(snap.lastCheckedAt)]
  if (snap.skipped && snap.skippedVersion) metaParts.push('已跳过 v' + snap.skippedVersion)
  if (snap.isLocalSource) metaParts.push('本地源码安装')
  summary.replaceChildren(verLine, el('div', { class: 'update-meta', text: metaParts.join(' · ') }))

  const feedback = $('#updateFeedback')
  const copyBtn = $('#updateCopyCmdBtn')
  feedback.className = 'update-feedback'
  feedback.replaceChildren()
  copyBtn.hidden = true
  if (snap.applying) {
    feedback.hidden = false
    feedback.classList.add('warn')
    feedback.textContent = '正在执行插件禁用、重装与重新启用，Sidecar 重载完成后将自动刷新工作台…'
  } else if (snap.lastError) {
    feedback.hidden = false
    feedback.classList.add('error')
    feedback.textContent = snap.lastError
  } else if (snap.lastResult?.status === 'failed' && snap.lastResult.error) {
    feedback.hidden = false
    feedback.classList.add('error')
    const cmd = snap.lastResult.installCommand || snap.installCommand
    feedback.append(
      el('div', { text: '上次更新未完成：' + snap.lastResult.error }),
      el('code', { class: 'update-cmd', text: cmd })
    )
    copyBtn.hidden = false
  } else if (snap.notice) {
    feedback.hidden = false
    feedback.textContent = snap.notice
  } else {
    feedback.hidden = true
  }

  const warnings = updateConfirmState?.warnings?.length ? updateConfirmState.warnings : (snap.hasUpdate ? buildUpdateWarnings(snap) : [])
  const needConfirm = Boolean(snap.hasUpdate && !snap.applying && warnings.length)
  const confirmBox = $('#updateConfirmBox')
  confirmBox.hidden = !needConfirm
  if (needConfirm) {
    $('#updateWarnList').replaceChildren(...warnings.map(text => el('li', { text })))
  } else {
    $('#updateConfirmCheck').checked = false
  }

  const notesWrap = $('#updateNotesWrap')
  const release = snap.latestRelease
  if (release) {
    notesWrap.hidden = false
    const notesNode = $('#updateNotes')
    notesNode.replaceChildren()
    renderMarkdown(notesNode, release.body || '本次发布未附带更新说明。')
    const link = $('#updateReleaseLink')
    const safeUrl = safeExternalUrl(release.url) || safeExternalUrl(snap.repoUrl)
    if (safeUrl) {
      link.href = safeUrl
      link.hidden = false
    } else {
      link.hidden = true
    }
  } else {
    notesWrap.hidden = true
  }

  $('#updateAutoCheck').checked = Boolean(snap.autoCheck)
  $('#updateCheckBtn').disabled = Boolean(snap.checking || snap.applying)
  $('#updateCheckBtn').textContent = snap.checking ? '检查中…' : '重新检查'

  const skipBtn = $('#updateSkipBtn')
  if (snap.hasUpdate && release?.version && !snap.applying) {
    skipBtn.hidden = false
    skipBtn.textContent = snap.skipped ? '恢复新版提示' : '跳过此版本'
  } else {
    skipBtn.hidden = true
  }

  const applyBtn = $('#updateApplyBtn')
  const canApply = Boolean(snap.hasUpdate && !snap.applying && !snap.checking)
  applyBtn.disabled = !canApply || (needConfirm && !$('#updateConfirmCheck').checked)
  applyBtn.textContent = snap.applying
    ? '更新重载中…'
    : needConfirm
      ? '确认并一键更新'
      : '一键更新'
}

function normalizeVer(raw) {
  return String(raw || '').trim().replace(/^[vV]/, '').split('+')[0]
}

function applyUpdateSnapshot(next) {
  if (!next || typeof next !== 'object') return
  const prev = updateState
  if (prev && (
    prev.latestRelease?.version !== next.latestRelease?.version ||
    Boolean(prev.busy?.busy) !== Boolean(next.busy?.busy) ||
    Boolean(prev.isLocalSource) !== Boolean(next.isLocalSource)
  )) {
    updateConfirmState = null
  }
  updateState = next
  renderUpdateTriggers()
  if ($('#updateDialog')?.open) renderUpdateDialog()
}

function stopUpdateReloadWatch() {
  if (updateReloadTimer) {
    clearTimeout(updateReloadTimer)
    updateReloadTimer = null
  }
}
window.addEventListener('pagehide', stopUpdateReloadWatch)

function watchUpdateReload(fromVersion) {
  stopUpdateReloadWatch()
  const deadline = Date.now() + 240_000
  const baseline = normalizeVer(fromVersion)
  let sawDisconnect = false

  async function poll() {
    if (Date.now() > deadline) {
      stopUpdateReloadWatch()
      notify('等待自动重载超时，可手动刷新页面或复制安装命令核查')
      const copyBtn = $('#updateCopyCmdBtn')
      if (copyBtn) copyBtn.hidden = false
      try {
        applyUpdateSnapshot(await api('/update'))
      } catch { /* Sidecar 可能仍在重启 */ }
      return
    }
    const probe = new AbortController()
    const probeTimeout = setTimeout(() => probe.abort(), 4000)
    try {
      const healthRes = await requestApi('/health', 'GET', undefined, probe.signal)
      clearTimeout(probeTimeout)
      if (healthRes.ok) {
        const health = await healthRes.json()
        if (health.version && normalizeVer(health.version) !== baseline) {
          stopUpdateReloadWatch()
          notify('已更新至 v' + normalizeVer(health.version) + '，正在刷新工作台…')
          setTimeout(() => window.location.reload(), 300)
          return
        }
        const snap = await api('/update')
        applyUpdateSnapshot(snap)
        if (!snap.applying) {
          if (snap.lastResult?.status === 'failed') {
            stopUpdateReloadWatch()
            notify('更新失败，请查看弹窗内的错误说明与安装命令')
            return
          }
          if (snap.lastResult?.status === 'succeeded') {
            stopUpdateReloadWatch()
            notify('插件重载完成，正在刷新工作台…')
            setTimeout(() => window.location.reload(), 300)
            return
          }
          if (sawDisconnect) {
            stopUpdateReloadWatch()
            notify('插件已重新连接，但未能确认更新结果，请核对当前版本号')
            return
          }
        }
      } else if (healthRes.status === 401 || healthRes.status === 403) {
        stopUpdateReloadWatch()
        if (sawDisconnect) {
          notify('插件已重启，正在刷新会话…')
          setTimeout(() => window.location.reload(), 300)
        } else {
          notify('会话已过期，请重新打开工作台查看更新结果')
        }
        return
      } else if (healthRes.status >= 502 && healthRes.status <= 504) {
        sawDisconnect = true
      }
    } catch {
      clearTimeout(probeTimeout)
      sawDisconnect = true
    }
    updateReloadTimer = setTimeout(poll, 1500)
  }

  updateReloadTimer = setTimeout(poll, 1500)
}

async function openUpdateDialog() {
  updateConfirmState = null
  $('#updateConfirmCheck').checked = false
  if (updateState) renderUpdateDialog()
  $('#updateDialog').showModal()
  try {
    applyUpdateSnapshot(await api('/update'))
  } catch (error) {
    const feedback = $('#updateFeedback')
    feedback.hidden = false
    feedback.className = 'update-feedback error'
    feedback.textContent = '获取更新状态失败：' + error.message
    notify(error.message)
  }
}

$('#updateConfirmCheck').onchange = () => renderUpdateDialog()
on($('#updateBtn'), 'click', openUpdateDialog)
on($('#compactUpdateBtn'), 'click', openUpdateDialog)

on($('#updateCheckBtn'), 'click', async () => {
  if (updateState) {
    updateState = { ...updateState, checking: true }
    renderUpdateTriggers()
    renderUpdateDialog()
  }
  try {
    const snap = await api('/update/check', 'POST', {})
    updateConfirmState = null
    applyUpdateSnapshot(snap)
  } catch (error) {
    if (updateState) {
      updateState = { ...updateState, checking: false }
      renderUpdateTriggers()
      renderUpdateDialog()
    }
    throw error
  }
})

on($('#updateAutoCheck'), 'change', async e => {
  const input = e.target
  input.disabled = true
  try {
    const snap = await api('/update/preferences', 'PATCH', { autoCheck: input.checked })
    applyUpdateSnapshot(snap)
    notify(snap.autoCheck ? '已开启自动检查更新' : '已关闭自动检查更新')
  } finally {
    input.disabled = false
    renderUpdateDialog()
  }
})

on($('#updateSkipBtn'), 'click', async () => {
  if (!updateState?.latestRelease?.version) return
  const nextSkip = updateState.skipped ? null : updateState.latestRelease.version
  const snap = await api('/update/preferences', 'PATCH', { skippedVersion: nextSkip })
  applyUpdateSnapshot(snap)
  notify(nextSkip ? '已跳过 v' + nextSkip : '已恢复新版本提示')
})

on($('#updateCopyCmdBtn'), 'click', async () => {
  const cmd = updateState?.lastResult?.installCommand || updateState?.installCommand || 'agy plugin install https://github.com/hinson0/agy-bot'
  try {
    await navigator.clipboard.writeText(cmd)
    notify('已复制：' + cmd)
  } catch {
    notify('请手动复制：' + cmd)
  }
})

on($('#updateApplyBtn'), 'click', async () => {
  if (!updateState?.hasUpdate) return
  const confirmed = $('#updateConfirmCheck').checked
  const body = {
    confirmBusy: confirmed && Boolean(updateState.busy?.busy || updateConfirmState?.requireBusyConfirm),
    confirmLocalSource: confirmed && Boolean(updateState.isLocalSource || updateConfirmState?.requireLocalSourceConfirm),
    targetVersion: updateState.latestRelease?.version
  }
  const fromVersion = updateState.currentVersion
  try {
    const res = await api('/update/apply', 'POST', body)
    updateConfirmState = null
    applyUpdateSnapshot(res.update)
    notify('正在后台更新插件，完成后将自动刷新…')
    watchUpdateReload(fromVersion)
  } catch (error) {
    if (error.status === 409 && error.payload?.code === 'CONFIRM_REQUIRED') {
      updateConfirmState = error.payload
      if (updateState) {
        updateState = {
          ...updateState,
          busy: error.payload.busy ?? updateState.busy,
          isLocalSource: error.payload.isLocalSource ?? updateState.isLocalSource
        }
      }
      $('#updateConfirmCheck').checked = false
      renderUpdateDialog()
      notify('请先确认风险提示再继续更新')
      return
    }
    if (error.status === 409 && error.payload?.code === 'ALREADY_APPLYING') {
      try { applyUpdateSnapshot(await api('/update')) } catch { /* 保留原提示 */ }
      watchUpdateReload(fromVersion)
      notify(error.message)
      return
    }
    if (error.status === 409 && error.payload?.code === 'VERSION_CHANGED') {
      updateConfirmState = null
      try { applyUpdateSnapshot(await api('/update')) } catch { /* 保留原提示 */ }
      notify(error.message)
      return
    }
    throw error
  }
})

// 启动

const files = createFileWorkspace({
  api, notify,
  revealCanvas() {
    if (narrowQuery.matches) setDrawer(false)
  },
  async afterSave(result, ownerId) {
    const active = state.bots.find(item => item.id === ownerId)
    if (!active) return
    if (result.bot) {
      applyConfig(active, result.bot)
      renderContacts()
    }
    if (bot !== active) return
    if (result.bot) {
      renderTidyConfig()
      renderPersona()
      refreshIdentity()
      renderDrawerHeader()
      if (activePopover === 'runtime') renderRuntimePopover()
      if (activePopover === 'perm') renderPermPopover()
    }
    if (result.path === 'SOUL.md') $('#personaSoul').value = result.content
    if (result.path === 'MEMORY.md') await refreshNotes()
    if (result.schedules) renderPlans(result)
    if (result.bot || result.path.startsWith('skills/')) {
      const catalog = await botApi('/skills')
      if (bot === active) renderSkills(catalog)
    }
  }
})

load().catch(error => notify(error.message))

api('/engines').then(result => {
  engines = result.engines
  renderContacts()
  if (activePopover === 'runtime') renderRuntimePopover()
  if ($('#createDialog').open) $('#createBody .create-engine').replaceWith(createEngineFields(createDraft))
}).catch(error => {
  engineError = 'Provider 探测请求失败：' + error.message
  renderRuntimeTrigger()
})

// 隐藏的工作台不占用查看订阅，重新可见时用全量快照补齐离开期间的变化。
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeStream({ notifyServer: true })
  else if (bot && !source) connectStream()
})
window.addEventListener('pagehide', () => closeStream({ notifyServer: true, unloading: true }))
window.addEventListener('pageshow', event => {
  if (event.persisted && !source && !document.hidden && bot) connectStream()
})
