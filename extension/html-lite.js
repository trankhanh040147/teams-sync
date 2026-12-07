// Small HTML reader for the message HTML Teams keeps in its local store. teams.live.com enforces
// Trusted Types, which blocks DOMParser/innerHTML on strings, so this parses without the DOM.
// It only has to understand what Teams messages contain: paragraphs, line breaks, links,
// mentions, quoted replies, emoji and inline images. Also loaded by the Node tests.
;(function (root) {
  const VOID = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'wbr', 'source', 'col', 'area'])
  const BLOCK = new Set(['p', 'div', 'li', 'ul', 'ol', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'table', 'tr', 'pre'])
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  const decode = s => s.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    return ENT[e.toLowerCase()] ?? m
  })

  function parse(html) {
    const top = { tag: '#root', attrs: {}, children: [] }
    const stack = [top]
    const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>|[^<]+|</g
    let m
    while ((m = re.exec(html))) {
      if (m[0].startsWith('<!--')) continue
      if (!m[2]) { stack[stack.length - 1].children.push({ text: decode(m[0]) }); continue }
      const tag = m[2].toLowerCase()
      if (m[1]) {
        for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === tag) { stack.length = i; break }
        continue
      }
      const attrs = {}
      const ar = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
      let a
      while ((a = ar.exec(m[3] || ''))) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '')
      const node = { tag, attrs, children: [] }
      stack[stack.length - 1].children.push(node)
      if (!VOID.has(tag) && !m[4]) stack.push(node)
    }
    return top
  }

  const textOf = n => (n.text !== undefined ? n.text : n.children.map(textOf).join(''))
  function find(n, pred) {
    if (n.text === undefined && pred(n)) return n
    for (const c of n.children || []) { const r = find(c, pred); if (r) return r }
    return null
  }
  const clean = s => (s || '').replace(/[⁠​]/g, '')
  const norm = s => clean(s).replace(/\s+/g, ' ').trim()
  const is = (n, type) => (n.attrs.itemtype || '').includes(type)

  // Teams message HTML -> { text, mentions, images, quote }.
  // mentionMeta: Teams' properties.mentions ([{ itemid, mri, displayName }]); me: your MRI.
  function teamsMessage(html, me, mentionMeta) {
    const tree = parse(html || '')
    let quote
    const bq = find(tree, n => n.tag === 'blockquote' && is(n, '/Reply'))
    if (bq) {
      const mri = find(bq, n => n.attrs.itemprop === 'mri')
      const preview = find(bq, n => n.attrs.itemprop === 'preview')
      const time = find(bq, n => n.attrs.itemprop === 'time')
      quote = { sender: norm(mri ? textOf(mri) : '') || 'unknown', text: clean(preview ? textOf(preview) : '').trim() }
      if (time && /^\d+$/.test(time.attrs.itemid || '')) quote.time = new Date(Number(time.attrs.itemid)).toLocaleString()
      bq.skip = true
    }
    const mentions = []
    const images = []
    let out = ''
    const walk = n => {
      if (n.text !== undefined) {
        if (/[\r\n]/.test(n.text) && !n.text.trim()) return // formatting whitespace between blocks
        out += n.text.replace(/\r/g, '')
        return
      }
      if (n.skip) return
      if (is(n, '/Mention')) {
        const name = norm(textOf(n))
        const meta = (mentionMeta || []).find(x => String(x.itemid) === n.attrs.itemid)
        const id = meta && meta.mri
        mentions.push({ name, id, me: !!id && id === me })
        out += `@${name}`
        return
      }
      if (n.tag === 'br') { out += '\n'; return }
      if (n.tag === 'img') {
        if (is(n, '/Emoji')) out += n.attrs.alt || ''
        else images.push({ kind: 'image', name: n.attrs.alt || n.attrs.title || 'image', url: n.attrs.src })
        return
      }
      if (n.tag === 'a') {
        const label = norm(textOf(n))
        const href = n.attrs.href || ''
        out += !href || label === href ? label || href : `${label} (${href})`
        return
      }
      if (n.tag === 'li') out += '- '
      const block = BLOCK.has(n.tag)
      if (block && out && !out.endsWith('\n')) out += '\n'
      for (const c of n.children) walk(c)
      if (block && !out.endsWith('\n')) out += '\n'
    }
    walk(tree)
    const text = clean(out).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    return { text, mentions, images, quote }
  }

  root.TeamsHtmlLite = { parse, textOf, find, teamsMessage }
})(globalThis)
