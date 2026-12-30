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
const element = (tag, text = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}
const csrf = $('meta[name=agy-bot-csrf]').content
const rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
  ? (window.__ANTIGRAVITY_SIDECAR_SEARCH__.startsWith('?') ? window.__ANTIGRAVITY_SIDECAR_SEARCH__ : '?' + window.__ANTIGRAVITY_SIDECAR_SEARCH__)
  : location.search
const token = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token || new URLSearchParams(rawSearch).get('token')
if (token && location.protocol === 'http:') {
  const url = new URL(location.href)
  url.searchParams.delete('token')
  history.replaceState(history.state, '', url)
}
const permissions = { 'read-only': '只读', 'workspace-write': '工作区可写', 'full-access': '完全访问' }
const output = $('output')
let toastTimer
let state
let bot
let generation = 0
let engines
let engineError = ''
let source
let running
let saving = false
let connected = false

function notify(text) {
  clearTimeout(toastTimer)
  const container = $('dialog[open]') || document.body
  container.append(output)
  output.textContent = text
  output.hidden = false
  toastTimer = setTimeout(() => { output.hidden = true }, 2800)
}

function requestApi(path, method = 'GET', data, signal) {
  const headers = { 'X-Agy-Bot-Csrf': csrf, 'Content-Type': 'application/json' }
  if (token) headers['X-Sidecar-Token'] = token
  const request = window.sidecar?.fetch || window.fetch.bind(window)
  return request('/api' + path, {
    method, headers, credentials: 'same-origin', body: JSON.stringify(data), signal
  })
}

async function api(path, method, data) {
  const response = await requestApi(path, method, data)
  let result
  try { result = await response.json() } catch {
    throw new Error('工作台返回了无效响应（HTTP ' + response.status + '）')
  }
  if (!response.ok) throw Object.assign(new Error(result?.error || '请求失败（HTTP ' + response.status + '）'), { status: response.status })
  const sync = path === '/sync-host' ? result : result?.sync
  if (sync) {
    const warning = $('#syncWarning')
    warning.hidden = sync.ok
    warning.textContent = sync.ok ? '' : '宿主同步失败。' + (sync.errors?.[0] || '请检查插件目录权限。')
    if (!sync.ok) notify(warning.textContent)
  }
  return result
}

