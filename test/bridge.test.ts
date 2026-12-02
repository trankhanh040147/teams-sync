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
    assert.deepEqual(await (await ext('/ingest', chat([m1]))).json(), { changes: 1 })
    // Re-sending the same DOM snapshot is a no-op.
    assert.deepEqual(await (await ext('/ingest', chat([m1]))).json(), { changes: 0 })
    await ext('/ingest', chat([m1, { id: '2', sender: 'Carol Pham', fromMe: false, time: '2026-12-02T11:05:00Z', text: 'anh check giúp em' }]))
    const note = await until(() => notes.find(n => n.method === 'notifications/claude/channel'))
    assert.equal(note.params.content, 'anh check giúp em')
    assert.equal(note.params.meta.chat_id, CHAT)

    const md = readFileSync(join(home, 'data', 'chats', readFileSync(join(home, 'data', 'index.json'), 'utf8').match(/"file": "chats\/([^/]+)/)![1]!, 'messages.md'), 'utf8')
    assert.match(md, /Bản build hôm nay lỗi rồi/)
    assert.match(md, /anh check giúp em/)

    // Claude sends -> extension pulls the outbox item -> reports success -> tool returns.
    const sending = client.callTool({ name: 'teams_send', arguments: { chat_id: CHAT, text: 'Ok để anh xem' } })
    const item = await until(async () => (await (await ext('/outbox')).json()).items[0])
    assert.equal(item.chatId, CHAT)
    assert.equal(item.text, 'Ok để anh xem')
    assert.deepEqual((await (await ext('/outbox')).json()).items, [], 'claimed items are not handed out twice')
    await ext(`/outbox/${item.id}`, { ok: true })
    const res: any = await sending
    assert.match(res.content[0].text, /^sent/)

    // A failure reported by the tab surfaces as a tool error.
    const failing = client.callTool({ name: 'teams_send', arguments: { chat_id: CHAT, text: 'x' } })
    const item2 = await until(async () => (await (await ext('/outbox')).json()).items[0])
    await ext(`/outbox/${item2.id}`, { ok: false, error: 'composer not found' })
    const res2: any = await failing
    assert.equal(res2.isError, true)
    assert.match(res2.content[0].text, /composer not found/)

    const unknown: any = await client.callTool({ name: 'teams_send', arguments: { chat_id: 'nope', text: 'x' } })
    assert.match(unknown.content[0].text, /Unknown chat_id/)
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})
