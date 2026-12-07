// The DOM-free reader for message HTML from Teams' local store (samples copied from teams.live.com).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

const ctx: any = vm.createContext({})
vm.runInContext(readFileSync(join(import.meta.dirname, '..', 'extension', 'html-lite.js'), 'utf8'), ctx)
const { teamsMessage } = ctx.TeamsHtmlLite
const ME = '8:live:.cid.bb94abdb93a793e0'

test('mention with Teams metadata', () => {
  const r = teamsMessage('<p>hi <span itemtype="http://schema.skype.com/Mention" itemscope itemid="0">Khánh Trần</span> test mention</p>', ME,
    [{ '@type': 'http://schema.skype.com/Mention', itemid: 0, mri: ME, mentionType: 'person', displayName: 'Khánh Trần' }])
  assert.equal(r.text, 'hi @Khánh Trần test mention')
  assert.deepEqual(JSON.parse(JSON.stringify(r.mentions)), [{ name: 'Khánh Trần', id: ME, me: true }])
})

test('quoted reply is split out of the text', () => {
  const r = teamsMessage('<blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="1796228667233">\r\n<strong itemprop="mri" itemid="8:live:.cid.bb94abdb93a793e0">Khánh Trần</strong><span itemprop="time" itemid="1796228667233"></span>\r\n<p itemprop="preview">teams-sync test 1 dòng thứ hai &lt;ok&gt;</p>\r\n</blockquote>\r\n<p>quote reply test</p>', ME, [])
  assert.equal(r.text, 'quote reply test')
  assert.equal(r.quote.sender, 'Khánh Trần')
  assert.equal(r.quote.text, 'teams-sync test 1 dòng thứ hai <ok>')
  assert.ok(r.quote.time)
})

test('paragraphs, line breaks, links, emoji, entities, inline images', () => {
  const r = teamsMessage('<p>v0.5 mention: x\r\n</p><p>dòng 2 &lt;ok&gt; &amp; <a href="https://gitlab.example/mr/147">https://gitlab.example/mr/147</a></p><p>see <a href="https://a.b/c">docs</a><br>next <img itemtype="http://schema.skype.com/Emoji" alt="😀" src="x"></p><p><img src="https://eu-api.asm.skype.com/v1/objects/0-x/views/imgo" alt="shot.png"></p>', ME, [])
  assert.equal(r.text, 'v0.5 mention: x\ndòng 2 <ok> & https://gitlab.example/mr/147\nsee docs (https://a.b/c)\nnext 😀')
  assert.deepEqual(JSON.parse(JSON.stringify(r.images)), [{ kind: 'image', name: 'shot.png', url: 'https://eu-api.asm.skype.com/v1/objects/0-x/views/imgo' }])
})

test('plain text and odd markup do not throw', () => {
  assert.equal(teamsMessage('just text', ME, []).text, 'just text')
  assert.equal(teamsMessage('<p>unclosed <b>bold', ME, []).text, 'unclosed bold')
  assert.equal(teamsMessage('a < b > c', ME, []).text, 'a < b > c')
  assert.equal(teamsMessage('', ME, []).text, '')
})