function on(node, event, action) {
  node.addEventListener(event, async e => {
    if (event === 'submit') e.preventDefault()
    if (node.dataset.busy) return
    const submit = event === 'submit' || event === 'click'
    if (submit) node.dataset.busy = 'true'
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

function field(parent, title, name, value = '', type = 'text', required = false) {
  const label = element('label', title)
  const input = element(type === 'textarea' ? 'textarea' : 'input')
  input.name = name
  input.required = required
  if (type === 'textarea') input.rows = 7
  else input.type = type
  if (type === 'checkbox') {
    input.checked = Boolean(value)
    label.className = 'inline'
    label.prepend(input)
  } else {
    input.value = value
    label.append(input)
  }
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
submit('#editor form', async data => {
  await saveEditor(data)
  $('#editor').close()
  notify('已保存')
})
for (const button of all('.cancel')) button.onclick = () => button.closest('dialog').close()

const confirmBox = $('#confirm')
const consent = $('#confirm input')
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

const narrow = matchMedia('(width < 900px)')
const panelKey = 'agy-bot:right-panel-open'
let widePanelOpen = false
try {
  widePanelOpen = localStorage.getItem(panelKey) === 'true'
} catch { /* 宿主禁止本地存储时，仍保留本次打开期间的选择。 */ }

function renderPanel(open) {
  $('#drawer').inert = !open
  $('#open').setAttribute('aria-expanded', open)
  const modal = narrow.matches && open
  $('#shade').hidden = !modal
  $('main').inert = modal
}
function drawer(open) {
  if (!narrow.matches) {
    widePanelOpen = open
    try {
      localStorage.setItem(panelKey, String(open))
    } catch { /* 受限的 Webview 只使用内存。 */ }
  }
  renderPanel(open)
  if (open && narrow.matches) $('#close').focus()
  if (!open) $('#open').focus()
}
function restorePanel() {
  renderPanel(!narrow.matches && widePanelOpen)
}
restorePanel()
narrow.addEventListener('change', restorePanel)
$('#open').onclick = () => drawer($('#drawer').inert)
$('#shade').onclick = $('#close').onclick = () => drawer(false)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('dialog[open]') && !$('#shade').hidden) drawer(false)
})

for (const button of all('#tabs button')) {
  button.onclick = () => {
    for (const tab of all('#tabs button')) {
      tab.setAttribute('aria-pressed', tab === button)
      $('#' + tab.dataset.tab).hidden = tab !== button
    }
  }
}

for (const button of all('.new')) {
  button.onclick = () => edit('新建常驻分身', parent => {
    field(parent, '名称', 'name', '', 'text', true)
    field(parent, '标识（可选，留空自动生成）', 'botId')
    const role = field(parent, '职责简介（可选，显示在列表副标题）', 'role')
    role.placeholder = '例如：每日汇总 AI 新闻 / 检查构建与测试结果'
    const fields = element('fieldset')
    fields.className = 'engine-fields'
    const defaults = { engine: engines?.[0]?.id || 'agy', permissionMode: 'read-only' }
    renderEngineFields(fields, defaults)
    fields.onchange = ({ target }) => {
      if (target.name === 'engine') renderEngineFields(fields, { ...defaults, engine: target.value })
    }
    parent.append(fields)
    const soul = field(parent, '人设与禁区（可选）', 'soul', '', 'textarea')
    soul.rows = 3
    soul.placeholder = '沟通风格、工作步骤和禁止执行的操作，也可稍后在右侧修改'
  }, async ({ botId, ...data }) => {
    const created = await api('/bots', 'POST', { ...data, id: botId || undefined })
    await load(created.bot.id)
  })
}

for (const button of all('.profile')) {
  on(button, 'click', async () => {
    const profile = await api('/user-profile')
    edit('全局用户档案', parent => {
      field(parent, '所有分身共享的背景和偏好', 'userProfile', profile.userProfile, 'textarea')
    }, data => api('/user-profile', 'PUT', data))
  })
}

function renderContacts() {
  $('#contacts').replaceChildren()
  $('#picker').replaceChildren()
  let otherUnread = 0
  for (const item of state.bots) {
    const button = element('button')
    button.setAttribute('aria-current', item.id === bot?.id)
    const avatar = element('span', Array.from(item.name)[0])
    avatar.className = 'avatar'
    const info = element('span')
    info.append(element('b', item.name), element('small', item.role || item.engine))
    button.append(avatar, info)
    const busy = item.status === 'running'
    if (busy) {
      const pulse = element('span')
      pulse.className = 'pulse'
      pulse.setAttribute('role', 'img')
      pulse.setAttribute('aria-label', '运行中')
      button.append(pulse)
    }
    if (item.unreadCount > 0) {
      const badge = element('span', item.unreadCount)
      badge.className = 'badge'
      badge.title = item.unreadCount + ' 条未读'
      button.append(badge)
      if (item !== bot) otherUnread += item.unreadCount
    }
    on(button, 'click', () => selectBot(item))
    $('#contacts').append(button)
    const label = item.name + (busy ? ' · 运行中' : '') + (item.unreadCount ? ' · 未读 ' + item.unreadCount : '')
    $('#picker').add(new Option(label, item.id, false, item.id === bot?.id))
  }
  if (!bot) $('#picker').add(new Option('Agy Bot'))
  $('#current').textContent = bot?.name || 'Agy Bot'
  $('#activeTurn').hidden = bot?.status !== 'running'
  $('#unread').hidden = !bot?.unreadCount
  $('#unread').textContent = (bot?.unreadCount || 0) + ' 条未读'
  $('#otherUnread').hidden = !otherUnread
  $('#otherUnread').textContent = otherUnread
}
on($('#picker'), 'change', () => selectBot(state.bots.find(item => item.id === $('#picker').value)))

function botApi(path, method, data) {
  return api('/bots/' + bot.id + path, method, data)
}

function controls() {
  $('#send').disabled = !connected || saving
  $('#stop').hidden = !running
  $('#runtime').disabled = saving
}

const runtime = $('#runtime')
const runtimeToggle = $('#runtimeToggle')

function toggleRuntime(open) {
  runtime.hidden = !open
  runtimeToggle.setAttribute('aria-expanded', open)
  if (open) {
    closeTargets()
    runtime.querySelector('summary').focus()
  }
}
runtimeToggle.onclick = () => toggleRuntime(runtime.hidden)
function dismissRuntime({ target }) {
  if (!runtime.hidden && !runtime.contains(target) && !runtimeToggle.contains(target)) toggleRuntime(false)
}
document.addEventListener('pointerdown', dismissRuntime)
document.addEventListener('focusin', dismissRuntime)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !runtime.hidden && !$('dialog[open]')) {
    toggleRuntime(false)
    runtimeToggle.focus()
  }
})

function options(select, entries, value) {
  const choices = new Map(entries)
  if (!choices.has(value)) choices.set(value, value)
  for (const [id, label] of choices) select.add(new Option(label, id, id === value, id === value))
  select.title = select.selectedOptions[0].text
}

function renderProviders(providers, catalog, selected) {
  const summary = providers.querySelector('summary')
  const filter = providers.querySelector('input')
  const group = providers.querySelector('[role=radiogroup]')
  summary.textContent = '执行引擎 · ' + selected.label
  for (const item of catalog) {
    const label = element('label')
    const radio = element('input')
    radio.type = 'radio'
    radio.name = 'engine'
    radio.value = item.id
    radio.defaultChecked = item.id === selected.id
    const text = element('span', item.label === item.id ? item.id : item.label + ' · ' + item.id)
    const status = !engines && !engineError ? '探测中…' : item.available ? '可用' : '不可用'
    text.append(element('small', [item.version || '版本未知', status, item.diagnostic].filter(Boolean).join(' · ')))
    label.append(radio, text)
    group.append(label)
  }
  filter.hidden = catalog.length < 5
  filter.oninput = () => {
    const query = filter.value.trim().toLowerCase()
    for (const label of group.children) label.hidden = !label.textContent.toLowerCase().includes(query)
    providers.querySelector(':scope > small').hidden = Boolean(group.querySelector('label:not([hidden])'))
  }
  filter.onkeydown = event => {
    if (event.key === 'Enter') event.preventDefault()
  }
}

