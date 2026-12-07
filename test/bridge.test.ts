import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { setTimeout as sleep } from 'node:timers/promises'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const CHAT = '19:abc@thread.v2'

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out waiting')
    await sleep(100)
  }
}

// Plays the extension's part over HTTP against the real MCP server in browser mode.
test('browser bridge: ingest, push, send round-trip through the outbox', async () => {
  const home = mkdtempSync(join(tmpdir(), 'teams-bridge-test-'))
  const port = 18000 + Math.floor(Math.random() * 2000)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'browser', bridgePort: port }))
  const notes: any[] = []
  const client = new Client({ name: 'e2e', version: '0' })
  client.fallbackNotificationHandler = async n => { notes.push(n) }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...process.env as Record<string, string>, TEAMS_SYNC_HOME: home }, stderr: 'pipe' }))
  const base = `http://127.0.0.1:${port}`
  const token = await until(() => { try { return readFileSync(join(home, 'bridge-token'), 'utf8') } catch { return undefined } })
  const ext = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-teams-sync-token': token, origin: 'chrome-extension://abc', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const chat = (messages: any[]) => ({ chats: [{ chatId: CHAT, chatName: 'Project Alpha', chatType: 'group', messages }] })
  const m1 = { id: '1', sender: 'Bob Le', fromMe: false, time: '2026-12-02T11:03:00Z', text: 'Bản build hôm nay lỗi rồi' }

  try {
    await until(async () => (await ext('/health').catch(() => undefined))?.ok)
    assert.equal((await ext('/health', undefined, { 'x-teams-sync-token': 'nope' })).status, 401)
    assert.equal((await ext('/health', undefined, { origin: 'https://evil.example' })).status, 403)

    // First sight = history: mirrored, not pushed.
    assert.deepEqual(await (await ext('/ingest', chat([m1]))).json(), { changes: 1, need: [] })
    // Re-sending the same DOM snapshot is a no-op.
    assert.deepEqual(await (await ext('/ingest', chat([m1]))).json(), { changes: 0, need: [] })
    const m2 = {
      id: '2', sender: 'Carol Pham', senderId: '8:carol', fromMe: false, time: '2026-12-02T11:05:00Z', text: '@Test User anh check giúp em',
      quote: { sender: 'Bob Le', time: '12/2/2026 6:03 PM', text: 'Bản build hôm nay lỗi rồi' },
      mentions: [{ name: 'Test User', id: '8:me', me: true }],
      attachments: [{ kind: 'image', name: 'log.png', url: 'https://eu-api.asm.skype.com/v1/objects/img1/views/imgo' }],
    }
    const r2 = await (await ext('/ingest', chat([m1, m2]))).json()
    assert.equal(r2.changes, 1)
    assert.deepEqual(r2.need, [{ chatId: CHAT, id: '2', index: 0, url: 'https://eu-api.asm.skype.com/v1/objects/img1/views/imgo' }])
    const note = await until(() => notes.find(n => n.method === 'notifications/claude/channel'))
    assert.match(note.params.content, /Carol Pham \[@you\]:\n  ↪ Bob Le: Bản build hôm nay lỗi rồi\n  @Test User anh check giúp em\n  📎 image: log.png/)
    assert.equal(note.params.meta.chat_id, CHAT)
    assert.equal(note.params.meta.mentions_me, 'true')

    // The tab uploads the image bytes; the stored message keeps the file and the next snapshot does not re-trigger.
    await ext('/file', { chatId: CHAT, id: '2', index: 0, mime: 'image/png', dataBase64: Buffer.from('png-bytes').toString('base64') })
    assert.deepEqual(await (await ext('/ingest', chat([m1, m2]))).json(), { changes: 0, need: [] })
    const dir = join(home, 'data', JSON.parse(readFileSync(join(home, 'data', 'index.json'), 'utf8')).chats[0].file, '..')
    assert.equal(readFileSync(join(dir, 'files', '2-0.png'), 'utf8'), 'png-bytes')
    const md = readFileSync(join(dir, 'messages.md'), 'utf8')
    assert.match(md, /^# Project Alpha\n/)
    assert.match(md, /> \*\*Bob Le\*\* \(12\/2\/2026 6:03 PM\): Bản build hôm nay lỗi rồi/)
    assert.match(md, /!\[log\.png\]\(files\/2-0\.png\)/)
    assert.equal(notes.length, 1, 'adding the file is not a new message')

    // Edits are pushed as changes only once; renames rewrite the header but keep the folder.
    await ext('/ingest', { chats: [{ chatId: CHAT, chatName: 'Project Alpha v2', messages: [m1, { ...m2, text: 'đã sửa' }] }] })
    assert.match(readFileSync(join(dir, 'messages.md'), 'utf8'), /^# Project Alpha v2\n[\s\S]*đã sửa _\(edited\)_|^# Project Alpha v2\n[\s\S]*_\(edited\)_[\s\S]*đã sửa/)

    // History that shows up late (older than what is mirrored) is stored, not reported as news.
    const pushedBefore = notes.length
    await ext('/ingest', { chats: [{ chatId: CHAT, chatName: 'Project Alpha v2', messages: [{ id: '0', sender: 'Bob Le', fromMe: false, time: '2026-12-01T08:00:00Z', text: 'tin cũ', src: 'store' }] }] })
    await sleep(300)
    assert.equal(notes.length, pushedBefore)
    assert.match(readFileSync(join(dir, 'messages.md'), 'utf8'), /tin cũ/)

    // Sidebar activity in another chat becomes a preview event (first sight is silent).
    const other = (text: string) => ({ chats: [{ chatId: '19:other@thread.v2', chatName: 'Other', messages: [], preview: { text, time: '10:00' } }] })
    await ext('/ingest', other('old line'))
    await ext('/ingest', other('new line here'))
    const pv = await until(() => notes.find(n => n.params?.meta?.kind === 'preview'))
    assert.match(pv.params.content, /Sidebar preview: new line here/)
    await ext('/ingest', other('You: my own reply'))
    await sleep(300)
    assert.equal(notes.filter(n => n.params?.meta?.kind === 'preview').length, 1)

    // Claude sends -> extension pulls the outbox item -> reports success -> tool returns.
    const sending = client.callTool({ name: 'teams_send', arguments: { chat: 'alpha', text: 'Ok để anh xem', reply_to: '2' } })
    const item = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.equal(item.kind, 'send')
    assert.equal(item.chatId, CHAT)
    const { startedAt, attempt, ...rest } = item.payload
    assert.deepEqual(rest, { text: 'Ok để anh xem', segments: [{ text: 'Ok để anh xem' }], replyTo: '2', images: [], recent: [{ text: 'Ok để anh xem', images: 0, quote: true }] })
    assert.equal(attempt, 1)
    assert.ok(startedAt > 0)
    assert.deepEqual((await (await ext('/outbox')).json()).items, [], 'claimed items are not handed out twice')
    await ext(`/outbox/${item.id}`, { ok: true, data: { messageId: '3' } })
    const res: any = await sending
    assert.match(res.content[0].text, /^sent .* → Project Alpha v2$/)

    // Images are read locally and shipped to the tab; non-images are refused before anything is queued.
    const png = join(home, 'shot.png')
    writeFileSync(png, 'fake-png')
    const sendingImg = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, image_paths: [png] } })
    const imgItem = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.deepEqual(imgItem.payload.images, [{ name: 'shot.png', mime: 'image/png', dataBase64: Buffer.from('fake-png').toString('base64') }])
    await ext(`/outbox/${imgItem.id}`, { ok: true })
    await sendingImg
    const bad: any = await client.callTool({ name: 'teams_send', arguments: { chat: CHAT, image_paths: [join(home, 'config.json')] } })
    assert.match(bad.content[0].text, /Only images can be sent/)

    // A failure reported by the tab surfaces as a tool error.
    const failing = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'x' } })
    const item2 = await until(async () => (await (await ext('/outbox')).json()).items[0])
    await ext(`/outbox/${item2.id}`, { ok: false, error: 'composer not found' })
    const res2: any = await failing
    assert.equal(res2.isError, true)
    assert.match(res2.content[0].text, /composer not found/)

    // open / history commands go through the same outbox.
    const opening = client.callTool({ name: 'teams_open_chat', arguments: { chat: 'Other' } })
    const openItem = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.equal(openItem.kind, 'open')
    await ext(`/outbox/${openItem.id}`, { ok: true })
    assert.match(((await opening) as any).content[0].text, /Opened "Other"/)
    const loading = client.callTool({ name: 'teams_load_history', arguments: { chat: CHAT, until: '2026-11-01' } })
    const histItem = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.equal(histItem.kind, 'history')
    assert.equal(histItem.payload.until, new Date('2026-11-01T00:00:00').toISOString())
    await ext(`/outbox/${histItem.id}`, { ok: true, data: { reachedStart: true } })
    assert.match(((await loading) as any).content[0].text, /Reached the start of the chat/)

    // Status reports the tab and warns about page problems.
    await ext('/ingest', { chats: [], diag: { openChatId: CHAT, messagesOnScreen: 2, problems: ['message box not found'], version: '0.2.0' } })
    const status = ((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text
    assert.match(status, /this process: leader/)
    assert.match(status, /Teams tab: open chat "Project Alpha v2" · 2 messages on screen · extension 0\.2\.0/)
    assert.match(status, /Teams page: message box not found/)

    // Long-poll: a waiting tab gets the command as soon as it is queued, not on its next timer tick.
    const t0 = Date.now()
    const waitingPoll = ext('/outbox?wait=20').then(r => r.json())
    await sleep(300)
    assert.match(((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text, /extension: connected \(1 tab waiting for commands\)/)
    const quick = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'nhanh' } })
    const polled = await waitingPoll
    assert.ok(Date.now() - t0 < 5000, 'long-poll answered promptly')
    assert.equal(polled.items[0].payload.text, 'nhanh')
    await ext(`/outbox/${polled.items[0].id}`, { ok: true })
    await quick

    // Two tabs: the one in front takes the command; the background one keeps waiting.
    const hiddenPoll = ext('/outbox?wait=3&tab=bg&visible=0').then(r => r.json())
    const frontPoll = ext('/outbox?wait=20&tab=front&visible=1').then(r => r.json())
    await sleep(300)
    const toFront = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'front' } })
    const fromFront = await frontPoll
    assert.equal(fromFront.items[0].payload.text, 'front')
    assert.deepEqual((await hiddenPoll).items, [], 'background tab leaves the command to the visible one')
    await ext(`/outbox/${fromFront.items[0].id}`, { ok: true })
    await toFront
    const twoTabs = ((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text
    assert.match(twoTabs, /Teams tabs: 2 \(1 in front\)/)
    assert.match(twoTabs, /2 Teams tabs are open/)

    // Only a background tab left (the visible one stopped polling): it takes the command.
    await sleep(5200)
    const loneHidden = ext('/outbox?wait=20&tab=bg&visible=0').then(r => r.json())
    await sleep(300)
    const toHidden = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'bg' } })
    const fromHidden = await loneHidden
    assert.equal(fromHidden.items[0].payload.text, 'bg')
    await ext(`/outbox/${fromHidden.items[0].id}`, { ok: true })
    await toHidden

    // Watchdog: reports in, learns whether recovery is urgent; reads say when the mirror may be stale.
    const view0 = await (await ext('/watchdog', { version: '0.3.0', tabs: 1, lastAction: 'reloaded Teams tab (test)', lastActionAt: Date.now() })).json()
    assert.equal(typeof view0.tabAlive, 'boolean')
    const st = ((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text
    assert.match(st, /watchdog: checked \d+s ago · 1 Teams tab\(s\) · last action: reloaded Teams tab \(test\)/)

    // Send history is kept on disk and shipped with each send (the tab uses it to spot its own leftovers).
    const state = JSON.parse(readFileSync(join(home, 'data', 'state.json'), 'utf8'))
    assert.ok(state.sendAttempts[CHAT].length >= 4)
    // A working tab keeps a long command alive by reporting progress.
    const slow = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'chậm' } })
    const slowItem = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.ok(slowItem.payload.recent.some((a: any) => a.text === 'nhanh'))
    assert.equal((await ext(`/outbox/${slowItem.id}/progress`, {})).status, 200)
    await ext(`/outbox/${slowItem.id}`, { ok: true })
    await slow
    const st2 = ((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text
    assert.match(st2, /code \d+\.\d+\.\d+/)
    assert.doesNotMatch(st2, /runs old code/)

    // @[Name] mentions resolve to Teams ids from people seen in the mirror.
    const people = ((await client.callTool({ name: 'teams_people', arguments: { chat: CHAT } })) as any).content[0].text
    assert.match(people, /- Carol Pham · seen in Project Alpha v2/)
    assert.match(people, /- Test User/)
    const tagging = client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'ê @[carol] với @[Test User] xem giúp' } })
    const tagItem = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.equal(tagItem.payload.text, 'ê @Carol Pham với @Test User xem giúp')
    assert.deepEqual(tagItem.payload.segments, [
      { text: 'ê ' }, { mention: { name: 'Carol Pham', mri: '8:carol' } }, { text: ' với ' }, { mention: { name: 'Test User', mri: '8:me' } }, { text: ' xem giúp' },
    ])
    await ext(`/outbox/${tagItem.id}`, { ok: true })
    assert.match(((await tagging) as any).content[0].text, /tagged: Carol Pham, Test User/)
    const nobody: any = await client.callTool({ name: 'teams_send', arguments: { chat: CHAT, text: 'hi @[Zed]' } })
    assert.equal(nobody.isError, true)
    assert.match(nobody.content[0].text, /@\[Zed\] is not someone teams-sync has seen/)

    const unknown: any = await client.callTool({ name: 'teams_send', arguments: { chat: 'nope', text: 'x' } })
    assert.match(unknown.content[0].text, /No synced chat matches "nope"/)
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})
