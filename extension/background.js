// Talks to the local teams-sync bridge on behalf of the content script and shows a badge per tab:
// "on" (green) connected, "!" (orange) Teams page changed, "off" (red) bridge unreachable.
async function config() {
  const { port = 8790, token = '' } = await chrome.storage.local.get(['port', 'token'])
  return { port, token }
}

async function call(path, body) {
  const { port, token } = await config()
  if (!token) throw new Error('Set the bridge token in the extension options (run: teams-sync token)')
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-teams-sync-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`bridge ${path} -> ${res.status}`)
  return res.json()
}

const tabProblems = new Map()

function badge(tabId, state, title) {
  if (tabId === undefined) return
  const look = { on: ['on', '#2e7d32'], warn: ['!', '#ef6c00'], off: ['off', '#c62828'] }[state]
  chrome.action.setBadgeText({ tabId, text: look[0] }).catch(() => {})
  chrome.action.setBadgeBackgroundColor({ tabId, color: look[1] }).catch(() => {})
  chrome.action.setTitle({ tabId, title: `teams-sync: ${title}` }).catch(() => {})
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabId = sender.tab?.id
  noteContact(tabId)
  const run = async () => {
    switch (msg.type) {
      case 'ingest': return call('/ingest', { chats: msg.chats, diag: msg.diag, quietPreviews: msg.quietPreviews })
      case 'file': return call('/file', msg.body)
      case 'outbox': {
        const q = new URLSearchParams()
        if (msg.wait) q.set('wait', String(msg.wait))
        if (msg.tab) q.set('tab', msg.tab)
        if (msg.visible !== undefined) q.set('visible', msg.visible ? '1' : '0')
        if (msg.v) q.set('v', msg.v)
        return call(`/outbox${q.size ? `?${q}` : ''}`)
      }
      // Brings the calling Teams tab to the front (Teams only processes pasted images in a visible tab).
      case 'front': {
        if (tabId === undefined) throw new Error('no tab')
        // Only when you allowed it in the options: it moves Chrome over whatever you are doing.
        const { allowFront = false } = await chrome.storage.local.get('allowFront')
        if (!allowFront) throw new Error('bringing Teams to the front is disabled in the options')
        const tab = await chrome.tabs.update(tabId, { active: true })
        await chrome.windows.update(tab.windowId, { focused: true })
        return true
      }
      // Exact timer for a background tab (its own timers are throttled by Chrome).
      case 'sleep': return new Promise(r => setTimeout(r, Math.max(0, Math.min(Number(msg.ms) || 0, 60_000))))
      // Injects page-hook.js into the Teams page's own world when the manifest injection did not run.
      case 'inject-hook': {
        if (tabId === undefined) throw new Error('no tab')
        await chrome.scripting.executeScript({ target: { tabId }, files: ['page-hook.js'], world: 'MAIN', injectImmediately: true })
        // Report what the page world sees, to tell "not injected" from "injected but unreachable".
        const [probe] = await chrome.scripting.executeScript({
          target: { tabId }, world: 'MAIN',
          func: () => ({ seen: !!window.__teamsSyncComposeHook, marker: document.documentElement.getAttribute('data-teams-sync-pong'), world: 'main' }),
        })
        return probe?.result ?? null
      }
      case 'progress': return call(`/outbox/${msg.id}/progress`, {})
      case 'requeue': return call(`/outbox/${msg.id}/requeue`, {})
      case 'done': return call(`/outbox/${msg.id}`, { ok: msg.ok, error: msg.error, data: msg.data })
      case 'health': return call('/health')
      default: throw new Error(`unknown message ${msg.type}`)
    }
  }
  run().then(
    data => {
      if (msg.type === 'ingest') tabProblems.set(tabId, msg.diag?.problems ?? [])
      if (msg.type === 'ingest' || msg.type === 'outbox') {
        const problems = tabProblems.get(tabId) ?? []
        badge(tabId, problems.length ? 'warn' : 'on', problems.length ? problems.join('; ') : 'connected')
      }
      reply({ ok: true, data })
    },
    err => {
      if (!['health', 'sleep', 'progress'].includes(msg.type)) badge(tabId, 'off', `bridge unreachable: ${err.message ?? err}`)
      reply({ ok: false, error: String(err.message ?? err) })
    },
  )
  return true
})

// ---- watchdog ---------------------------------------------------------------------------------
// A Teams tab can stay on screen while its content script is gone: the extension was reloaded
// (old scripts lose their connection), Memory Saver discarded the tab, or Chrome froze it in the
// background. Only this service worker can fix that, so an alarm checks every 30s and reloads or
// reopens the Teams tab instead of leaving it to the user.
const TEAMS_URL = 'https://teams.live.com/v2/'
const STALE_MS = 90_000 // a healthy tab talks at least every ~25s (long-poll)
const PING_MS = 3_000
const RELOAD_COOLDOWN_MS = 3 * 60_000
const IN_USE_GRACE_MS = 10 * 60_000 // the tab you are looking at is reloaded only when urgent or long dead
const VERSION = chrome.runtime.getManifest().version