function renderEngineFields(fields, config) {
  const focused = fields.contains(document.activeElement) && document.activeElement.name
  fields.replaceChildren($('#engineFields').content.cloneNode(true))
  const driver = engines?.find(item => item.id === config.engine)
  const diagnostic = engineError || driver?.diagnostic || (engines && !driver?.available ? '未检测到该引擎，请检查安装。' : '')
  const selected = driver || { id: config.engine, label: config.engine, diagnostic }
  const catalog = driver ? engines : [...(engines || []), selected]
  renderProviders(fields.querySelector('details'), catalog, selected)
  fields.querySelector('[role=status]').textContent = diagnostic
  const models = [['default', '默认'], ...(driver?.models || []).map(id => [id, id])]
  if (fields === runtime) models.push(['', '手动输入…'])
  options(fields.querySelector('[name=model]'), models, config.model || 'default')
  options(fields.querySelector('[name=effort]'), [['default', '默认'], ...(driver?.efforts || []).map(id => [id, id])], config.effort || 'default')
  options(fields.querySelector('[name=permissionMode]'), Object.entries(permissions), config.permissionMode)
  if (focused) fields.querySelector(focused === 'engine' ? 'summary' : 'select[name=' + focused + ']')?.focus()
  return diagnostic
}

function renderRuntime() {
  if (!bot) return
  $('#diagnostic').textContent = renderEngineFields(runtime, bot)
  const label = [bot.engine, bot.model === 'default' ? '' : bot.model, permissions[bot.permissionMode]].filter(Boolean).join(' · ')
  runtimeToggle.querySelector('span').textContent = label
  runtimeToggle.title = '运行设置 · ' + label
  runtimeToggle.setAttribute('aria-label', runtimeToggle.title)
  controls()
}

async function patchRuntime(data) {
  const active = bot
  saving = true
  controls()
  try {
    const updated = await botApi('', 'PATCH', data)
    applyConfig(active, updated.bot)
  } finally {
    saving = false
    renderContacts()
    renderRuntime()
  }
}

on(runtime, 'change', async ({ target }) => {
  const { name, value } = target
  if (!name) return
  if (name === 'model' && !value) {
    toggleRuntime(false)
    renderRuntime()
    return edit('指定模型', parent => {
      field(parent, '本机引擎支持的模型 ID', 'model', '', 'text', true)
    }, patchRuntime)
  }
  const patch = { [name]: value }
  if (name === 'engine') Object.assign(patch, { model: 'default', effort: 'default', permissionMode: 'read-only' })
  await patchRuntime(patch)
})

function safeExternalUrl(raw) {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : ''
  } catch {
    return ''
  }
}

const inlinePattern = /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(https?:\/\/[^\s<>()]+)/g

