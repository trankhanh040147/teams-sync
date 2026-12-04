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
    return { url: location.href, tab: TAB, visible: !document.hidden, openChatId: chat?.chatId ?? null, messagesOnScreen: messages.length, problems, version: VERSION }
  }

  // ---- snapshots ------------------------------------------------------------------------------
  let lastKey = ''
  const fetched = new Set()

  async function pushSnapshot(force = false) {
    const chat = currentChat()
    const previews = scrapePreviews()
    const messages = chat ? scrapeMessages() : []
    const chats = previews.filter(p => p.chatId !== chat?.chatId)
    if (chat) chats.unshift({ ...chat, messages, preview: previews.find(p => p.chatId === chat.chatId)?.preview })
    const diag = diagnose(chat, messages)
    const key = JSON.stringify([chats, diag.problems])
    if (key === lastKey && !force) return
    const r = await bg({ type: 'ingest', chats, diag })
    if (!r?.ok) return log('ingest failed', r?.error)
    lastKey = key
    for (const n of r.data.need ?? []) {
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
  async function ensureRendering() {
    if (await framesRun()) return
    await bg({ type: 'front' })
    for (let i = 0; i < 3; i++) if (await framesRun()) return
    throw new Error('The Teams tab is not rendering (Chrome pauses tabs you cannot see). Bring the Teams window to the front and retry.')
  }

  async function openChat(chatId) {
    if (currentChat()?.chatId === chatId && document.querySelector(S.editor)) return
    await ensureRendering()
    const title = document.getElementById(S.sidebarTitlePrefix + chatId)
    if (!title) throw new Error('Chat is not in the Teams sidebar. Scroll the chat list in the Teams tab (or search it there) and open it once.')
    title.closest(S.sidebarItem)?.click()
    if (!await waitFor(() => currentChat()?.chatId === chatId && document.querySelector(S.editor), 10000)) {
      throw new Error('Teams did not switch to the chat within 10s.')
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

  async function send(item) {
    const { text = '', replyTo, images = [] } = item.payload ?? {}
    await openChat(item.chatId)
    let ed = document.querySelector(S.editor)
    if (!ed) throw new Error('Message box not found.')
    if (editorText(ed) || ed.querySelector('card') || document.querySelector(S.fileWellItem)) throw new Error('The chat has an unsent draft in the message box; not overwriting it.')
    // The Reply menu and quote card are rendered by Teams: they need a tab that renders.
    if (replyTo) { await ensureRendering(); await startQuotedReply(replyTo) }
    ed = document.querySelector(S.editor)
    const before = new Set([...document.querySelectorAll(S.message)].map(m => m.getAttribute('data-mid')))
    ed.focus()
    if (images.length) {
      // Teams attaches a pasted image only while it renders (text is fine in the background).
      await ensureRendering()
      ed = document.querySelector(S.editor) ?? ed
      ed.focus()
      paste(ed, images.map(b64ToFile))
      // On failure remove what was attached, or the next send would carry it a second time.
      if (!await waitFor(() => document.querySelectorAll(S.fileWellItem).length >= images.length, 20000)) {
        for (const b of document.querySelectorAll(S.fileWellRemove)) b.click()
        throw new Error(`Teams did not accept the image(s) (tab ${document.hidden ? 'hidden' : 'visible'}, window ${document.hasFocus() ? 'focused' : 'not focused'}).`)
      }
      await sleep(1500)
    }
    if (replyTo && !ed.querySelector('card')) throw new Error('Teams did not add the quoted message to the reply.')
    if (text) {
      ed.focus()
      caretToEnd(ed)
      await sleep(200)
      paste(ed, text)
      if (!await waitFor(() => editorText(ed).includes(norm(text)), 3000)) {
        throw new Error(`Typing into the message box failed (box shows: ${editorText(ed).slice(0, 80)}).`)
      }
    }
    await sleep(700)
    const isSent = m => m.fromMe && !before.has(m.id)
    const draftLeft = () => editorText(document.querySelector(S.editor) ?? ed) || document.querySelector(S.fileWellItem)
    // Teams sometimes ignores a click that lands right after a paste/upload; click again only
    // while the draft is still there and nothing new of ours has appeared (no double send).
    for (let attempt = 0; attempt < 3; attempt++) {
      const btn = await waitFor(() => { const b = document.querySelector(S.sendButton); return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b }, 5000)
      if (!btn) throw new Error('Send button not available.')
      btn.click()
      if (await waitFor(() => !draftLeft() || scrapeMessages().some(isSent), 4000)) break
    }
    const sent = await waitFor(() => scrapeMessages().find(m => isSent(m)
      && (!text || norm(m.text) === norm(text))
      && (!images.length || (m.attachments ?? []).length >= images.length)
      && (!replyTo || !!m.quote)), 30000)
    if (!sent) throw new Error('Clicked Send but the message did not appear as sent within 30s. Check the Teams tab before retrying.')
    await pushSnapshot(true)
    return { messageId: sent.id }
  }

  async function history(item) {
    const { until, maxScrolls = 40 } = item.payload ?? {}
    await openChat(item.chatId)
    await ensureRendering()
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
      const r = await bg({ type: 'outbox', wait: 25, tab: TAB, visible: !document.hidden })
      if (!r?.ok) { await sleep(3000); continue }
      await runItems(r.data.items)
    }
  }

  async function runItems(items) {
    {
      for (const item of items) {
        try {
          const run = COMMANDS[item.kind]
          if (!run) throw new Error(`Unknown command ${item.kind}; update the extension.`)
          const data = await run(item)
          await bg({ type: 'done', id: item.id, ok: true, data })
        } catch (err) {
          await bg({ type: 'done', id: item.id, ok: false, error: String(err.message ?? err) })
        }
      }
    }
  }

  pollLoop()
  // The bridge sends commands to the tab you are looking at: report visibility changes right away.
  document.addEventListener('visibilitychange', () => pushSnapshot(true).catch(err => log('snapshot failed', err)))
  setTimeout(() => pushSnapshot(true), 1500)
  // Resend a full snapshot now and then so the bridge recovers after it restarts.
  setInterval(() => pushSnapshot(true), 60_000)
  window.__teamsSyncDebug = { currentChat, scrape: scrapeMessages, previews: scrapePreviews, diagnose: () => diagnose(currentChat(), scrapeMessages()) }
  log('content script ready', VERSION)
})()
