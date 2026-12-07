// Runs on teams.live.com. Mirrors the open chat (and sidebar previews) to the local bridge,
// and runs commands the bridge queues for this tab: send, open (switch chat), history (scroll back).
(() => {
  if (window.__teamsSync) return
  window.__teamsSync = true
  const S = window.TEAMS_SYNC_SELECTORS
  const VERSION = chrome.runtime.getManifest().version
  const log = (...a) => console.debug('[teams-sync]', ...a)
  // One id per page load, so the bridge can tell several Teams tabs apart.
  const TAB = crypto.randomUUID()
  const clean = s => (s || '').replace(/[⁠​]/g, '')
  const norm = s => clean(s).replace(/\s+/g, ' ').trim()

  // After the extension is reloaded or updated, this script is cut off from it for good.
  // Reload the page to get a fresh one (at most once a minute, in case something else is wrong).
  function orphaned() {
    try {
      const last = Number(sessionStorage.getItem('teamsSyncSelfReload') || 0)
      if (Date.now() - last < 60_000) return
      sessionStorage.setItem('teamsSyncSelfReload', String(Date.now()))
    } catch {}
    location.reload()
  }

  const bg = msg => new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, r => {
        const err = chrome.runtime.lastError?.message
        if (err && /context invalidated/i.test(err)) orphaned()
        resolve(err ? { ok: false, error: err } : r)
      })
    } catch (err) {
      if (/context invalidated/i.test(String(err))) orphaned()
      resolve({ ok: false, error: String(err) })
    }
  })

  // The service worker's watchdog pings tabs that went quiet; no answer means it reloads the tab.
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type === 'ping') reply({ pong: true, visible: !document.hidden })
  })

  // Chrome throttles timers in a background tab, after a few minutes down to one wake-up a minute,
  // so a 150ms poll inside a command could sleep past its whole deadline. The extension's service
  // worker keeps exact timers: a hidden tab sleeps there.
  const timerSleep = ms => new Promise(r => setTimeout(r, ms))
  async function sleep(ms) {
    if (document.hidden && (await bg({ type: 'sleep', ms }))?.ok) return
    return timerSleep(ms)
  }

  const myMri = () => document.querySelector(S.meAvatar)?.outerHTML.match(/8:[a-z]+:[^"/&\s]+/)?.[0] ?? null

  function currentChat() {
    const header = document.querySelector(S.chatHeader)
    if (!header) return null
    const chatId = header.id.slice(S.chatHeaderPrefix.length)
    const chatName = norm(document.querySelector(S.chatTitle)?.textContent) || chatId
    return { chatId, chatName }
  }

  // ---- DOM -> text ---------------------------------------------------------------------------
  const BLOCK = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'TABLE', 'TR', 'PRE'])

  function toText(root, me, mentions, images) {
    let out = ''
    const walk = node => {
      if (node.nodeType === 3) {
        const t = node.textContent
        if (/[\r\n]/.test(t) && !t.trim()) return // formatting whitespace between blocks
        out += t.replace(/\r/g, '')
        return
      }
      if (node.nodeType !== 1) return
      const el = node
      if (el.matches(S.quote) || el.matches(S.attachmentGrid)) return
      if (el.matches('[data-mention-type="person"][data-person-mri]') || el.matches(S.mention)) {
        const name = norm(el.textContent)
        const id = el.getAttribute('data-person-mri') ?? el.closest('[data-person-mri]')?.getAttribute('data-person-mri') ?? undefined
        mentions.push({ name, id, me: !!id && id === me })
        out += `@${name}`
        return
      }
      if (el.tagName === 'BR') { out += '\n'; return }
      if (el.tagName === 'IMG') {
        if (el.matches(S.emoji)) out += el.getAttribute('alt') || ''
        else images.push({ kind: 'image', name: el.getAttribute('alt') || el.getAttribute('title') || 'image', url: el.getAttribute('data-orig-src') || el.src })
        return
      }
      if (el.tagName === 'A') {
        const label = norm(el.textContent)
        const href = el.getAttribute('href') || ''
        out += !href || label === href || (href.startsWith('mailto:') && label === href.slice(7)) ? label || href : `${label} (${href})`
        return
      }
      if (el.tagName === 'LI') out += '- '
      const block = BLOCK.has(el.tagName)
      if (block && out && !out.endsWith('\n')) out += '\n'
      for (const c of el.childNodes) walk(c)
      if (block && !out.endsWith('\n')) out += '\n'
    }
    walk(root)
    return clean(out).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  }

  function readQuote(content) {
    const q = content?.querySelector(S.quote)
    if (!q) return undefined
    const card = q.querySelector(S.quoteCard) || q
    const time = norm(card.querySelector(S.quoteTime)?.textContent)
    const sender = norm([...card.querySelectorAll('span[dir="auto"]')].find(s => !s.matches(S.quoteTime) && !s.matches(S.quoteText))?.textContent)
    const text = clean(card.querySelector(S.quoteText)?.innerText ?? '').trim()
    return { sender: sender || 'unknown', ...(time ? { time } : {}), text }
  }

  function readAttachments(el, mid) {
    const out = []
    const grids = [...el.querySelectorAll(S.attachmentGrid)]
    const extra = document.getElementById(`attachments-${mid}`)
    if (extra && !grids.includes(extra)) grids.push(extra)
    for (const grid of grids) {
      const imgs = [...grid.querySelectorAll(S.attachmentImage)]
      for (const img of imgs) out.push({ kind: 'image', name: img.getAttribute('alt') || img.getAttribute('title') || 'image', url: img.getAttribute('data-orig-src') || img.getAttribute('data-gallery-src') || img.src })
      if (!imgs.length) {
        for (const f of grid.querySelectorAll('[role="group"][aria-label], [title]')) {
          const name = f.getAttribute('aria-label') || f.getAttribute('title')
          if (name && !/attachment/i.test(name)) out.push({ kind: 'file', name })
        }
      }
    }
    return out
  }

  function scrapeMessages() {
    const me = myMri()
    const out = []
    let prevSender = null
    for (const el of document.querySelectorAll(S.message)) {
      const mid = el.getAttribute('data-mid')
      if (!/^\d+$/.test(mid) || mid.length > 15) continue // client-side placeholder while sending
      const author = norm(document.getElementById(S.authorId(mid))?.textContent)
      const mri = el.closest(S.messageWrapper)?.querySelector(S.personMri)?.getAttribute('data-person-mri') ?? null
      const fromMe = [...el.classList].some(c => c.startsWith(S.myMessageClass)) || (!!mri && mri === me)
      const sender = fromMe ? 'me' : author || prevSender || 'unknown'
      if (!fromMe) prevSender = sender
      const content = document.getElementById(S.contentId(mid))
      const mentions = []
      const inline = []
      const text = content ? toText(content, me, mentions, inline) : ''
      const attachments = [...inline, ...readAttachments(el, mid)]
      const quote = readQuote(content)
      const time = document.getElementById(S.timestampId(mid))?.getAttribute('datetime') ?? new Date(Number(mid)).toISOString()
      const m = { id: mid, time, sender, fromMe, text }
      if (!fromMe && mri) m.senderId = mri
      if (quote) m.quote = quote
      if (mentions.length) m.mentions = mentions
      if (attachments.length) m.attachments = attachments
      out.push(m)
    }
    return out
  }

  function scrapePreviews() {
    const out = []
    for (const el of document.querySelectorAll(`[id^="${S.sidebarPreviewPrefix}"]`)) {
      const chatId = el.id.slice(S.sidebarPreviewPrefix.length)
      const chatName = norm(document.getElementById(S.sidebarTitlePrefix + chatId)?.textContent) || chatId
      const time = norm(document.getElementById(S.sidebarTimePrefix + chatId)?.textContent)
      out.push({ chatId, chatName, messages: [], preview: { text: norm(el.textContent), time } })
    }
    return out
  }

  function diagnose(chat, messages) {
    const problems = []
    const sidebarItems = document.querySelectorAll(`[id^="${S.sidebarTitlePrefix}"]`).length
    if (!sidebarItems) problems.push('chat list (sidebar) not found')
    if (!chat && sidebarItems && document.querySelector('[data-tid="chat-pane-item"]')) problems.push('open chat header not found')
    if (chat && !document.querySelector(S.viewport)) problems.push('message list not found')
    if (chat && !messages.length && document.querySelector('[data-tid="chat-pane-item"] [data-mid]')) problems.push('messages are on screen but none could be read')
    if (chat && !document.querySelector(S.editor)) problems.push('message box not found')
    if (!hookAlive()) problems.push('page hook not answering (it is injected on the next send; if this stays, reload the Teams tab)')
    if (!STORE.ok && STORE.error) problems.push(`Teams local store not readable (${STORE.error}); only the open chat is mirrored`)
    // Chrome freezes background tabs (JavaScript stops) unless the site may show notifications.
    const notify = typeof Notification === 'undefined' ? 'unknown' : Notification.permission
    if (notify !== 'granted') problems.push(`notifications are not allowed for teams.live.com (${notify}), so Chrome may freeze this tab in the background`)
    return { url: location.href, tab: TAB, visible: !document.hidden, notify, store: STORE.ok, openChatId: chat?.chatId ?? null, messagesOnScreen: messages.length, problems, version: VERSION }
  }

  // ---- Teams' own local store (IndexedDB) -----------------------------------------------------
  // Teams web keeps every chat's recent messages in IndexedDB, including chats that are not open,
  // and keeps it current in the background. Reading it mirrors all chats without opening them or
  // drawing anything, so the Teams tab can sit collapsed in a tab group. The open chat's DOM stays
  // the fallback when the store cannot be read.
  const STORE = { ok: false, error: '', keys: new Map(), dbs: {} }
  const IDB_CONV = 'Teams:conversation-manager:'
  const IDB_REPLY = 'Teams:replychain-manager:'
  const safeJson = s => { try { return JSON.parse(s || '[]') } catch { return [] } }

  async function openStore(prefix) {
    if (STORE.dbs[prefix]) return STORE.dbs[prefix]
    const d = (await indexedDB.databases()).find(x => x.name?.startsWith(prefix))
    if (!d) throw new Error(`Teams store ${prefix.slice(6, -1)} not found`)
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open(d.name)
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
      r.onblocked = () => reject(new Error('store blocked'))
    })
    db.onversionchange = () => { db.close(); delete STORE.dbs[prefix] }
    db.onclose = () => { delete STORE.dbs[prefix] }
    return (STORE.dbs[prefix] = db)
  }

  const storeAll = (db, store, range) => new Promise((resolve, reject) => {
    const q = db.transaction(store, 'readonly').objectStore(store).getAll(range)
    q.onsuccess = () => resolve(q.result)
    q.onerror = () => reject(q.error)
  })

  const IMAGE_TYPES = /^(png|jpe?g|gif|webp|bmp|heic)$/i

  // Teams' stored message -> teams-sync message (same shape as the DOM reader produces).
  function fromStore(m, me) {
    if (!/^(RichText\/Html|Text|RichText)$/.test(m.messageType || '')) return null // calls, joins, system events
    if (!/^\d{10,}$/.test(String(m.id))) return null // still being sent
    // Teams enforces Trusted Types (no DOMParser on strings): parse with html-lite.js.
    const { text, mentions, images: inline, quote } = TeamsHtmlLite.teamsMessage(m.content || '', me, safeJson(m.properties?.mentions))
    const files = safeJson(m.properties?.files).map(f => ({
      kind: IMAGE_TYPES.test(f.fileType || '') ? 'image' : 'file',
      name: f.fileName || 'file',
      url: f.fileInfo?.shareUrl || f.objectUrl || undefined,
    }))
    const fromMe = m.isSentByCurrentUser === true || (!!me && m.creator === me)
    const out = {
      id: String(m.id), time: new Date(m.originalArrivalTime).toISOString(),
      sender: fromMe ? 'me' : m.imDisplayName || 'unknown', fromMe, text, src: 'store',
    }
    if (!fromMe && m.creator) out.senderId = String(m.creator).replace(/^.*\/contacts\//, '')
    if (quote) out.quote = quote
    if (mentions.length) out.mentions = mentions
    if (inline.length || files.length) out.attachments = [...inline, ...files]
    if (m.deletionInfo || m.properties?.deletetime) out.deleted = true
    return out
  }

  function storeChatName(c) {
    const fromSidebar = norm(document.getElementById(S.sidebarTitlePrefix + c.id)?.textContent)
    const t = c.chatTitle
    return fromSidebar || c.threadProperties?.topic || (typeof t === 'string' ? t : t?.shortTitle || t?.longTitle || t?.title) || ''
  }

  // Chats whose last message changed since the previous read, with their stored messages.
  async function readStore() {
    const conv = await openStore(IDB_CONV)
    const reply = await openStore(IDB_REPLY)
    const me = myMri()
    const out = []
    for (const c of await storeAll(conv, 'conversations')) {
      if (!c?.id || /^19:stream/.test(c.id)) continue
      const key = `${c.version}|${c.lastMessage?.id}|${c.lastMessage?.version}|${c.lastUpdatedMessageVersion}|${storeChatName(c)}`
      if (STORE.keys.get(c.id) === key) continue
      const chains = await storeAll(reply, 'replychains', IDBKeyRange.bound([c.id, ''], [c.id, '\uffff']))
      const messages = chains.flatMap(ch => Object.values(ch.messageMap || {}))
        .map(m => { try { return fromStore(m, me) } catch { return null } })
        .filter(Boolean)
        .sort((a, b) => a.time.localeCompare(b.time))
        .slice(-300)
      out.push({ chatId: c.id, chatName: storeChatName(c), chatType: c.threadProperties?.threadType || c.threadType || 'chat', messages, key })
    }
    return out
  }

  async function storeLoop() {
    for (;;) {
      try {
        const chats = await readStore()
        STORE.ok = true
        STORE.error = ''
        if (chats.length) {
          const r = await bg({ type: 'ingest', chats: chats.map(({ key, ...c }) => c), quietPreviews: true })
          if (r?.ok) {
            for (const c of chats) STORE.keys.set(c.chatId, c.key)
            fetchImages(r.data.need)
          }
        }
      } catch (err) {
        if (STORE.ok || !STORE.error) log('reading the Teams store failed', err)
        STORE.ok = false
        STORE.error = String(err?.message ?? err)
      }
      await sleep(4000)
    }
  }

  // ---- snapshots ------------------------------------------------------------------------------
  let lastKey = ''
  const fetched = new Set()

  async function pushSnapshot(force = false) {
    const chat = currentChat()
    const previews = scrapePreviews()
    const messages = chat ? scrapeMessages() : []
    // With the store readable, messages come from there (one source, no duplicate versions).
    const fromDom = STORE.ok ? [] : messages
    const chats = previews.filter(p => p.chatId !== chat?.chatId)
    if (chat) chats.unshift({ ...chat, messages: fromDom, preview: previews.find(p => p.chatId === chat.chatId)?.preview })
    const diag = diagnose(chat, messages)
    const key = JSON.stringify([chats, diag.problems])
    if (key === lastKey && !force) return
    const r = await bg({ type: 'ingest', chats, diag, quietPreviews: STORE.ok })
    if (!r?.ok) return log('ingest failed', r?.error)
    lastKey = key
    fetchImages(r.data.need)
  }

  function fetchImages(need = []) {
    for (const n of need) {
      const k = `${n.id}:${n.index}`
      if (fetched.has(k)) continue
      fetched.add(k)
      downloadImage(n).catch(err => log('image fetch failed', err))
    }
  }

  async function downloadImage(n) {
    const res = await fetch(n.url, { credentials: 'include' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const blob = await res.blob()
    const buf = new Uint8Array(await blob.arrayBuffer())
    let bin = ''
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
    await bg({ type: 'file', body: { chatId: n.chatId, id: n.id, index: n.index, mime: blob.type, dataBase64: btoa(bin) } })
  }

  // At most one scan per 700ms. A change right after a scan runs on the next mutation or on a
  // trailing timer; background tabs throttle that timer, but Teams mutates the DOM often enough.
  let snapRunning = false
  let snapDirty = false
  let lastScan = 0
  let trailing = 0
  async function snapshotSoon() {
    if (snapRunning) { snapDirty = true; return }
    const wait = 700 - (Date.now() - lastScan)
    if (wait > 0) {
      if (!trailing) trailing = setTimeout(() => { trailing = 0; snapshotSoon() }, wait)
      return
    }
    snapRunning = true
    try {
      do {
        snapDirty = false
        lastScan = Date.now()
        await pushSnapshot().catch(err => log('snapshot failed', err))
      } while (snapDirty && Date.now() - lastScan >= 700)
    } finally {
      snapRunning = false
      if (snapDirty) snapshotSoon()
    }
  }
  new MutationObserver(snapshotSoon).observe(document.body, { subtree: true, childList: true, characterData: true })

  // ---- commands -------------------------------------------------------------------------------
  // Resolves as soon as fn() is truthy: re-checked on every DOM change (observers are not throttled
  // in background tabs) and on a short tick; checked once more at the deadline, so a late tick
  // never reports a timeout for a condition that already holds.
  function waitFor(fn, ms) {
    return new Promise(resolve => {
      const end = Date.now() + ms
      let done = false
      let queued = false
      const finish = v => { if (done) return; done = true; obs.disconnect(); resolve(v) }
      const check = () => { const v = fn(); if (v) finish(v); return v }
      const obs = new MutationObserver(() => {
        if (done || queued) return
        queued = true
        queueMicrotask(() => { queued = false; if (!done) check() })
      })
      if (check()) return
      obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      ;(async () => {
        while (!done) {
          await sleep(Math.min(250, Math.max(0, end - Date.now())))
          if (done || check()) return
          if (Date.now() >= end) return finish(null)
        }
      })()
    })
  }

  // Teams renders on animation frames, which Chrome stops in a tab you cannot see: a click there
  // changes nothing on screen until the tab is shown. Before a command that must change the page,
  // check that frames run; if not, bring the tab to the front.
  const framesRun = () => new Promise(resolve => {
    let done = false
    requestAnimationFrame(() => { done = true; resolve(true) })
    sleep(1000).then(() => { if (!done) { done = true; resolve(false) } })
  })
  // Some steps need Teams to paint (the Reply menu, scrolling history). Chrome stops painting a tab
  // that is minimized or fully covered. By default we never pull Chrome to the front (it would
  // interrupt whatever you are doing); the step fails with an explanation instead. The option
  // "Bring Teams to the front when a step needs it" restores the old behaviour.
  async function ensureRendering(what = 'this step') {
    if (await framesRun()) return
    const { allowFront = false } = await chrome.storage.local.get('allowFront').catch(() => ({}))
    if (allowFront) {
      await bg({ type: 'front' })
      for (let i = 0; i < 3; i++) if (await framesRun()) return
    }
    throw new Error(`Teams is not drawing the page right now (its tab is hidden: in a collapsed group, behind another tab, or its window is minimized), and ${what} needs it. teams-sync does not pull Chrome to the front by itself: keep the Teams window visible somewhere (it does not need focus), or enable "Bring Teams to the front when a step needs it" in the extension options, then retry.`)
  }

  class ReloadingIntoChat extends Error {}
  let commandAttempt = 1 // attempt number of the command being run (each reload hands it back once)

  function reloadInto(chatId) {
    const key = Object.keys(localStorage).find(k => k.endsWith('-mainAppWindowActiveEntities'))
    if (!key) return false
    try {
      const raw = localStorage.getItem(key)
      const state = JSON.parse(raw)
      const ents = state.activeEntities || (state.activeEntities = {})
      const cur = ents.mainEntity
      if (cur?.type === 'chats' && cur.id) {
        localStorage.setItem(key, raw.split(cur.id).join(chatId))
      } else {
        const ent = { action: 'view', entityState: { flushableByLinkedEntity: true }, id: chatId, linkedEntity: null, options: '{"isViewFromSimpleCollab":true}', type: 'chats', windowOptions: null }
        ents.mainEntity = ent
        ents.headerEntity = { ...ent }
        localStorage.setItem(key, JSON.stringify(state))
      }
      setTimeout(() => location.reload(), 300)
      return true
    } catch (err) {
      log('reload into chat failed', err)
      return false
    }
  }

  async function openChat(chatId) {
    if (currentChat()?.chatId === chatId && document.querySelector(S.editor)) return
    const title = document.getElementById(S.sidebarTitlePrefix + chatId)
    if (!title) throw new Error('Chat is not in the Teams sidebar. Scroll the chat list in the Teams tab (or search it there) and open it once.')
    const switched = () => currentChat()?.chatId === chatId && document.querySelector(S.editor)
    title.closest(S.sidebarItem)?.click()
    if (!await waitFor(switched, 10_000)) {
      // A hidden tab never finishes a click-driven switch (checked: still not switched after 3 min).
      // Teams restores its last open chat from localStorage at start-up, so point that at the target
      // and reload: the page opens straight into the chat, no drawing needed. The bridge hands the
      // command to the reloaded page, which finds the chat already open and carries on.
      if (commandAttempt < 3 && reloadInto(chatId)) throw new ReloadingIntoChat()
      throw new Error('Teams did not switch to the chat.')
    }
    await waitFor(() => document.querySelector(S.message), 5000)
    await sleep(800)
    await pushSnapshot(true)
  }

  const editorText = ed => (ed.querySelector('.ck-placeholder') ? '' : norm(ed.innerText))

  async function startQuotedReply(mid) {
    const el = document.querySelector(`${S.message}[data-mid="${mid}"]`)
    if (!el) throw new Error(`Message ${mid} is not on screen in the Teams tab; scroll to it (teams_load_history) or send without reply_to.`)
    el.scrollIntoView({ block: 'center' })
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    el.focus()
    const more = await waitFor(() => document.querySelector(`${S.messageActions} ${S.messageActionsMore}`), 3000)
    if (!more) throw new Error('Message actions menu did not appear.')
    more.click()
    const item = await waitFor(() => document.querySelector(S.quotedReplyMenuItem), 3000)
    if (!item) throw new Error('"Reply" is not available for this message.')
    item.click()
    await sleep(600)
  }

  // Paste replaces the current selection, which after "Reply" can cover the quote card.
  function caretToEnd(ed) {
    const ps = ed.querySelectorAll('p')
    const range = document.createRange()
    range.selectNodeContents(ps.length ? ps[ps.length - 1] : ed)
    range.collapse(false)
    const sel = getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  }

  // Asks page-hook.js (page world, sees the editor object) to write the message into the editor.
  // The hook answers synchronously inside dispatchEvent.
  // The page hook (page-hook.js, page world) is declared in the manifest, but Chrome does not
  // always inject it into the Teams page. Check it live; if it does not answer, ask the service
  // worker to inject it now (chrome.scripting, world MAIN).
  function hookAlive() {
    const root = document.documentElement
    root.removeAttribute('data-teams-sync-pong')
    document.dispatchEvent(new Event('teams-sync-ping'))
    const ok = root.hasAttribute('data-teams-sync-pong')
    root.removeAttribute('data-teams-sync-pong')
    return ok
  }
  let hookProblem = ''
  async function ensureHook() {
    if (hookAlive()) return true
    const r = await bg({ type: 'inject-hook' })
    const alive = hookAlive()
    hookProblem = alive ? '' : r?.ok
      ? `injected, but no answer (world=${r.data?.world ?? '?'}, marker=${r.data?.marker ?? '?'}, pageSeesHook=${r.data?.seen ?? '?'})`
      : `injection failed: ${r?.error ?? 'no reply from the service worker'}`
    return alive
  }

  // Request and answer travel as DOM attributes (both worlds see the DOM; event.detail does not cross).
  async function composeViaHook(segments, extra = {}) {
    const root = document.documentElement
    if (!await ensureHook()) return { ok: false, error: `the page hook could not be loaded into the Teams tab (${hookProblem})` }
    const id = crypto.randomUUID()
    root.removeAttribute('data-teams-sync-compose-result')
    root.setAttribute('data-teams-sync-compose', JSON.stringify({ id, segments, ...extra }))
    document.dispatchEvent(new Event('teams-sync-compose'))
    root.removeAttribute('data-teams-sync-compose')
    try {
      const d = JSON.parse(root.getAttribute('data-teams-sync-compose-result') || '')
      root.removeAttribute('data-teams-sync-compose-result')
      if (d.id === id) return d
    } catch {}
    return { ok: false, error: 'page hook did not answer' }
  }

  function paste(ed, data) {
    const dt = new DataTransfer()
    if (typeof data === 'string') dt.setData('text/plain', data)
    else for (const f of data) dt.items.add(f)
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }

  function b64ToFile(img) {
    const bin = atob(img.dataBase64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new File([bytes], img.name, { type: img.mime })
  }

  // ---- drafts ---------------------------------------------------------------------------------
  const wellNames = () => [...document.querySelectorAll(S.fileWellItem)].map(g => g.getAttribute('aria-label') || '')
  // The text you see in the box, without a quote card's preview.
  // Read block by block: innerText on a detached clone has no layout and glues paragraphs together.
  function draftText(ed) {
    if (ed.querySelector('.ck-placeholder')) return ''
    const lines = []
    for (const block of ed.children) {
      if (block.tagName === 'CARD') continue
      lines.push(block.textContent)
    }
    return norm(lines.join('\n'))
  }
  const draftOf = ed => ({ text: draftText(ed), quote: !!ed.querySelector('card'), images: wellNames() })
  const draftEmpty = d => !d.text && !d.quote && !d.images.length

  // A draft is teams-sync's own leftover when it matches what a recent send to this chat tried to
  // put there: the bridge keeps that history on disk and passes it with every send, so this works
  // across extension reloads, tab reloads and server restarts. Image names are not compared (Teams
  // may rename an upload); only how many there are.
  function isOurLeftover(d, recent = []) {
    if (!recent.length) return false
    const bare = x => norm(x).replace(/@/g, '')
    const textOk = !d.text || recent.some(a => a.text && bare(d.text) === bare(a.text))
    const imagesOk = d.images.length <= Math.max(0, ...recent.map(a => a.images || 0))
    const quoteOk = !d.quote || recent.some(a => a.quote)
    return textOk && imagesOk && quoteOk
  }

  async function discardDraft() {
    for (const b of document.querySelectorAll(S.fileWellRemove)) b.click()
    await waitFor(() => !document.querySelector(S.fileWellItem), 3000)
    const ed = document.querySelector(S.editor)
    // Empty the editor through its own API (no dialog, works in a background tab).
    if (ed && !draftEmpty(draftOf(ed))) await composeViaHook([], { clear: true })
    if (ed && !draftEmpty(draftOf(document.querySelector(S.editor) ?? ed))) {
      document.querySelector(S.discardDraftButton)?.click()
      const confirm = await waitFor(() => [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find(b => S.discardConfirm.test(norm(b.innerText))), 3000)
      confirm?.click()
    }
    if (!await waitFor(() => { const e = document.querySelector(S.editor); return e && draftEmpty(draftOf(e)) }, 5000)) {
      throw new Error('Could not clear the leftover draft from an earlier failed send; clear the message box in the Teams tab.')
    }
  }

  // Images can land in the message box after a send already gave up (Teams processed them late).
  // Keep removing late images for a while, as long as the box holds no text of yours.
  function sweepLateImages(ownText, ms) {
    const end = Date.now() + ms
    const obs = new MutationObserver(() => {
      if (Date.now() > end) return obs.disconnect()
      const ed = document.querySelector(S.editor)
      const t = ed ? draftText(ed) : ''
      if (t && t !== norm(ownText)) return obs.disconnect() // you started writing: leave the box alone
      for (const b of document.querySelectorAll(S.fileWellRemove)) b.click()
    })
    obs.observe(document.body, { subtree: true, childList: true })
    setTimeout(() => obs.disconnect(), ms)
  }

  // Attach through Teams' own "Attach media → Upload from this device" input (see page-hook.js).
  async function attachViaPicker(files) {
    const btn = document.querySelector(S.attachMediaButton)
    if (!btn || !await ensureHook()) return false
    for (const e of document.querySelectorAll('[data-teams-sync-picked]')) e.removeAttribute('data-teams-sync-picked')
    const root = document.documentElement
    root.setAttribute('data-teams-sync-pick', '1')
    try {
      btn.click()
      const picked = () => document.querySelector('input[type="file"][data-teams-sync-picked]')
      const first = await waitFor(() => picked() || [...document.querySelectorAll('[role="menuitem"]')].find(e => S.uploadFromDevice.test(e.innerText)), 3000)
      if (!first) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return false }
      if (!(first instanceof HTMLInputElement)) first.click()
      const input = await waitFor(picked, 3000)
      if (!input) return false
      const dt = new DataTransfer()
      for (const f of files) dt.items.add(f)
      input.files = dt.files
      input.removeAttribute('data-teams-sync-picked')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    } finally {
      root.removeAttribute('data-teams-sync-pick')
    }
  }

  async function send(item) {
    const { text = '', segments = [], replyTo, images = [], recent = [], startedAt = 0, attempt = 1 } = item.payload ?? {}
    await openChat(item.chatId)
    // A retry after the tab was frozen or reloaded mid-send: if the message already went out, done.
    if (attempt > 1) {
      await sleep(1500)
      const already = scrapeMessages().find(m => m.fromMe && Date.parse(m.time) >= startedAt - 5000
        && (!text || norm(m.text) === norm(text)) && (m.attachments ?? []).length >= images.length)
      if (already) return { messageId: already.id, alreadySent: true }
    }
    let ed = document.querySelector(S.editor)
    if (!ed) throw new Error('Message box not found.')
    const existing = draftOf(ed)
    if (!draftEmpty(existing)) {
      if (!isOurLeftover(existing, recent)) {
        throw new Error(`The chat's message box holds a draft that does not match any recent teams-sync send (text: "${existing.text.slice(0, 60)}", ${existing.images.length} image(s)); it looks typed by you, so it is left alone. Clear or send it in Teams, then retry.`)
      }
      await discardDraft()
    }
    const files = images.map(b64ToFile)
    try {
      // The Reply menu and quote card are rendered by Teams: they need a tab that renders.
      if (replyTo) { await ensureRendering('quote-reply'); await startQuotedReply(replyTo) }
      ed = document.querySelector(S.editor)
      const before = new Set([...document.querySelectorAll(S.message)].map(m => m.getAttribute('data-mid')))
      if (files.length) {
        const enough = () => document.querySelectorAll(S.fileWellItem).length >= files.length
        let viaPicker = await attachViaPicker(files)
        if (!viaPicker) {
          await ensureRendering('attaching images by paste')
          ed = document.querySelector(S.editor) ?? ed
          ed.focus()
          paste(ed, files)
        }
        let ok = await waitFor(enough, 30000)
        if (!ok) {
          // Teams may be paused (window hidden behind other apps): try to get it painting, wait again.
          await ensureRendering().catch(() => {})
          ok = await waitFor(enough, 30000)
        }
        if (!ok) {
          sweepLateImages(text, 180000)
          throw new Error(`Teams did not attach the image(s) within 60s (${viaPicker ? 'upload' : 'paste'}; tab ${document.hidden ? 'hidden' : 'visible'}, window ${document.hasFocus() ? 'focused' : 'not focused'}). Nothing was sent; late images are removed automatically, so retrying is safe.`)
        }
        await sleep(3000) // Teams ignores Send while the attached image is still uploading
      }
      if (replyTo && !ed.querySelector('card')) throw new Error('Teams did not add the quoted message to the reply.')
      if (text) {
        const segs = segments.length ? segments : [{ text }]
        const composed = await composeViaHook(segs)
        if (!composed.ok) {
          if (segs.some(sg => sg.mention)) throw new Error(`Could not add the @mention: ${composed.error}`)
          ed.focus()
          caretToEnd(ed)
          await sleep(200)
          paste(ed, text)
        }
        // The box shows mentions without "@"; compare without it.
        const bare = x => norm(x).replace(/@/g, '')
        if (!await waitFor(() => bare(draftText(document.querySelector(S.editor) ?? ed)).includes(bare(text)), 3000)) {
          throw new Error(`Writing into the message box failed (box shows: ${editorText(ed).slice(0, 80)}).`)
        }
      }
      await sleep(700)
      const isSent = m => m.fromMe && !before.has(m.id)
      const draftLeft = () => editorText(document.querySelector(S.editor) ?? ed) || document.querySelector(S.fileWellItem)
      // Teams ignores a Send click while an attached image is still uploading (no visible sign of it);
      // click again only while the draft is still there and nothing new of ours appeared (no double send).
      for (let attempt = 0; attempt < (files.length ? 8 : 3); attempt++) {
        const btn = await waitFor(() => { const b = document.querySelector(S.sendButton); return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b }, 5000)
        if (!btn) throw new Error('Send button not available.')
        btn.click()
        if (await waitFor(() => !draftLeft() || scrapeMessages().some(isSent), 5000)) break
      }
      const sent = await waitFor(() => scrapeMessages().find(m => isSent(m)
        && (!text || norm(m.text) === norm(text))
        && (!files.length || (m.attachments ?? []).length >= files.length)
        && (!replyTo || !!m.quote)
        && (m.mentions ?? []).length >= segments.filter(sg => sg.mention).length), document.hidden ? 100_000 : 30_000)
      if (!sent) throw new Error('Clicked Send but the message did not appear as sent within 30s. Check the Teams tab before retrying.')
      await pushSnapshot(true)
      return { messageId: sent.id }
    } catch (err) {
      // Leave nothing half-built behind: clear what we put in the box, or the next send stops on it.
      const now = document.querySelector(S.editor)
      if (now && !draftEmpty(draftOf(now)) && isOurLeftover(draftOf(now), recent)) await discardDraft().catch(() => {})
      throw err
    }
  }

  async function history(item) {
    const { until, maxScrolls = 40 } = item.payload ?? {}
    await openChat(item.chatId)
    await ensureRendering('loading older messages')
    const vp = document.querySelector(S.viewport)
    if (!vp) throw new Error('Message list not found.')
    const oldest = () => scrapeMessages()[0]?.time
    let stale = 0
    let scrolls = 0
    let reachedStart = false
    while (scrolls < maxScrolls) {
      const before = oldest()
      vp.scrollTop = 0
      vp.dispatchEvent(new Event('scroll'))
      scrolls++
      const moved = await waitFor(() => oldest() !== before, 4000)
      await pushSnapshot(true)
      if (until && oldest() && oldest() <= until) break
      if (!moved) {
        if (++stale >= 3) { reachedStart = true; break }
      } else stale = 0
    }
    return { scrolls, oldest: oldest(), reachedStart }
  }

  const COMMANDS = { send, open: async item => { await openChat(item.chatId); return {} }, history }

  // Long-poll loop: each request waits up to 25s on the bridge, so commands start right away even
  // when this tab is in the background. Only the retry delay after an error uses a timer.
  async function pollLoop() {
    for (;;) {
      const r = await bg({ type: 'outbox', wait: 25, tab: TAB, visible: !document.hidden, v: VERSION })
      if (!r?.ok) { await sleep(3000); continue }
      await runItems(r.data.items)
    }
  }

  async function runItems(items) {
    {
      for (const item of items) {
        try {
          commandAttempt = item.payload?.attempt ?? 1
          const run = COMMANDS[item.kind]
          if (!run) throw new Error(`Unknown command ${item.kind}; update the extension.`)
          // Tell the bridge we are still working, so a long send/history is not timed out midway.
          let working = true
          ;(async () => { while (working) { await sleep(10000); if (working) bg({ type: 'progress', id: item.id }) } })()
          const data = await run(item).finally(() => { working = false })
          await bg({ type: 'done', id: item.id, ok: true, data })
        } catch (err) {
          // The page is reloading into the target chat: hand the command back so the new page runs it.
          if (err instanceof ReloadingIntoChat) { await bg({ type: 'requeue', id: item.id }); continue }
          await bg({ type: 'done', id: item.id, ok: false, error: String(err.message ?? err) })
        }
      }
    }
  }

  pollLoop()
  storeLoop()
  // The bridge sends commands to the tab you are looking at: report visibility changes right away.
  document.addEventListener('visibilitychange', () => pushSnapshot(true).catch(err => log('snapshot failed', err)))
  setTimeout(() => pushSnapshot(true), 1500)
  // Resend a full snapshot now and then so the bridge recovers after it restarts.
  setInterval(() => pushSnapshot(true), 60_000)
  window.__teamsSyncDebug = { currentChat, scrape: scrapeMessages, previews: scrapePreviews, diagnose: () => diagnose(currentChat(), scrapeMessages()) }
  log('content script ready', VERSION)
})()
