// Paste into DevTools Console on teams.live.com with a chat open. Copies a DOM outline
// (data-tid / id / aria attributes, text redacted) to the clipboard for selector work.
(() => {
  const keep = ['data-tid', 'id', 'role', 'aria-label', 'data-mid', 'data-item-id', 'data-testid', 'datetime', 'contenteditable', 'title']
  const redact = s => s.replace(/[^\s]/g, 'x').slice(0, 40)
  const tids = {}
  document.querySelectorAll('[data-tid]').forEach(el => { const t = el.getAttribute('data-tid'); tids[t] = (tids[t] || 0) + 1 })
  const outline = (el, depth) => {
    if (depth > 14 || !(el instanceof Element)) return ''
    const attrs = keep.filter(a => el.hasAttribute(a)).map(a => `${a}="${a === 'aria-label' || a === 'title' ? redact(el.getAttribute(a)) : el.getAttribute(a).slice(0, 80)}"`)
    const own = [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim()).map(n => redact(n.textContent.trim())).join(' ')
    const kids = [...el.children].map(c => outline(c, depth + 1)).join('')
    if (!attrs.length && !own && !kids) return ''
    return `${'  '.repeat(depth)}<${el.tagName.toLowerCase()} ${attrs.join(' ')}>${own ? ' ' + own : ''}\n${kids}`
  }
  const msgs = document.querySelector('[data-tid="message-pane-list-viewport"], [data-tid="chat-pane-list"], [role="main"]') || document.body
  const items = [...msgs.querySelectorAll('[data-tid="chat-pane-item"], [data-mid], [role="listitem"]')].slice(-3)
  const side = document.querySelector('[data-tid="chat-list"], [role="tree"], nav')
  const report = [
    `url: ${location.href}`,
    `frames: ${window.frames.length}`,
    `data-tid counts: ${JSON.stringify(tids)}`,
    '--- last message items ---', ...items.map(i => outline(i, 0)),
    '--- sidebar (first 2000 chars) ---', side ? outline(side, 0).slice(0, 2000) : 'not found',
    '--- composer ---', [...document.querySelectorAll('[contenteditable="true"]')].map(e => outline(e.parentElement, 0).slice(0, 800)).join('\n'),
  ].join('\n')
  copy(report)
  console.log(`copied ${report.length} chars`)
})()
