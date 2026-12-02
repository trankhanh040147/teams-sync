import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ALICE, FakeGraph, ME } from './fake-graph.ts'
import { htmlToText } from '../src/html.ts'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const DM = '19:dm-alice@unq.gbl.spaces'
const GROUP = '19:group1@thread.v2'

async function until<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out waiting')
    await sleep(100)
  }
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'teams-sync-test-'))
  writeFileSync(join(home, 'config.json'), JSON.stringify({ pollSeconds: 1, backfill: 10 }))
  return home
}

function env(home: string, graph: FakeGraph): Record<string, string> {
  return { ...process.env as Record<string, string>, TEAMS_SYNC_HOME: home, TEAMS_SYNC_MODE: 'graph', TEAMS_SYNC_ACCESS_TOKEN: 'test-token', TEAMS_SYNC_GRAPH_BASE: graph.base }
}

async function connect(home: string, graph: FakeGraph) {
  const notes: { method: string; params: any }[] = []
  const client = new Client({ name: 'e2e', version: '0' })
  client.fallbackNotificationHandler = async n => { notes.push(n as any) }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: env(home, graph), stderr: 'pipe' }))
  return { client, notes }
}

const toolText = (r: any) => r.content[0].text as string

let graph: FakeGraph
before(async () => {
  graph = new FakeGraph()
  await graph.start()
  graph.addChat(DM, null, 'oneOnOne', [ALICE])
  graph.addChat(GROUP, 'Backend Squad', 'group', [ALICE])
  graph.inject(DM, ALICE, '<p>Chào anh, deploy <b>staging</b> xong chưa?</p>')
  graph.inject(GROUP, ALICE, 'old group message')
})
after(() => graph.stop())

test('html conversion', () => {
  assert.equal(htmlToText('<p>Hi <at id="0">Alice</at></p><p>a &amp; b<br>c</p>'), 'Hi @Alice\na & b\nc')
})

test('MCP leader: backfill, live push, send to the same chat', async () => {
  const home = setup()
  const { client, notes } = await connect(home, graph)
  try {
    const dataDir = join(home, 'data')
    const index = await until(() => existsSync(join(dataDir, 'index.json')) && JSON.parse(readFileSync(join(dataDir, 'index.json'), 'utf8')))
    const dm = index.chats.find((c: any) => c.chatId === DM)
    assert.equal(dm.name, 'Alice Nguyen')
    const dmFile = join(dataDir, dm.file)
    assert.match(readFileSync(dmFile, 'utf8'), /deploy staging xong chưa\?/)
    assert.equal(notes.length, 0, 'backfill must not be pushed')

    graph.inject(DM, ALICE, 'Anh check giúp em PR <a href="https://example.test/pr/1">https://example.test/pr/1</a>')
    graph.inject(DM, ME, 'sent from my phone')
    const note = await until(() => notes.find(n => n.method === 'notifications/claude/channel'))
    assert.equal(note.params.meta.chat_id, DM)
    assert.equal(note.params.meta.sender, 'Alice Nguyen')
    assert.equal(note.params.content, 'Anh check giúp em PR https://example.test/pr/1')
    await until(() => readFileSync(dmFile, 'utf8').includes('sent from my phone'))
    await sleep(1500)
    assert.equal(notes.length, 1, 'own messages are mirrored but not pushed')

    const sent = toolText(await client.callTool({ name: 'teams_send', arguments: { chat_id: DM, text: 'Ok em, anh xem <ngay>\nchiều nay' } }))
    assert.match(sent, /^sent message_id=/)
    assert.deepEqual(graph.posted.at(-1), { chatId: DM, content: 'Ok em, anh xem &lt;ngay&gt;<br>chiều nay' })
    assert.match(readFileSync(dmFile, 'utf8'), /Ok em, anh xem <ngay>\nchiều nay/)

    const read = toolText(await client.callTool({ name: 'teams_read_chat', arguments: { chat_id: DM, limit: 2 } }))
    assert.match(read, /sent from my phone/)
    assert.doesNotMatch(read, /deploy staging/)

    const chats = JSON.parse(toolText(await client.callTool({ name: 'teams_list_chats', arguments: { query: 'backend' } })))
    assert.deepEqual(chats.map((c: any) => c.chat_id), [GROUP])
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('MCP follower: a separate sync daemon owns the data dir', async () => {
  const home = setup()
  const daemon: ChildProcess = spawn(process.execPath, [CLI, 'sync'], { env: env(home, graph), stdio: 'pipe' })
  try {
    await until(() => existsSync(join(home, 'data', 'index.json')))
    const { client, notes } = await connect(home, graph)
    try {
      await sleep(500)
      graph.inject(GROUP, ALICE, 'standup dời sang 10h nhé')
      const note = await until(() => notes.find(n => n.method === 'notifications/claude/channel'))
      assert.equal(note.params.meta.chat_name, 'Backend Squad')
      assert.match(toolText(await client.callTool({ name: 'teams_sync_now', arguments: {} })), /daemon owns syncing/)
    } finally {
      await client.close()
    }
  } finally {
    daemon.kill('SIGTERM')
    rmSync(home, { recursive: true, force: true })
  }
})
