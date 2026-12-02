// Talks to the local teams-sync bridge on behalf of the content script.
// Host permission on 127.0.0.1 lets the service worker call it without CORS issues.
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

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const run = async () => {
    switch (msg.type) {
      case 'ingest': return call('/ingest', { chats: msg.chats })
      case 'outbox': return call('/outbox')
      case 'done': return call(`/outbox/${msg.id}`, { ok: msg.ok, error: msg.error })
      case 'health': return call('/health')
      default: throw new Error(`unknown message ${msg.type}`)
    }
  }
  run().then(data => reply({ ok: true, data }), err => reply({ ok: false, error: String(err.message ?? err) }))
  return true
})
