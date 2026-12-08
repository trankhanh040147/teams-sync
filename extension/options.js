const $ = id => document.getElementById(id)
chrome.storage.local.get(['port', 'token', 'autoOpen', 'allowFront', 'dedicatedWindow', 'groupTitle']).then(({ port, token, autoOpen, allowFront, dedicatedWindow, groupTitle }) => {
  $('dedicatedWindow').checked = dedicatedWindow !== false
  $('groupTitle').value = groupTitle || ''
  $('allowFront').checked = allowFront === true
  if (port) $('port').value = port
  if (token) $('token').value = token
  $('autoOpen').checked = autoOpen !== false
})
$('save').onclick = async () => {
  await chrome.storage.local.set({ port: Number($('port').value) || 8790, token: $('token').value.trim(), autoOpen: $('autoOpen').checked, allowFront: $('allowFront').checked, dedicatedWindow: $('dedicatedWindow').checked, groupTitle: $('groupTitle').value.trim() })
  const r = await chrome.runtime.sendMessage({ type: 'health' })
  $('status').textContent = r.ok ? `Connected. ${r.data.chats} chat(s) mirrored so far.` : `Not connected: ${r.error}`
}
