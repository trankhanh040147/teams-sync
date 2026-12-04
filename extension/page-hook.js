// Runs in the page's own JavaScript world (manifest "world": "MAIN"). Teams opens its file picker
// with input.click(); while the content script has armed the flag, that click is swallowed and the
// <input type=file> is marked so the content script can hand it the files directly. This attaches
// images through Teams' own upload path, which works without window focus (paste does not).
(() => {
  const ARM = 'data-teams-sync-pick'
  const MARK = 'data-teams-sync-picked'
  const take = input => {
    if (!(input instanceof HTMLInputElement) || input.type !== 'file') return false
    const root = document.documentElement
    if (root.getAttribute(ARM) !== '1') return false
    root.removeAttribute(ARM)
    if (!input.isConnected) { input.style.display = 'none'; document.body.appendChild(input) }
    input.setAttribute(MARK, '1')
    return true
  }
  const click = HTMLInputElement.prototype.click
  HTMLInputElement.prototype.click = function () { if (take(this)) return; return click.call(this) }
  const showPicker = HTMLInputElement.prototype.showPicker
  if (showPicker) HTMLInputElement.prototype.showPicker = function () { if (take(this)) return; return showPicker.call(this) }
})()