function appendInline(parent, text, depth = 0) {
  const source = String(text ?? '')
  if (depth >= 8) {
    if (source) parent.append(document.createTextNode(source))
    return
  }
  let cursor = 0
  // matchAll 每次调用独立克隆正则实例，避免递归调用重置共享 lastIndex 触发死循环。
  for (const match of source.matchAll(inlinePattern)) {
    if (match.index > cursor) parent.append(document.createTextNode(source.slice(cursor, match.index)))
    const [full, code, linkLabel, linkHref, bold, strike, italic, bareUrl] = match
    if (code !== undefined) {
      const node = element('code', code)
      node.className = 'md-code-inline'
      parent.append(node)
    } else if (linkLabel !== undefined) {
      const href = safeExternalUrl(linkHref)
      if (href) {
        const anchor = element('a')
        anchor.className = 'md-link'
        anchor.href = href
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        appendInline(anchor, linkLabel, depth + 1)
        parent.append(anchor)
      } else {
        parent.append(document.createTextNode(full))
      }
    } else if (bold !== undefined) {
      const strong = element('strong')
      appendInline(strong, bold, depth + 1)
      parent.append(strong)
    } else if (strike !== undefined) {
      const del = element('del')
      appendInline(del, strike, depth + 1)
      parent.append(del)
    } else if (italic !== undefined) {
      const em = element('em')
      appendInline(em, italic, depth + 1)
      parent.append(em)
    } else if (bareUrl !== undefined) {
      const tailMatch = /[.,;:!?，。；：！？]+$/.exec(bareUrl)
      const tail = tailMatch ? tailMatch[0] : ''
      const clean = tail ? bareUrl.slice(0, -tail.length) : bareUrl
      const href = safeExternalUrl(clean)
      if (href) {
        const anchor = element('a', clean)
        anchor.className = 'md-link'
        anchor.href = href
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        parent.append(anchor)
      } else {
        parent.append(document.createTextNode(clean))
      }
      if (tail) parent.append(document.createTextNode(tail))
    }
    cursor = match.index + full.length
  }
  if (cursor < source.length) parent.append(document.createTextNode(source.slice(cursor)))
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
      const block = element('section')
      block.className = 'md-codeblock'
      const head = element('header')
      head.className = 'md-codehead'
      const langLabel = element('span', lang)
      const copy = element('button', '复制')
      copy.type = 'button'
      copy.className = 'md-copy'
      copy.onclick = () => {
        navigator.clipboard?.writeText(codeText).then(() => {
          copy.textContent = '已复制'
          setTimeout(() => { copy.textContent = '复制' }, 1500)
        }).catch(() => notify('复制失败'))
      }
      head.append(langLabel, copy)
      const pre = element('pre')
      pre.append(element('code', codeText))
      block.append(head, pre)
      container.append(block)
      continue
    }

    if (hrPattern.test(line)) {
      const hr = element('hr')
      hr.className = 'md-hr'
      container.append(hr)
      i++
      continue
    }

    const heading = headingPattern.exec(line)
    if (heading) {
      const level = heading[1].length
      const tag = level <= 2 ? 'h3' : level === 3 ? 'h4' : 'h5'
      const node = element(tag)
      node.className = 'md-h md-h' + level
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
      const wrap = element('section')
      wrap.className = 'md-table-wrap'
      const table = element('table')
      table.className = 'md-table'
      const thead = element('thead')
      const headRow = element('tr')
      headers.forEach((cell, idx) => {
        const th = element('th')
        th.style.textAlign = aligns[idx] || 'left'
        appendInline(th, cell)
        headRow.append(th)
      })
      thead.append(headRow)
      const tbody = element('tbody')
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableCells(lines[i++])
        const tr = element('tr')
        for (let idx = 0; idx < headers.length; idx++) {
          const td = element('td')
          td.style.textAlign = aligns[idx] || 'left'
          appendInline(td, cells[idx] ?? '')
          tr.append(td)
        }
        tbody.append(tr)
      }
      table.append(thead, tbody)
      wrap.append(table)
      container.append(wrap)
      continue
    }

    if (quotePattern.test(line)) {
      const quote = element('blockquote')
      quote.className = 'md-quote'
      const parts = []
      while (i < lines.length && quotePattern.test(lines[i])) parts.push(quotePattern.exec(lines[i++])[1])
      parts.forEach((part, idx) => {
        if (idx) quote.append(element('br'))
        appendInline(quote, part)
      })
      container.append(quote)
      continue
    }

    const listMatch = listPattern.exec(line)
    if (listMatch) {
      const ordered = /^\d+\.$/.test(listMatch[1])
      const list = element(ordered ? 'ol' : 'ul')
      list.className = 'md-list'
      if (ordered) list.start = parseInt(listMatch[1], 10)
      while (i < lines.length) {
        const m = listPattern.exec(lines[i])
        if (!m || /^\d+\.$/.test(m[1]) !== ordered) break
        const li = element('li')
        li.className = 'md-li'
        appendInline(li, m[2])
        list.append(li)
        i++
      }
      container.append(list)
      continue
    }

    const p = element('p')
    p.className = 'md-p'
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
      if (idx) p.append(element('br'))
      appendInline(p, part)
    })
    container.append(p)
  }
}

function appendMessage(message) {
  $('#empty').hidden = true
  if (message.tidyUpRunId) return renderTidyReceipt(message)
  const item = element('article')
  item.className = message.role
  if (message.role === 'assistant') {
    const box = element('div')
    box.className = 'md-body'
    renderMarkdown(box, message.content)
    item.append(box)
    if (message.interrupted) item.append(element('small', '加塞前的回复片段'))
  } else {
    item.append(element('div', message.content))
  }
  if (message.createdAt) item.append(element('time', new Date(message.createdAt).toLocaleString()))
  $('#messages').append(item)
  $('#history').scrollTop = $('#history').scrollHeight
  return item
}

function renderTidyReceipt(message) {
  const active = bot
  const path = '/tidy-up/runs/' + encodeURIComponent(message.tidyUpRunId)
  const id = 'tidy-' + message.id
  const previous = document.getElementById(id)
  const row = element('details')
  row.className = 'tidy-receipt'
  row.id = id
  const summary = element('summary', message.content)
  summary.append(element('span', message.undone ? '查看' : '查看 / 撤销'))
  const panel = element('section')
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
    panel.replaceChildren(element('small', `新增 ${added.length} 条 · 合并 ${merged} 条 · 归档 ${archived} 条`))
    if (added.length) {
      const list = element('ul')
      for (const fact of added) list.append(element('li', fact))
      panel.append(list)
    }
    if (run.undone) {
      panel.append(element('br'), element('small', '已撤销，记忆与归档已还原'))
      return
    }
    const undo = element('button', '撤销本次整理')
    const hint = element('small')
    hint.setAttribute('role', 'alert')
    panel.append(element('br'), undo, hint)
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
  $('#empty').hidden = Boolean(messages.length)
  $('#empty h1').textContent = bot?.name || '创建第一个分身'
  $('#empty p').textContent = bot?.role || (bot ? '从一条消息开始对话' : '每个分身都有独立的人设和私有记忆')
  for (const message of messages) appendMessage(message)
}

function progress(text, failed = false) {
  $('#progress').toggleAttribute('data-hint', text === undefined)
  $('#progress').textContent = text ?? 'Enter 发送，Shift + Enter 换行'
  $('#progress').classList.toggle('failed', failed)
}

