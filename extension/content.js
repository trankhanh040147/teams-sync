// Runs on teams.live.com. Reads the open chat (and sidebar previews) from the DOM, sends
// snapshots to the local bridge, and types + sends messages the bridge queues for this tab.
(() => {
  if (window.__teamsSync) return
  window.__teamsSync = true
  const S = window.TEAMS_SYNC_SELECTORS
  const log = (...a) => console.debug('[teams-sync]', ...a)
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const norm = s => (s || '').replace(/\s+/g, ' ').trim()

  const bg = msg => new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, r => resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : r))
    } catch (err) {
      // Extension reloaded: this content script is orphaned until the tab reloads.
      resolve({ ok: false, error: String(err) })
    }
  })

  const myMri = () => document.querySelector(S.meAvatar)?.outerHTML.match(/8:[a-z]+:[^"/&\s]+/)?.[0] ?? null

  function currentChat() {
    const header = document.querySelector(S.chatHeader)
    if (!header) return null
    const chatId = header.id.slice(S.chatHeaderPrefix.length)
    const chatName = norm(document.querySelector(S.chatTitle)?.textContent) || chatId
    return { chatId, chatName }
  }

  function scrapeMessages() {
    const me = myMri()
    const out = []
    let prevSender = null
    for (const el of document.querySelectorAll(S.message)) {
      const mid = el.getAttribute('data-mid')
      const author = norm(document.getElementById(S.authorId(mid))?.textContent)
      const mri = el.closest(S.messageWrapper)?.querySelector(S.personMri)?.getAttribute('data-person-mri') ?? null
      const fromMe = [...el.classList].some(c => c.startsWith(S.myMessageClass)) || (!!mri && mri === me)
      const sender = fromMe ? 'me' : author || prevSender || 'unknown'
      if (!fromMe) prevSender = sender
      const content = document.getElementById(S.contentId(mid))
      const time = document.getElementById(S.timestampId(mid))?.getAttribute('datetime') ?? new Date(Number(mid)).toISOString()
      out.push({ id: mid, sender, fromMe, time, text: (content?.innerText ?? '').trim() })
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

  let lastKey = ''
  async function pushSnapshot() {
    const chat = currentChat()
    const previews = scrapePreviews()
    const chats = previews.filter(p => p.chatId !== chat?.chatId)
    if (chat) chats.unshift({ ...chat, messages: scrapeMessages(), preview: previews.find(p => p.chatId === chat.chatId)?.preview })
    const key = JSON.stringify(chats)
    if (key === lastKey) return
    const r = await bg({ type: 'ingest', chats })
    if (r?.ok) lastKey = key
    else log('ingest failed', r?.error)
  }

  let timer = 0
  new MutationObserver(() => {
    clearTimeout(timer)
    timer = setTimeout(pushSnapshot, 700)
  }).observe(document.body, { subtree: true, childList: true, characterData: true })

  async function waitFor(fn, ms) {
    const end = Date.now() + ms
    for (;;) {
      const v = fn()
      if (v) return v
      if (Date.now() > end) return null
      await sleep(150)
    }
  }

  async function openChat(chatId) {
    if (currentChat()?.chatId === chatId) return
    const title = document.getElementById(S.sidebarTitlePrefix + chatId)
    if (!title) throw new Error('Chat is not in the Teams sidebar; open it once in the Teams tab.')
    title.closest(S.sidebarItem)?.click()
    if (!await waitFor(() => currentChat()?.chatId === chatId && document.querySelector(S.editor), 10000)) {
      throw new Error('Teams did not switch to the chat within 10s.')
    }
  }

  function editorText(ed) {
    return ed.querySelector('.ck-placeholder') ? '' : ed.innerText.trim()
  }

  async function sendItem(item) {
    await openChat(item.chatId)
    const ed = document.querySelector(S.editor)
    if (!ed) throw new Error('Message box not found.')
    if (editorText(ed)) throw new Error('The chat has an unsent draft in the message box; not overwriting it.')
    const before = new Set([...document.querySelectorAll(S.message)].map(m => m.getAttribute('data-mid')))

    ed.focus()
    // Paste keeps newlines as paragraphs through CKEditor's clipboard pipeline.
    const dt = new DataTransfer()
    dt.setData('text/plain', item.text)
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    if (!await waitFor(() => norm(editorText(ed)) === norm(item.text), 3000)) {
      throw new Error(`Typing into the message box failed (box shows: ${editorText(ed).slice(0, 80)}).`)
    }
    const btn = await waitFor(() => { const b = document.querySelector(S.sendButton); return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b }, 3000)
    if (!btn) throw new Error('Send button not available.')
    btn.click()

    const sent = await waitFor(() => scrapeMessages().find(m => !before.has(m.id) && m.fromMe && norm(m.text) === norm(item.text)), 15000)
    if (!sent) throw new Error('Clicked Send but the message did not appear in the chat within 15s.')
  }

  let busy = false
  async function pollOutbox() {
    if (busy) return
    busy = true
    try {
      const r = await bg({ type: 'outbox' })
      for (const item of r?.ok ? r.data.items : []) {
        try {
          await sendItem(item)
          await bg({ type: 'done', id: item.id, ok: true })
        } catch (err) {
          await bg({ type: 'done', id: item.id, ok: false, error: String(err.message ?? err) })
        }
      }
    } finally {
      busy = false
    }
  }

  setInterval(pollOutbox, 2000)
  setTimeout(pushSnapshot, 1500)
  // Expose for debugging from DevTools: __teamsSyncDebug.scrape()
  window.__teamsSyncDebug = { currentChat, scrape: scrapeMessages, previews: scrapePreviews, sendItem }
  log('content script ready')
})()
