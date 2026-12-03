import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { installDesktop } from '../src/cli.ts'
import { Store } from '../src/store.ts'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')

test('v0.1 data is migrated without re-reporting old messages as edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-store-'))
  try {
    mkdirSync(join(dir, 'chats', 'old-chat'), { recursive: true })
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ chats: { c1: { name: 'Old', chatType: 'chat', dir: 'chats/old-chat', seen: { '1': 'v0.1-hash' } } } }))
    const old = { id: '1', messageType: 'message', createdDateTime: '2026-12-02T10:00:00Z', lastModifiedDateTime: '2026-12-02T10:00:00Z', deletedDateTime: null, from: { user: { id: 'Bob', displayName: 'Bob' } }, body: { contentType: 'text', content: 'hello' } }
    writeFileSync(join(dir, 'chats', 'old-chat', 'messages.jsonl'), JSON.stringify(old) + '\n' + JSON.stringify({ ...old, id: '2', from: { user: { id: 'me', displayName: 'me' } }, body: { contentType: 'text', content: 'mine' } }) + '\n')
    const store = new Store(dir)
    const msgs = store.messages('c1')
    assert.deepEqual(msgs.map(m => [m.id, m.sender, m.fromMe, m.text]), [['1', 'Bob', false, 'hello'], ['2', 'me', true, 'mine']])
    assert.equal(store.record('c1', msgs[0]!), undefined, 'same content after migration is not a change')
    assert.match(readFileSync(join(dir, 'chats', 'old-chat', 'messages.md'), 'utf8'), /\*\*\d\d:\d\d · Me\*\* <!-- msg:2 -->\nmine/)
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).schema, 2)
    assert.equal(msgs[0]!.legacy, true)
    // A fresh copy from the tab (e.g. now with the quote split out) replaces it without an "edited" mark.
    assert.equal(store.record('c1', { ...msgs[0]!, legacy: undefined, text: 'hello (fresh)' }, { upgrade: true }), 'edited')
    assert.equal(store.messages('c1')[0]!.edited, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('install-desktop merges into an existing Claude Desktop config and keeps a backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-desktop-'))
  try {
    const file = join(dir, 'claude_desktop_config.json')
    writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, theme: 'dark' }))
    const r = installDesktop(file)
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(cfg.mcpServers), ['other', 'teams'])
    assert.equal(cfg.theme, 'dark')
    assert.equal(cfg.mcpServers.teams.command, process.execPath)
    assert.match(cfg.mcpServers.teams.args[0], /src\/cli\.ts$/)
    assert.deepEqual(cfg.mcpServers.teams.args.slice(1), ['mcp'])
    assert.ok(r.backup && existsSync(r.backup))
    // A fresh machine without a config file works too.
    const fresh = join(dir, 'new', 'claude_desktop_config.json')
    installDesktop(fresh)
    assert.ok(JSON.parse(readFileSync(fresh, 'utf8')).mcpServers.teams)
    assert.equal(readdirSync(join(dir, 'new')).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a follower MCP process takes over the bridge when the leader exits', async () => {
  const home = mkdtempSync(join(tmpdir(), 'teams-takeover-'))
  const port = 20000 + Math.floor(Math.random() * 2000)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'browser', bridgePort: port }))
  const env = { ...process.env as Record<string, string>, TEAMS_SYNC_HOME: home }
  const start = async () => {
    const c = new Client({ name: 't', version: '0' })
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env, stderr: 'pipe' }))
    return c
  }
  const status = async (c: Client) => ((await c.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text as string
  const a = await start()
  await sleep(500)
  const b = await start()
  try {
    assert.match(await status(a), /this process: leader/)
    assert.match(await status(b), /this process: follower/)
    assert.match(await status(b), /bridge: listening/)
    await a.close()
    const end = Date.now() + 15000
    let s = ''
    while (Date.now() < end && !/this process: leader/.test(s)) { await sleep(500); s = await status(b) }
    assert.match(s, /this process: leader/)
    assert.match(s, /bridge: listening/)
  } finally {
    await b.close()
    rmSync(home, { recursive: true, force: true })
  }
})
