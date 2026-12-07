// A tab that dies mid-command (Chrome froze or reloaded it) must not lose the command: the bridge
// hands it to the next tab that polls, marked as a retry.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('a stalled command is re-offered to the next tab as attempt 2, then fails after 3 tries', async () => {
  const home = mkdtempSync(join(tmpdir(), 'teams-stall-'))
  const port = 24000 + Math.floor(Math.random() * 2000)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'browser', bridgePort: port }))
  const client = new Client({ name: 't', version: '0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, '..', 'src', 'cli.ts'), 'mcp'],
    env: { ...process.env as Record<string, string>, TEAMS_SYNC_HOME: home, TEAMS_SYNC_COMMAND_TIMEOUT_MS: '1500', TEAMS_SYNC_NO_SUPERVISOR: '1' }, stderr: 'pipe',
  }))
  try {
    let token = ''
    for (let i = 0; i < 50 && !token; i++) { try { token = readFileSync(join(home, 'bridge-token'), 'utf8') } catch { await sleep(100) } }
    const ext = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-teams-sync-token': token, origin: 'chrome-extension://x' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(r => r.json())
    for (let i = 0; i < 50; i++) { try { await ext('/health'); break } catch { await sleep(100) } }
    await ext('/ingest', { chats: [{ chatId: 'c1', chatName: 'Ninja', messages: [] }] })

    const sending = client.callTool({ name: 'teams_send', arguments: { chat: 'Ninja', text: 'hello' } })
    const take = async () => { for (let i = 0; i < 60; i++) { const r = await ext('/outbox'); if (r.items[0]) return r.items[0]; await sleep(100) } }
    const first = await take()
    assert.equal(first.payload.attempt, 1)
    // tab dies: no progress, no answer -> after the grace period the same command comes back
    const second = await take()
    assert.equal(second.id, first.id)
    assert.equal(second.payload.attempt, 2)
    assert.equal(second.payload.startedAt, first.payload.startedAt)
    await ext(`/outbox/${second.id}`, { ok: true, data: { messageId: '9', alreadySent: true } })
    assert.match(((await sending) as any).content[0].text, /^sent/)

    // a tab reloading into the target chat hands the command straight back (no waiting for a stall)
    const moving = client.callTool({ name: 'teams_send', arguments: { chat: 'Ninja', text: 'via reload' } })
    const m1 = await take()
    await ext(`/outbox/${m1.id}/requeue`, {})
    const m2 = await take()
    assert.equal(m2.id, m1.id)
    assert.equal(m2.payload.attempt, 2)
    await ext(`/outbox/${m2.id}`, { ok: true })
    assert.match(((await moving) as any).content[0].text, /^sent/)

    // never answered: gives up after 3 claims with a clear error
    const lost = client.callTool({ name: 'teams_send', arguments: { chat: 'Ninja', text: 'again' } })
    for (let i = 0; i < 3; i++) assert.equal((await take()).payload.attempt, i + 1)
    const res: any = await lost
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /stopped reporting progress/)
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})
