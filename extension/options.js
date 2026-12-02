const $ = id => document.getElementById(id)
chrome.storage.local.get(['port', 'token']).then(({ port, token }) => {
  if (port) $('port').value = port
  if (token) $('token').value = token
})
$('save').onclick = async () => {
  await chrome.storage.local.set({ port: Number($('port').value) || 8790, token: $('token').value.trim() })
  const r = await chrome.runtime.sendMessage({ type: 'health' })
  $('status').textContent = r.ok ? `Connected. ${r.data.chats} chat(s) mirrored so far.` : `Not connected: ${r.error}`
}