const lastContact = new Map() // tabId -> ms; lost when the worker sleeps, then rebuilt by ping
const lastReload = new Map()
let lastAction = ''
let lastActionAt = 0

function newer(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  }
  return false
}

function noteContact(tabId) {
  if (tabId !== undefined) lastContact.set(tabId, Date.now())
}

function act(text) {
  lastAction = text
  lastActionAt = Date.now()
  console.info('[teams-sync watchdog]', text)
}

function ping(tabId) {
  return new Promise(resolve => {
    const t = setTimeout(() => resolve(false), PING_MS)
    chrome.tabs.sendMessage(tabId, { type: 'ping' }).then(
      r => { clearTimeout(t); resolve(!!r?.pong) },
      () => { clearTimeout(t); resolve(false) }, // no receiver: script gone or orphaned
    )
  })
}

async function reloadTab(tab, why, cooldown = RELOAD_COOLDOWN_MS) {
  const prev = lastReload.get(tab.id) ?? 0
  if (Date.now() - prev < cooldown) return
  lastReload.set(tab.id, Date.now())
  lastContact.delete(tab.id)
  await chrome.tabs.reload(tab.id).catch(() => {})
  act(`reloaded Teams tab (${why})`)
}

let running = false
async function watchdog() {
  if (running) return
  running = true
  try {
    const { token, autoOpen = true } = await chrome.storage.local.get(['token', 'autoOpen'])
    if (!token) return
    const tabs = await chrome.tabs.query({ url: 'https://teams.live.com/*' })
    // The permission applies to pages loaded after it is set: reload Teams tabs once.
    if (await keepTeamsUnfrozen()) for (const t of tabs) await reloadTab(t, 'notification permission granted', 0)
    // Keep Teams loaded: Memory Saver must not discard it.
    for (const t of tabs) if (t.autoDiscardable !== false) chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {})
    let view
    try {
      view = await call('/watchdog', {
        version: VERSION, tabs: tabs.length, lastAction, lastActionAt,
        tabState: tabs.map(t => ({ frozen: t.frozen, discarded: t.discarded, active: t.active, status: t.status, audible: t.audible,
          contactAgo: lastContact.has(t.id) ? Math.round((Date.now() - lastContact.get(t.id)) / 1000) : null })),
      })
    } catch {
      return // no bridge: no Claude client is running, nothing to serve
    }
    // Unpacked from the teams-sync repo: when the files on disk are newer, reload ourselves (Chrome
    // re-reads the folder; onInstalled then reloads the Teams tabs). Once per version, in case this
    // extension was loaded from another folder and reloading does not change it.
    if (view.extensionOnDisk && newer(view.extensionOnDisk, VERSION)) {
      // Chrome disables an extension that reloads itself too often: at most once per 15 minutes.
      const { triedReloadTo, lastSelfReload = 0 } = await chrome.storage.local.get(['triedReloadTo', 'lastSelfReload'])
      if (triedReloadTo !== view.extensionOnDisk && Date.now() - lastSelfReload > 15 * 60_000) {
        await chrome.storage.local.set({ triedReloadTo: view.extensionOnDisk, lastSelfReload: Date.now() })
        act(`updating extension ${VERSION} → ${view.extensionOnDisk}`)
        chrome.runtime.reload()
        return
      }
    }
    const { dedicatedWindow = true, groupTitle = '' } = await chrome.storage.local.get(['dedicatedWindow', 'groupTitle'])
    if (!tabs.length) {
      if (autoOpen || view.urgent) {
        // Never in front: a background tab, or its own unfocused window.
        const tab = dedicatedWindow
          ? (await createOwnWindow({ url: TEAMS_URL }, await chrome.windows.getLastFocused().catch(() => null)))?.tabs?.[0]
          : await chrome.tabs.create({ url: TEAMS_URL, active: false }).catch(() => null)
        if (tab && groupTitle) await putInGroup(tab, groupTitle)
        act(`opened Teams ${dedicatedWindow ? 'in its own window' : 'in a background tab'} (none was open)`)
      }
      return
    }
    // Teams only draws (and so only switches chats, sends to another chat, loads history) while it
    // is visible. A tab in a collapsed group or behind other tabs is not; a small window of its own is.
    if (dedicatedWindow) await keepInOwnWindow(tabs[0], view.urgent)
    if (groupTitle) await putInGroup(tabs[0], groupTitle)
    for (const tab of tabs) {
      if (tab.discarded) { await reloadTab(tab, 'discarded by Chrome'); continue }
      // Frozen by Chrome (Energy Saver): its JavaScript is stopped, so it neither syncs nor sends.
      if (tab.frozen) { await reloadTab(tab, 'frozen by Chrome', view.urgent ? 30_000 : undefined); continue }
      if (tab.status === 'loading') continue
      const last = lastContact.get(tab.id) ?? 0
      if (Date.now() - last < STALE_MS && view.tabAlive) continue
      if (await ping(tab.id)) { noteContact(tab.id); continue }
      const win = await chrome.windows.get(tab.windowId).catch(() => undefined)
      const inUse = tab.active && !!win?.focused
      if (inUse && !view.urgent && last && Date.now() - last < IN_USE_GRACE_MS) continue
      await reloadTab(tab, last ? `no contact for ${Math.round((Date.now() - last) / 1000)}s` : 'content script not running')
    }
  } finally {
    running = false
  }
}

