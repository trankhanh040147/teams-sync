import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'

const REPO = join(import.meta.dirname, '..')

// Runs a copy of the repo so the test can change "installed" code without touching the real files.
test('mcp reloads itself when its code changes, without the client reconnecting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-hot-'))
  const home = mkdtempSync(join(tmpdir(), 'teams-hot-home-'))
  cpSync(join(REPO, 'src'), join(dir, 'src'), { recursive: true })
  cpSync(join(REPO, 'extension'), join(dir, 'extension'), { recursive: true })
  cpSync(join(REPO, 'package.json'), join(dir, 'package.json'))
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'))
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'browser', bridgePort: 22000 + Math.floor(Math.random() * 2000) }))
  const client = new Client({ name: 't', version: '0' })
  let listChanged = 0
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChanged++ })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(dir, 'src', 'cli.ts'), 'mcp'],
    env: { ...process.env as Record<string, string>, TEAMS_SYNC_HOME: home, TEAMS_SYNC_RELOAD_CHECK_MS: '300' }, stderr: 'pipe',
  }))
  try {
    const desc = async () => (await client.listTools()).tools.find(t => t.name === 'teams_status')!.description ?? ''
    assert.match(await desc(), /^Health of the Teams sync/)

    // "Update" the installed code.
    const mcp = join(dir, 'src', 'mcp.ts')
    writeFileSync(mcp, readFileSync(mcp, 'utf8').replace("'Health of the Teams sync:", "'UPDATED Health of the Teams sync:"))
    const end = Date.now() + 20000
    while (Date.now() < end && !listChanged) await sleep(200)
    assert.equal(listChanged, 1, 'client told that tools changed')
    assert.match(await desc(), /^UPDATED Health/)
    // Same connection keeps working, and the new worker takes over the bridge.
    let status = ''
    for (let i = 0; i < 20 && !/this process: leader/.test(status); i++) {
      status = ((await client.callTool({ name: 'teams_status', arguments: {} })) as any).content[0].text
      await sleep(500)
    }
    assert.match(status, /this process: leader/)
    assert.match(status, /bridge: listening/)

    // A broken update is not picked up: the running version stays.
    writeFileSync(mcp, readFileSync(mcp, 'utf8') + '\nthis is not typescript ((')
    await sleep(4000)
    assert.match(await desc(), /^UPDATED Health/)
    assert.equal(listChanged, 1)
  } finally {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})
