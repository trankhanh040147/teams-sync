// Runs in the page's own JavaScript world (manifest "world": "MAIN"). Teams opens its file picker
// with input.click(); while the content script has armed the flag, that click is swallowed and the
// <input type=file> is marked so the content script can hand it the files directly. This attaches
// images through Teams' own upload path, which works without window focus (paste does not).
;(() => {
  if (window.__teamsSyncPickHook) return
  window.__teamsSyncPickHook = true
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
})();

// Writes the message straight into Teams' editor model (CKEditor 5): text, line breaks and real
// @mentions (the same elements Teams creates when you pick someone from the @ list, so the
// person gets notified). No typing, paste or window focus involved. The content script asks
// with a 'teams-sync-compose' event and gets the answer as 'teams-sync-compose-done'.
// Data goes through DOM attributes, not CustomEvent.detail: Chrome does not carry detail across the
// content script's isolated world and this page world (it arrives as null).
;(() => {
  if (window.__teamsSyncComposeHook) return
  window.__teamsSyncComposeHook = true
  const root = () => document.documentElement
  // Live check: the content script asks, the hook answers on the spot.
  document.addEventListener('teams-sync-ping', () => root().setAttribute('data-teams-sync-pong', '1'))
  const reply = (id, ok, error) => root().setAttribute('data-teams-sync-compose-result', JSON.stringify({ id, ok, error }))
  document.addEventListener('teams-sync-compose', () => {
    let req
    try { req = JSON.parse(root().getAttribute('data-teams-sync-compose') || '') } catch { return }
    root().removeAttribute('data-teams-sync-compose')
    try {
      const ed = document.querySelector('[data-tid="ckeditor"][contenteditable="true"]')
      const editor = ed && ed.ckeditorInstance
      if (!editor) throw new Error('Teams editor not found')
      if (req.clear) { editor.setData(''); return reply(req.id, true) } // empty the box (text, quote card)
      const schema = editor.model.schema
      if (req.segments.some(s => s.mention) && !(schema.isRegistered('readonly-mention') && schema.isRegistered('mention'))) {
        throw new Error('this Teams version has no mention element in its editor')
      }
      editor.model.change(w => {
        const root = editor.model.document.getRoot()
        // Write after everything already there (e.g. the quote card of a reply).
        let p = null
        for (const child of root.getChildren()) if (child.is('element', 'paragraph')) p = child
        if (!p) { p = w.createElement('paragraph'); w.append(p, root) }
        const attrs = Object.fromEntries(p.getAttributes())
        for (const seg of req.segments) {
          if (seg.mention) {
            const wrap = w.createElement('readonly-mention', { itemscope: '', itemtype: 'http://schema.skype.com/Mention', itemid: '0' })
            const m = w.createElement('mention', { mri: seg.mention.mri, type: 'person', itemscope: '', 'aria-label': seg.mention.name })
            w.insertText(seg.mention.name, m)
            w.append(m, wrap)
            w.insert(wrap, p, 'end')
            continue
          }
          seg.text.split('\n').forEach((line, i) => {
            if (i > 0) { const np = w.createElement('paragraph', attrs); w.insert(np, p, 'after'); p = np }
            if (line) w.insertText(line, p, 'end')
          })
        }
        w.setSelection(p, 'end')
      })
      // Mentions get sequential ids, as Teams numbers them in a message.
      let n = 0
      for (const el of ed.querySelectorAll('[itemtype="http://schema.skype.com/Mention"]')) el.setAttribute('itemid', String(n++))
      reply(req.id, true)
    } catch (err) {
      reply(req.id, false, String(err && err.message || err))
    }
  })
})();