// 第三方 iframe 可能拒收会话 Cookie。EventSource 不能附加宿主请求头，
// 此时通过 SDK 读取同一条 SSE 流，令牌始终不进入 URL。
async function readHostStream(path, signal, receive) {
  const response = await requestApi(path, 'GET', undefined, signal)
  if (!response.ok || !response.body) throw Object.assign(new Error('连接失败'), { status: response.status })
  let buffer = ''
  let type = ''
  let lines = []
  function line(value) {
    if (!value) {
      if (lines.length) receive({ type: type || 'message', data: lines.join('\n') })
      type = ''
      lines = []
      return
    }
    if (value.startsWith(':')) return
    const colon = value.indexOf(':')
    const field = colon === -1 ? value : value.slice(0, colon)
    const body = colon === -1 ? '' : value.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') type = body
    if (field === 'data') lines.push(body)
  }
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    let end
    while ((end = buffer.search(/[\r\n]/)) !== -1) {
      if (buffer[end] === '\r' && end === buffer.length - 1) break
      line(buffer.slice(0, end))
      buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1))
    }
  }
  if (buffer.endsWith('\r')) line(buffer.slice(0, -1))
}

function connectStream() {
  source?.close()
  source = undefined
  running = undefined
  connected = false
  controls()
  if (!bot || document.hidden) return
  progress('正在连接…')
  const path = '/bots/' + bot.id + '/stream'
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
    const item = element('article')
    item.className = 'assistant streaming'
    const bubble = element('div')
    const thinking = element('span')
    thinking.className = 'thinking'
    thinking.setAttribute('role', 'status')
    const pulse = element('i')
    pulse.className = 'pulse'
    pulse.setAttribute('aria-hidden', 'true')
    draftStep = element('span', activity || (partial ? '正在生成回复…' : '思考中…'))
    draftStep.className = 'step'
    draftElapsed = element('small', '0s')
    draftElapsed.className = 'elapsed'
    thinking.append(pulse, draftStep, draftElapsed)
    draftBody = element('section')
    draftBody.className = 'reply-body md-body'
    draftRaw = partial || ''
    draftBody.hidden = !draftRaw
    if (draftRaw) renderMarkdown(draftBody, draftRaw)
    bubble.append(thinking, draftBody)
    item.append(bubble)
    $('#messages').append(item)
    $('#history').scrollTop = $('#history').scrollHeight
    draft = item
    tickElapsed()
    elapsedTimer = setInterval(tickElapsed, 1000)
  }
  const stream = { close() { clearTimeout(timer); stopElapsed(); events?.close(); controller.abort() } }
  source = stream
  function reconnect(error) {
    if (signal.aborted || source !== stream) return
    stopElapsed()
    connected = false
    controls()
    if ([401, 403].includes(error?.status)) {
      progress('连接未获授权，请重新打开工作台', true)
      return
    }
    progress('连接中断，正在重连…', true)
    clearTimeout(timer)
    if (connectedAt && Date.now() - connectedAt >= 15000) delay = 500
    connectedAt = undefined
    timer = setTimeout(openHostStream, delay)
    delay = Math.min(delay * 2, 15000)
  }
  function openHostStream() {
    if (signal.aborted) return
    readHostStream(path, signal, receive).then(() => reconnect(), reconnect)
  }
  function receive(event) {
    if (source !== stream || signal.aborted) return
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
    if (event.type === 'bot-state' || event.type === 'routine') {
      updateBotState(data)
      if (data.run && data.botId === bot.id) showRun(data.run)
      renderContacts()
      return
    }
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
          files.refreshMemory()
          data.botStates?.forEach(updateBotState)
          // 快照到达时订阅已生效，连线前刚完成的回复也已展示。
          if (bot.unreadCount > 0) botApi('/mark-read', 'POST').catch(error => notify(error.message))
        } else if (data.userMessage) appendMessage(data.userMessage)
        renderContacts()
        if (running) {
          const label = data.activity || (data.partial ? '正在生成回复…' : '思考中…')
          createDraft(data.partial || '', label, data.startedAt || Date.now())
          progress(label)
        } else {
          clearDraft()
          if (data.error) progress(data.error, true)
          else progress()
        }
        break
      case 'activity': {
        const label = typeof data.activity === 'string' && data.activity ? data.activity : '思考中…'
        if (draftStep) draftStep.textContent = label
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
        clearDraft()
        appendMessage(data.message)
        break
      case 'error':
        progress(data.error, true)
        break
      case 'done':
        clearDraft()
        running = undefined
        bot.status = 'idle'
        renderContacts()
        if (data.status !== 'error') progress(data.status === 'aborted' ? '已停止' : '回复完成')
        break
    }
    controls()
  }
  if (token || window.sidecar?.fetch) return openHostStream()
  events = new EventSource('/api' + path)
  for (const type of ['status', 'activity', 'delta', 'message', 'receipt', 'routine', 'bot-state', 'queue', 'tidy-up', 'error', 'done']) events.addEventListener(type, receive)
}

function updateBotState({ botId, status, unreadCount }) {
  const item = state.bots.find(item => item.id === botId)
  if (item) Object.assign(item, { status, unreadCount })
}

// 较早发出的配置请求可能晚于未读广播返回，计数只跟随事件流。
function applyConfig(item, { unreadCount, ...config }) {
  Object.assign(item, config)
}

async function load(id) {
  const run = ++generation
  const next = await api('/bootstrap')
  if (run !== generation) return
  state = next
  await selectBot(state.bots.find(item => item.id === id) || state.bots[0])
}

