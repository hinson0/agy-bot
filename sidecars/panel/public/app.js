'use strict'

const $ = selector => document.querySelector(selector)
const all = selector => document.querySelectorAll(selector)
const element = (tag, text = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}
const csrf = $('meta[name=agy-bot-csrf]').content
const token = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token || new URLSearchParams(location.search).get('token')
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

function notify(text) {
  clearTimeout(toastTimer)
  const container = $('dialog[open]') || document.body
  container.append(output)
  output.textContent = text
  output.hidden = false
  toastTimer = setTimeout(() => { output.hidden = true }, 2800)
}

async function api(path, method = 'GET', data) {
  const headers = { 'X-Agy-Bot-Csrf': csrf, 'Content-Type': 'application/json' }
  if (token) headers['X-Sidecar-Token'] = token
  const request = window.sidecar?.fetch || window.fetch.bind(window)
  const response = await request('/api' + path, {
    method, headers, credentials: 'same-origin', body: JSON.stringify(data)
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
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

function drawer(open) {
  $('#drawer').classList.toggle('open', open)
  $('#shade').hidden = !open
  $('main').inert = open
  if (open) $('#close').focus()
  else $('#open').focus()
}
$('#open').onclick = () => drawer(true)
$('#shade').onclick = $('#close').onclick = () => drawer(false)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('dialog[open]') && !$('#shade').hidden) drawer(false)
})
matchMedia('(width < 900px)').onchange = () => drawer(false)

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
    field(parent, '职责', 'role')
    field(parent, '执行引擎', 'engine', 'agy', 'text', true)
    parent.append(element('small', '初始权限为只读，可在分身设置中更改。'))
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
  for (const item of state.bots) {
    const button = element('button')
    button.setAttribute('aria-current', item.id === bot?.id)
    const avatar = element('span', Array.from(item.name)[0])
    avatar.className = 'avatar'
    const info = element('span')
    info.append(element('b', item.name), element('small', item.role || item.engine))
    button.append(avatar, info)
    if (item.unreadCount) {
      const dot = element('span')
      dot.className = 'dot'
      dot.title = item.unreadCount + ' 条未读'
      button.append(dot)
    }
    on(button, 'click', () => selectBot(item))
    $('#contacts').append(button)
    $('#picker').add(new Option(item.name + (item.unreadCount ? ' · 未读' : ''), item.id, false, item.id === bot?.id))
  }
  if (!bot) $('#picker').add(new Option('Agy Bot'))
  $('#current').textContent = bot?.name || 'Agy Bot'
  $('#runtime').textContent = bot ? [
    bot.engine, '模型 ' + (bot.model === 'default' ? '默认' : bot.model),
    '思考 ' + (bot.effort === 'default' ? '默认' : bot.effort), permissions[bot.permissionMode]
  ].join(' · ') : ''
}
on($('#picker'), 'change', () => selectBot(state.bots.find(item => item.id === $('#picker').value)))

function botApi(path, method, data) {
  return api('/bots/' + bot.id + path, method, data)
}

function renderMessages(messages) {
  $('#messages').replaceChildren()
  $('#empty').hidden = Boolean(messages.length)
  $('#empty h1').textContent = bot?.name || '创建第一个分身'
  $('#empty p').textContent = bot?.role || (bot ? '从一条消息开始记录' : '每个分身都有独立的人设和私有记忆')
  for (const message of messages) {
    const item = element('article')
    item.append(element('div', message.content), element('time', new Date(message.createdAt).toLocaleString()))
    $('#messages').append(item)
  }
  $('#history').scrollTop = $('#history').scrollHeight
}

async function load(id) {
  state = await api('/bootstrap')
  await selectBot(state.bots.find(item => item.id === id) || state.bots[0])
}

async function selectBot(item) {
  const run = ++generation
  const base = item && '/bots/' + item.id
  const results = item ? await Promise.all(['', '/messages', '/memories', '/skills', '/schedules']
    .map(path => api(base + path))) : []
  if (run !== generation) return
  bot = item
  $('#settings').hidden = $('#composer').hidden = !bot
  $('#first').hidden = Boolean(bot)
  $('#composer').reset()
  renderContacts()
  if (!bot) return renderMessages([])
  const [detail, chat, notes, catalog, plans] = results
  Object.assign(bot, detail.bot)
  $('#soul textarea').value = detail.soul
  for (const input of $('#config').elements) if (input.name) input.value = bot[input.name]
  $('#query').value = ''
  $('#note').reset()
  $('#skill').reset()
  $('#items').replaceChildren()
  plans.schedules.forEach(plan => addPlan(plan))
  renderMessages(chat.messages)
  renderMemories(notes.memories)
  renderSkills(catalog)
  if (bot.unreadCount) {
    await api(base + '/mark-read', 'POST')
    item.unreadCount = 0
  }
  renderContacts()
}

submit('#composer', async ({ content }, form) => {
  const active = bot
  const { message } = await botApi('/messages', 'POST', { content })
  if (active !== bot) return
  if (form.elements.content.value === content) form.reset()
  const chat = await botApi('/messages')
  if (active !== bot) return
  renderMessages(chat.messages)
  if (message.content !== content) notify('已遮蔽敏感内容')
  form.elements.content.focus()
})
$('#composer textarea').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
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
  Object.assign(active, updated.bot)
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
    '对话、人设、私有记忆、专属技能和定时巡检计划将一起删除。全局用户档案会保留。', async () => {
      await api('/bots/' + id, 'DELETE')
      drawer(false)
      await load()
    })
}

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
        Object.assign(active, result.bot)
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

function addPlan(plan = {}) {
  const group = element('details')
  group.open = !plan.id
  group.append(element('summary', plan.name || '新计划'))
  group.dataset.id = plan.id || crypto.randomUUID()
  field(group, '启用', 'enabled', plan.enabled, 'checkbox')
  field(group, '名称', 'name', plan.name, 'text', true)
  field(group, 'Cron', 'cron', plan.cron ?? '0 9 * * *', 'text', true)
  field(group, '时区', 'timezone', plan.timezone ?? 'Asia/Shanghai', 'text', true)
  field(group, '前置检查', 'precheck', plan.precheck)
  field(group, '技能标识', 'skill', plan.skill)
  field(group, '巡检要求', 'prompt', plan.prompt, 'textarea')
  field(group, 'Webhook URL', 'webhookUrl', plan.webhookUrl, 'url')
  const remove = element('button', '移除计划')
  remove.type = 'button'
  remove.onclick = () => group.remove()
  group.append(remove)
  $('#items').append(group)
}
$('#addPlan').onclick = () => addPlan()
submit('#plans', async () => {
  const active = bot
  const schedules = [...all('#items details')].map(group => {
    const plan = { id: group.dataset.id }
    for (const input of group.querySelectorAll('input,textarea')) {
      plan[input.name] = input.type === 'checkbox' ? input.checked : input.value
    }
    return plan
  })
  const result = await botApi('/schedules', 'PUT', { schedules })
  if (bot !== active) return
  $('#items').replaceChildren()
  result.schedules.forEach(plan => addPlan(plan))
  notify('已保存巡检计划')
})

load().catch(error => notify(error.message))
