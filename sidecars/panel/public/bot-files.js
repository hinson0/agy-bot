'use strict'

// 页签和草稿只在当前工作台内存中保留。文件请求始终使用打开时的分身与目录根。
function createFileWorkspace({ api, notify, afterSave, revealCanvas }) {
  const $ = id => document.getElementById(id)
  const sessions = new Map()
  const labels = { home: '分身目录', workspace: '外部工作目录' }
  const tree = $('fileTree')
  const tabs = $('canvasTabs')
  let session
  let treeVersion = 0
  let openVersion = 0
  let memoryVersion = 0
  let tabNumber = 0

  function node(tag, text) {
    const el = document.createElement(tag)
    if (text !== undefined) el.textContent = text
    return el
  }

  function selectTab(tab, selected) {
    tab.setAttribute('aria-selected', selected)
    tab.tabIndex = selected ? 0 : -1
  }

  for (const list of [tabs, $('panelTabs')]) {
    list.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      const items = [...list.querySelectorAll('[role=tab]:enabled')]
      const index = items.indexOf(event.target)
      if (index === -1) return
      event.preventDefault()
      const next = items[(index + (event.key === 'ArrowLeft' ? -1 : 1) + items.length) % items.length]
      next.click()
      next.focus()
    }
  }

  function panel(files) {
    selectTab($('filesTab'), files)
    selectTab($('detailTab'), !files)
    $('filesPanel').hidden = !files
    $('detailPanel').hidden = files
    if (files) refresh()
  }
  $('filesTab').onclick = () => panel(true)
  $('detailTab').onclick = () => panel(false)
  $('refreshFiles').onclick = refresh

  async function refresh() {
    const version = ++treeVersion
    const expanded = new Set([...tree.querySelectorAll('details[open][data-folder]')].map(folder => folder.dataset.folder))
    tree.replaceChildren(node('small', '正在读取目录…'))
    if (!session) return
    try {
      const { roots, workspaceError } = await api(session.base + '/files')
      if (version !== treeVersion) return
      tree.replaceChildren()
      for (const listing of roots) {
        const folder = node('details')
        folder.open = true
        folder.append(node('summary', labels[listing.root]), directory(listing, expanded))
        tree.append(folder)
      }
      if (workspaceError) tree.append(node('small', workspaceError))
    } catch (error) {
      if (version === treeVersion) tree.replaceChildren(node('small', error.message))
    }
  }

  function directory({ root, children, truncated }, expanded) {
    const group = node('div')
    for (const { name, path, type } of children) {
      const query = new URLSearchParams({ root, path })
      if (type === 'directory') {
        const folder = node('details')
        folder.dataset.folder = query.toString()
        folder.open = expanded.has(folder.dataset.folder)
        folder.append(node('summary', name))
        let hint
        let requested = false
        folder.ontoggle = async () => {
          if (!folder.open || requested || !folder.isConnected) return
          requested = true
          if (!hint) {
            hint = node('small')
            folder.append(hint)
          }
          hint.textContent = '正在读取…'
          try {
            const listing = await api(session.base + '/files?' + query)
            if (folder.isConnected) hint.replaceWith(directory(listing, expanded))
          } catch (error) {
            requested = false
            hint.textContent = error.message
          }
        }
        group.append(folder)
      } else {
        const button = node('button')
        button.title = path
        button.dataset.file = query.toString()
        button.setAttribute('aria-current', session.active?.key === button.dataset.file)
        button.append($('fileIcon').content.firstElementChild.cloneNode(true), node('span', name))
        button.onclick = () => openFile(button.dataset.file, name)
        group.append(button)
      }
    }
    if (truncated) group.append(node('small', '已达到目录显示上限'))
    else if (!children.length) group.append(node('small', '空文件夹'))
    return group
  }

  function setBot(id) {
    treeVersion++
    openVersion++
    tree.replaceChildren()
    if (id && !sessions.has(id)) {
      sessions.set(id, { id, base: '/bots/' + encodeURIComponent(id), files: new Map() })
    }
    session = sessions.get(id)
    $('filesTab').disabled = !session
    tabs.replaceChildren($('chatTab'))
    if (session) for (const file of session.files.values()) tabs.append(file.tab)
    show(null)
    panel(false)
  }

  function show(file) {
    openVersion++
    if (session) session.active = file
    selectTab($('chatTab'), !file)
    $('chatPane').hidden = Boolean(file)
    $('filePane').hidden = !file
    $('fileBuffer').replaceChildren()
    if (!session) return
    for (const open of session.files.values()) selectTab(open.button, open === file)
    for (const button of tree.querySelectorAll('button')) {
      button.setAttribute('aria-current', button.dataset.file === file?.key)
    }
    if (!file) return
    $('filePane').setAttribute('aria-labelledby', file.button.id)
    $('filePath').textContent = labels[file.root] + ' / ' + file.path
    $('fileBuffer').append(file.input)
    file.button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    update(file)
  }
  $('chatTab').onclick = () => show(null)

  function update(file) {
    file.dirty = file.input.value !== file.original
    file.button.classList.toggle('dirty', file.dirty)
    file.button.setAttribute('aria-label', file.name + (file.dirty ? '，未保存' : ''))
    file.close.disabled = file.saving
    if (file !== session?.active) return
    $('saveFile').disabled = file.saving || !file.dirty
    $('fileStatus').textContent = file.saving ? '保存中…' : file.error || (file.dirty ? '未保存' : '已保存')
    $('fileStatus').classList.toggle('failed', Boolean(file.error))
  }

  function loadText(file, data) {
    file.revision = data.revision
    file.crlf = data.content.includes('\r\n')
    if (file.input.value !== data.content.replace(/\r\n?/g, '\n')) file.input.value = data.content
    file.original = file.input.value
  }

  function refreshMemory() {
    if (!session) return
    const version = ++memoryVersion
    if (!$('filesPanel').hidden) refresh()
    for (const file of session.files.values()) {
      if (file.root !== 'home' || !['MEMORY.md', 'memory/archive.md'].includes(file.path)) continue
      if (file.dirty || file.saving) continue
      const revision = file.revision
      const current = () => version === memoryVersion && session?.files.get(file.key) === file &&
        file.revision === revision && !file.dirty && !file.saving
      api(file.url).then(data => {
        if (!current()) return
        loadText(file, data)
        update(file)
      }).catch(error => {
        if (!current()) return
        if (error.status === 404 && file.path === 'memory/archive.md') {
          session.files.delete(file.key)
          file.tab.remove()
          if (file === session.active) show(null)
        } else notify(error.message)
      })
    }
  }

  async function openFile(key, name) {
    const version = ++openVersion
    let file = session.files.get(key)
    if (!file) {
      const url = session.base + '/file?' + key
      let data
      try {
        data = await api(url)
      } catch (error) {
        if (version === openVersion) notify(error.message)
        return
      }
      if (version !== openVersion) return
      const input = $('textEditor').content.firstElementChild.cloneNode(true)
      const tab = node('div')
      const button = node('button', name)
      button.id = 'file-tab-' + ++tabNumber
      button.title = labels[data.root] + ' / ' + data.path
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-controls', 'filePane')
      const close = node('button', '×')
      close.setAttribute('aria-label', '关闭 ' + name)
      tab.append(button, close)
      file = { key, name, url, root: data.root, path: data.path, input, tab, button, close }
      loadText(file, data)
      input.oninput = () => { file.error = ''; update(file) }
      button.onclick = () => show(file)
      close.onclick = () => closeFile(file)
      session.files.set(key, file)
      tabs.append(tab)
    }
    revealCanvas()
    show(file)
    file.input.focus()
  }

  function closeFile(file) {
    const owner = session
    function remove() {
      owner.files.delete(file.key)
      file.tab.remove()
      if (session === owner) {
        show(null)
        $('chatTab').focus()
      }
    }
    if (!file.dirty) return remove()
    const dialog = $('discardFile')
    dialog.querySelector('p').textContent = file.path
    dialog.returnValue = ''
    dialog.onclose = () => {
      if (dialog.returnValue === 'discard') remove()
    }
    dialog.showModal()
  }

  async function save() {
    const owner = session
    const file = owner?.active
    if (!file?.dirty || file.saving) return
    file.saving = true
    file.error = ''
    update(file)
    const draft = file.input.value
    const content = file.crlf ? draft.replaceAll('\n', '\r\n') : draft
    try {
      const result = await api(file.url, 'PUT', { content, revision: file.revision })
      file.revision = result.revision
      // 保存途中仍可继续输入，响应只能替换刚才提交的那一版。
      if (file.input.value === draft) loadText(file, result)
      else file.original = result.content.replace(/\r\n?/g, '\n')
      if (result.sync?.ok === false) file.error = '文件已保存，宿主同步失败'
      if (file.root === 'home' && sessions.get(owner.id) === owner) {
        afterSave(result, owner.id).catch(error => notify(error.message))
        if (owner === session && result.bot && !$('filesPanel').hidden) refresh()
      }
    } catch (error) {
      file.error = error.message
      if (owner !== session || owner.active !== file) notify(owner.id + ' / ' + file.path + ' 保存失败，' + file.error)
    } finally {
      file.saving = false
      update(file)
    }
  }
  $('saveFile').onclick = save
  document.addEventListener('keydown', event => {
    if (!session?.active || event.isComposing || event.altKey || event.shiftKey || document.querySelector('dialog[open]')) return
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      save()
    }
  })
  window.addEventListener('beforeunload', event => {
    for (const owner of sessions.values()) {
      if ([...owner.files.values()].some(file => file.dirty)) {
        event.preventDefault()
        event.returnValue = true
        return
      }
    }
  })
  return { setBot, refreshMemory, forget: id => sessions.delete(id) }
}