async function selectBot(item) {
  const run = ++generation
  const base = item && '/bots/' + item.id
  const results = item ? await Promise.all(['', '/messages', '/memories', '/skills', '/schedules']
    .map(path => api(base + path))) : []
  if (run !== generation) return
  bot = item
  files.setBot(bot?.id)
  $('#settings').hidden = $('#composer').hidden = !bot
  $('#first').hidden = Boolean(bot)
  toggleRuntime(false)
  $('#composer').reset()
  renderQueue([])
  resetMentions()
  const [detail, chat, notes, catalog, plans] = results
  if (bot) Object.assign(bot, detail.bot)
  renderContacts()
  renderRuntime()
  connectStream()
  if (!bot) return renderMessages([])
  renderTidyConfig()
  renderTidyStatus(detail.tidyUpStatus)
  $('#soul textarea').value = detail.soul
  for (const input of $('#config').elements) if (input.name) input.value = bot[input.name]
  $('#query').value = ''
  $('#note').reset()
  $('#skill').reset()
  renderPlans(plans)
  renderMessages(chat.messages)
  renderMemories(notes.memories)
  renderSkills(catalog)
}

const composerInput = $('#composer textarea')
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
    const chip = element('div')
    chip.className = 'mention'
    const label = element('span', '@' + target.name)
    label.title = target.name + ' · ' + key
    const relay = target.mode === 'relay'
    if (relay) relayCount++
    const toggle = element('button', relay ? '读完传话' : '只读')
    toggle.type = 'button'
    toggle.title = relay ? '切换为只读引用' : '切换为读完传话'
    toggle.setAttribute('aria-pressed', relay)
    toggle.onclick = () => {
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
    const remove = element('button', '×')
    remove.type = 'button'
    remove.setAttribute('aria-label', '移除引用 ' + target.name)
    remove.onclick = () => {
      mentions.delete(key)
      renderMentions()
      composerInput.focus()
    }
    chip.append(label, toggle, remove)
    list.append(chip)
    if (relay) {
      const preview = element('small', '最近消息 · ' + target.preview)
      preview.title = target.preview
      list.append(preview)
    }
  }
  $('#relayHint').hidden = !relayCount
  $('#relayHint').textContent = '发送时将把下方正文传给 ' + relayCount + ' 个目标并唤醒对方'
  $('#send').title = relayCount ? '确认发送传话' : '发送消息'
  $('#send').setAttribute('aria-label', $('#send').title)
}

function resetMentions() {
  closeTargets()
  mentions.clear()
  renderMentions()
}

function highlight(index) {
  const options = targetList.querySelectorAll('button')
  if (!options.length) return
  optionIndex = (index + options.length) % options.length
  options.forEach((option, i) => option.setAttribute('aria-selected', i === optionIndex))
  const selected = options[optionIndex]
  composerInput.setAttribute('aria-activedescendant', selected.id)
  selected.scrollIntoView({ block: 'nearest' })
}

function searchTargets() {
  closeTargets()
  const end = composerInput.selectionStart
  const match = /(?<![\w@])@([^\s@]*)$/.exec(composerInput.value.slice(0, end))
  if (!match || !bot) return
  const version = searchVersion
  targetList.hidden = false
  targetList.append(element('strong', '正在查找…'))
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
        targetList.append(element('strong', group))
        for (const item of choices) {
          const option = element('button')
          option.type = 'button'
          option.id = 'target-' + count++
          option.tabIndex = -1
          option.setAttribute('role', 'option')
          const details = item.type === 'bot' ? item.engine + ' · ' + (item.role || item.id) :
            new Date(item.updatedAt).toLocaleString() + ' · ' + item.id
          option.append(element('span', item.name), element('small', details))
          option.onmousedown = event => event.preventDefault()
          option.onclick = () => {
            if (mentions.size >= 8) return notify('一次最多引用 8 个目标')
            mentions.set(item.type + ':' + item.id, { ...item, mode: 'read' })
            composerInput.setRangeText('', match.index, end, 'end')
            closeTargets()
            renderMentions()
            composerInput.focus()
          }
          targetList.append(option)
        }
      }
      if (!count) targetList.append(element('strong', '没有匹配的目标'))
      highlight(0)
    } catch (error) {
      if (version === searchVersion) targetList.replaceChildren(element('strong', error.message))
    }
  }, 130)
}

composerInput.oninput = searchTargets
composerInput.onclick = searchTargets
document.addEventListener('pointerdown', event => {
  if (event.target !== composerInput && !targetList.contains(event.target)) closeTargets()
})

function queueButton(title, action) {
  const button = element('button', title)
  button.type = 'button'
  on(button, 'click', action)
  return button
}

