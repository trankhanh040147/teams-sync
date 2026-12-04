const $ = id => document.getElementById(id)
chrome.storage.local.get(['port', 'token', 'autoOpen']).then(({ port, token, autoOpen }) => {
  if (port) $('port').value = port
  if (token) $('token').value = token
  $('autoOpen').checked = autoOpen !== false
})
$('save').onclick = async () => {
  await chrome.storage.local.set({ port: Number($('port').value) || 8790, token: $('token').value.trim(), autoOpen: $('autoOpen').checked })
  const r = await chrome.runtime.sendMessage({ type: 'health' })
  $('status').textContent = r.ok ? `Connected. ${r.data.chats} chat(s) mirrored so far.` : `Not connected: ${r.error}`
}