// Chrome freezes background tabs (all JavaScript stops) unless the site may show notifications.
// Allow notifications for teams.live.com only, so the Teams tab keeps running in the background.
async function keepTeamsUnfrozen() {
  try {
    const { setting } = await chrome.contentSettings.notifications.get({ primaryUrl: 'https://teams.live.com/' })
    if (setting === 'allow') return false
    await chrome.contentSettings.notifications.set({ primaryPattern: 'https://teams.live.com/*', setting: 'allow' })
    act('allowed notifications for teams.live.com (stops Chrome freezing the tab)')
    return true
  } catch (err) {
    console.warn('[teams-sync] could not set the notification permission', err)
    return false
  }
}

// ---- Teams window and tab group ---------------------------------------------------------------
const WIN_W = 480
const WIN_H = 680

// Bottom-right corner of the given window (or of a typical screen when unknown).
function corner(ref) {
  const right = (ref?.left ?? 0) + (ref?.width ?? 1440)
  const bottom = (ref?.top ?? 0) + (ref?.height ?? 900)
  return { left: Math.max(0, right - WIN_W - 8), top: Math.max(0, bottom - WIN_H - 8), width: WIN_W, height: WIN_H }
}

async function createOwnWindow(what, ref) {
  const win = await chrome.windows.create({ ...what, ...corner(ref), focused: false, type: 'normal' }).catch(err => {
    console.warn('[teams-sync] could not create the Teams window', err)
    return null
  })
  if (win) await chrome.storage.local.set({ teamsWindowId: win.id })
  return win
}

async function keepInOwnWindow(tab, urgent) {
  const win = await chrome.windows.get(tab.windowId, { populate: true }).catch(() => null)
  if (!win) return
  if (win.type === 'normal' && win.tabs.length === 1) {
    // Already alone. A minimized window does not draw: restore it (without focus) when a command waits.
    if (win.state === 'minimized' && urgent) {
      await chrome.windows.update(win.id, { state: 'normal', focused: false }).catch(() => {})
      act('restored the minimized Teams window')
    }
    return
  }
  if (tab.active && win.focused) return // you are using it right now: move it later
  if (await createOwnWindow({ tabId: tab.id }, win)) act('moved Teams into its own small window')
}

async function putInGroup(tab, title) {
  try {
    const fresh = await chrome.tabs.get(tab.id)
    const groups = await chrome.tabGroups.query({ windowId: fresh.windowId, title })
    if (groups[0] && fresh.groupId === groups[0].id) return
    if (groups[0]) {
      await chrome.tabs.group({ tabIds: [fresh.id], groupId: groups[0].id })
    } else {
      const groupId = await chrome.tabs.group({ tabIds: [fresh.id], createProperties: { windowId: fresh.windowId } })
      await chrome.tabGroups.update(groupId, { title, collapsed: false })
    }
  } catch (err) {
    console.warn('[teams-sync] could not put Teams in the tab group', err)
  }
}

function ensureAlarm() {
  chrome.alarms.get('watchdog').then(a => { if (!a) chrome.alarms.create('watchdog', { periodInMinutes: 0.5 }) })
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === 'watchdog') watchdog() })
chrome.runtime.onStartup.addListener(ensureAlarm)
chrome.runtime.onInstalled.addListener(async details => {
  ensureAlarm()
  // Scripts in tabs opened before this install/update are disconnected: reload those tabs.
  if (details.reason === 'install' || details.reason === 'update') {
    const tabs = await chrome.tabs.query({ url: 'https://teams.live.com/*' })
    for (const t of tabs) chrome.tabs.reload(t.id).catch(() => {})
    if (tabs.length) act(`reloaded ${tabs.length} Teams tab(s) after extension ${details.reason}`)
  }
})
ensureAlarm()