function editQueueRow(row, item, path) {
  const form = element('form')
  const input = element('textarea')
  input.setAttribute('aria-label', '编辑待发消息')
  input.rows = 2
  input.required = true
  input.value = item.content
  const refs = [...item.mentions]
  const actions = element('div')
  const save = element('button', '保存')
  save.className = 'primary'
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
    if (event.key === 'Escape') cancel()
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
    const row = element('li')
    row.dataset.id = item.id
    row.dataset.updatedAt = item.updatedAt
    const path = '/queue/' + encodeURIComponent(item.id)
    const line = element('div')
    const refs = item.mentions.map(ref => (ref.mode === 'relay' || ref.relayMessage ? '传话 ' : '') + '@' + ref.targetId)
    const preview = element('span', [...refs, item.content].join(' '))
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
  if (saving || !connected) return
  const active = bot
  const selected = [...mentions.values()].map(({ type, id, mode }) => ({ type, id, mode }))
  const relay = selected.some(target => target.mode === 'relay')
  if (relay && !running) progress('正在投递…')
  let result
  try {
    result = await botApi('/messages', 'POST', { content, stream: true, mentions: selected })
  } finally {
    if (active === bot && relay && !running) progress()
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
    if (event.key === 'Escape') {
      event.preventDefault()
      closeTargets()
      return
    }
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
submit('#soul', async data => {
  const active = bot
  const { soul } = await botApi('/soul', 'PUT', data)
  if (active === bot) $('#soul textarea').value = soul
  notify('已保存人设')
})
submit('#config', async data => {
  const active = bot
  const updated = await botApi('', 'PATCH', data)
  applyConfig(active, updated.bot)
  renderContacts()
  if (active === bot) {
    $('#empty h1').textContent = bot.name
    $('#empty p').textContent = bot.role
  }
  notify('已保存设置')
})
$('#deleteBot').onclick = () => {
  const { id, name } = bot
  confirmDelete('删除「' + name + '」？',
    '对话、四件套和分身专属工作目录将一起删除。自选的外部目录和全局用户档案会保留。', async () => {
      await api('/bots/' + id, 'DELETE')
      files.forget(id)
      if (narrow.matches) drawer(false)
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
  if (!notes.length) list.append(element('p', $('#query').value ? '没有匹配的记忆' : '还没有私有记忆'))
  for (const note of notes) {
    const row = element('div')
    row.className = 'row entry'
    const remove = element('button', '删除')
    remove.onclick = () => confirmDelete('删除这条记忆？', note.content, async () => {
      await botApi('/memories/' + note.id, 'DELETE')
      await refreshNotes()
    })
    row.append(element('span', note.content), remove)
    list.append(row)
  }
}
async function refreshNotes() {
  const active = bot
  const q = $('#query').value
  const result = await botApi('/memories?q=' + encodeURIComponent(q))
  if (bot === active && q === $('#query').value) renderMemories(result.memories)
}
on($('#query'), 'input', refreshNotes)
submit('#note', async (data, form) => {
  const active = bot
  await botApi('/memories', 'POST', data)
  if (bot !== active) return
  form.reset()
  $('#query').value = ''
  await refreshNotes()
})
on($('#editDoc'), 'click', async () => {
  const active = bot
  const { memoryDoc } = await botApi('')
  if (active !== bot) return
  edit('编辑私有记忆', parent => {
    field(parent, '用空行分隔不同的记忆', 'memoryDoc', memoryDoc, 'textarea')
  }, async data => {
    await botApi('/memory-doc', 'PUT', data)
    await refreshNotes()
  })
})

function renderSkills({ skills, mountedSkills }) {
  const list = $('#mounts')
  list.replaceChildren(element('p', skills.length ? '勾选后挂载到当前分身。' : '创建后可勾选挂载。'))
  for (const skill of skills) {
    const input = field(list, skill.name + ' · ' + skill.summary, skill.name, mountedSkills.includes(skill.name), 'checkbox')
    input.parentElement.classList.add('entry')
    on(input, 'change', async () => {
      const active = bot
      const selected = [...list.querySelectorAll(':checked')].map(item => item.name)
      const inputs = list.querySelectorAll('input')
      inputs.forEach(item => { item.disabled = true })
      try {
        const result = await botApi('/skills/mounted', 'PUT', { mountedSkills: selected })
        applyConfig(active, result.bot)
      } catch (error) {
        input.checked = !input.checked
        throw error
      } finally {
        inputs.forEach(item => { item.disabled = false })
      }
    })
  }
}
submit('#skill', async (data, form) => {
  const active = bot
  await botApi('/skills', 'POST', data)
  if (active !== bot) return
  form.reset()
  const catalog = await botApi('/skills')
  if (active === bot) renderSkills(catalog)
})

let schedules = []
const planRows = new Map()
const statuses = {
  success: '成功', failed: '失败', skipped_precheck: '跳过 · 前置条件未满足',
  skipped_overlap: '跳过 · 上一轮未结束', skipped_busy: '跳过 · 分身忙碌', cancelled: '已停止'
}
const triggers = { stdout_changed: '输出变化', exit_nonzero: '非零退出' }

on($('#unread'), 'click', async () => {
  await botApi('/mark-read', 'POST')
})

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
  if (!card || card.latest?.timestamp > run.timestamp && card.latest.id !== run.id) return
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
    field(parent, '名称', 'name', plan.name, 'text', true)
    field(parent, '启用自动巡检', 'enabled', plan.enabled, 'checkbox')
    field(parent, 'Cron（分 时 日 月 星期）', 'cron', plan.cron ?? '0 9 * * *', 'text', true)
    field(parent, '时区', 'timezone', plan.timezone ?? 'Asia/Shanghai', 'text', true)
    field(parent, '前置检查命令（可选）', 'command', pre.command).placeholder = 'git status --porcelain'
    parent.append(element('p', '命令以本机用户权限执行，不受引擎沙箱限制。仅填写可信命令，勿包含凭据。'))
    const label = element('label', '唤醒条件')
    const select = element('select')
    select.name = 'triggerOn'
    for (const [key, title] of Object.entries(triggers)) select.add(new Option(title, key))
    select.value = pre.triggerOn || 'stdout_changed'
    label.append(select)
    parent.append(label)
    const timeout = field(parent, '前置检查超时（毫秒）', 'timeoutMs', pre.timeoutMs ?? 15000, 'number', true)
    timeout.min = 1
    timeout.max = 60000
    field(parent, '专属技能标识（可选）', 'skill', plan.skill)
    field(parent, '巡检要求', 'prompt', plan.prompt, 'textarea').rows = 3
    field(parent, 'Webhook URL（可选，将发送巡检摘要）', 'webhookUrl', plan.webhookUrl, 'url')
  }, async ({ command, triggerOn, timeoutMs, enabled, ...fields }) => {
    const updated = { ...fields, id: plan.id || crypto.randomUUID(), enabled: Boolean(enabled),
      precheck: { command, triggerOn, timeoutMs: Number(timeoutMs) } }
    await savePlans(plan.id ? schedules.map(item => item === plan ? updated : item) : [...schedules, updated])
  })
}

function renderPlans({ schedules: items, latestRuns }) {
  schedules = items
  planRows.clear()
  const list = $('#items')
  list.replaceChildren()
  if (!items.length) list.append(element('small', '还没有计划。新建后可先手动运行一次。'))
  for (const plan of items) {
    const base = '/schedules/' + encodeURIComponent(plan.id)
    const group = element('div')
    group.className = 'plan'
    const heading = element('div')
    heading.className = 'row'
    heading.append(element('strong', plan.name))
    const toggle = field(heading, '启用', 'enabled', plan.enabled, 'checkbox')
    on(toggle, 'change', async () => {
      toggle.disabled = true
      try {
        await savePlans(items.map(item => item === plan ? { ...plan, enabled: toggle.checked } : item))
      } catch (error) {
        toggle.checked = !toggle.checked
        toggle.disabled = false
        throw error
      }
    })
    const pre = checkSettings(plan)
    const preInfo = pre.command ? [triggers[pre.triggerOn || 'stdout_changed'], pre.command, (pre.timeoutMs || 15000) + ' ms'].join(' · ') : '无前置检查'
    const status = element('small', '尚未运行')
    const actions = element('div')
    actions.className = 'plan-actions'
    const history = element('div')
    history.hidden = true
    const run = element('button', '立即运行')
    const records = element('button', '历史')
    const modify = element('button', '编辑')
    const remove = element('button', '删除')
    actions.append(run, records, modify, remove)
    group.append(heading, element('code', plan.cron + ' · ' + plan.timezone), element('small', preInfo), status)
    const skip = pre.command && field(group, '本次跳过前置检查', 'skip', false, 'checkbox')
    on(run, 'click', async () => {
      const active = bot
      run.disabled = true
      run.textContent = '运行中…'
      try {
        const result = await botApi(base + '/run', 'POST', { skipPrecheck: Boolean(skip?.checked) })
        if (active === bot) showRun(result.run)
      } finally {
        if (skip) skip.checked = false
        run.disabled = false
        run.textContent = '立即运行'
      }
    })
    on(records, 'click', async () => {
      if (!history.hidden) { history.hidden = true; return }
      const active = bot
      const selected = generation
      const { runs } = await botApi(base + '/runs')
      if (selected !== generation || active !== bot || !history.isConnected) return
      history.replaceChildren()
      for (const row of runs) history.append(element('b', runLabel(row)), element('p', row.summary))
      if (!runs.length) history.append(element('small', '暂无运行记录'))
      history.hidden = false
    })
    modify.onclick = () => editPlan(plan)
    remove.onclick = () => confirmDelete('删除「' + plan.name + '」？', '将停止后续调度，已归档的对话会保留。',
      () => savePlans(items.filter(item => item !== plan)))
    group.append(actions, history)
    list.append(group)
    planRows.set(plan.id, { status, history })
  }
  latestRuns.forEach(showRun)
}
$('#addPlan').onclick = () => editPlan()

const files = createFileWorkspace({
  api, notify,
  revealCanvas() {
    if (narrow.matches) drawer(false)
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
      for (const input of $('#config').elements) if (input.name) input.value = active[input.name]
      $('#empty h1').textContent = active.name
      $('#empty p').textContent = active.role
      renderRuntime()
    }
    if (result.path === 'SOUL.md') $('#soul textarea').value = result.content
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
}).catch(error => {
  engineError = '引擎探测请求失败。' + error.message
}).finally(() => {
  renderRuntime()
  const fields = $('#editor[open] .engine-fields')
  if (fields) renderEngineFields(fields, Object.fromEntries(new FormData(fields.form)))
})
// 隐藏的工作台不占用查看订阅，重新可见时用全量快照补齐离开期间的变化。
document.addEventListener('visibilitychange', connectStream)
window.addEventListener('pagehide', () => {
  source?.close()
  source = undefined
})
window.addEventListener('pageshow', event => { if (event.persisted && !source) connectStream() })
