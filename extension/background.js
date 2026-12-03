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
  const run = async () => {
    switch (msg.type) {
      case 'ingest': return call('/ingest', { chats: msg.chats, diag: msg.diag })
      case 'file': return call('/file', msg.body)
      case 'outbox': return call(`/outbox${msg.wait ? `?wait=${msg.wait}` : ''}`)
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
      if (msg.type !== 'health') badge(tabId, 'off', `bridge unreachable: ${err.message ?? err}`)
      reply({ ok: false, error: String(err.message ?? err) })
    },
  )
  return true
})
