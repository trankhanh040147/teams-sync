// Local HTTP bridge for the browser extension (Teams personal / teams.live.com, where Graph is not available).
// The extension POSTs what it sees in the Teams tab to /ingest and pulls send commands from /outbox.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { matches, type Config } from './config.ts'
import type { ChatMessage } from './graph.ts'
import type { Store, TeamsEvent } from './store.ts'

export type IngestMessage = { id: string; sender: string; fromMe: boolean; time: string; text: string; deleted?: boolean }
// `preview` = sidebar line for a chat that is not open (Teams shows only the open chat's messages).
export type IngestChat = {
  chatId: string; chatName: string; chatType?: string; url?: string
  messages: IngestMessage[]
  preview?: { text: string; time: string }
}

type OutboxItem = {
  id: string
  chatId: string
  chatName: string
  text: string
  createdAt: number
  claimedAt?: number
  result?: { ok: boolean; error?: string }
  wait: ((r: { ok: boolean; error?: string }) => void)[]
}

const SEND_TIMEOUT_MS = 45_000
const CLAIM_TIMEOUT_MS = 20_000

export function bridgeToken(cfg: Config): string {
  const file = join(cfg.home, 'bridge-token')
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString('base64url'), { mode: 0o600 })
  return readFileSync(file, 'utf8').trim()
}

export class Bridge {
  #cfg: Config
  #store: Store
  #token: string
  #outbox = new Map<string, OutboxItem>()
  #listeners = new Set<(ev: TeamsEvent) => void>()
  lastSeen = 0 // last time the extension talked to us
  #server: ReturnType<typeof createServer> | undefined

  constructor(cfg: Config, store: Store) {
    this.#cfg = cfg
    this.#store = store
    this.#token = bridgeToken(cfg)
  }

  onEvent(fn: (ev: TeamsEvent) => void): void {
    this.#listeners.add(fn)
  }

  ingest(chats: IngestChat[]): number {
    let changes = 0
    for (const chat of chats) {
      if (!chat.chatId || !matches(this.#cfg.watchChats, chat.chatId)) continue
      const isNew = !this.#store.chat(chat.chatId)
      const state = this.#store.ensureChat(chat.chatId, chat.chatName || chat.chatId, chat.chatType ?? 'chat', chat.url)
      if (chat.preview) {
        const key = `${chat.preview.time}|${chat.preview.text}`
        const changed = state.previewId !== undefined && state.previewId !== key
        if (state.previewId !== key) { state.previewId = key; changes++ }
        // The open chat's preview is tracked silently (its messages are mirrored in full).
        // Teams prefixes your own last message with "You:".
        if (changed && !chat.messages.length && !/^you:/i.test(chat.preview.text)) {
          this.#emit({
            type: 'message', change: 'preview', chatId: chat.chatId, chatName: chat.chatName, chatType: chat.chatType ?? 'chat',
            messageId: '', senderId: '', sender: '', fromMe: false, text: chat.preview.text, createdAt: new Date().toISOString(),
            file: this.#store.mdPath(chat.chatId),
          })
        }
      }
      if (!chat.messages.length) continue
      for (const m of chat.messages) {
        if (!m.id) continue
        const msg: ChatMessage = {
          id: m.id, messageType: 'message', createdDateTime: m.time, lastModifiedDateTime: m.time,
          deletedDateTime: m.deleted ? m.time : null, from: { user: { id: m.fromMe ? 'me' : m.sender, displayName: m.sender } },
          body: { contentType: 'text', content: m.text },
        }
        const version = createHash('sha1').update(`${m.deleted ? 'D' : ''}${m.text}`).digest('hex').slice(0, 12)
        const change = this.#store.record(chat.chatId, msg, m.text, version)
        if (!change) continue
        changes++
        // First sight of a chat = history already on screen; mirror it but don't push it.
        if (isNew) continue
        const ev: TeamsEvent = {
          type: 'message', change, chatId: chat.chatId, chatName: chat.chatName, chatType: chat.chatType ?? 'chat',
          messageId: m.id, senderId: m.sender, sender: m.sender, fromMe: m.fromMe, text: m.text, createdAt: m.time,
          file: this.#store.mdPath(chat.chatId),
        }
        this.#emit(ev)
      }
    }
    if (changes) this.#store.save()
    return changes
  }

  #emit(ev: TeamsEvent): void {
    this.#store.appendEvent(ev)
    for (const fn of this.#listeners) fn(ev)
  }

  send(chatId: string, text: string): Promise<{ ok: boolean; error?: string }> {
    const chat = this.#store.chat(chatId)
    if (!chat) return Promise.resolve({ ok: false, error: `Unknown chat_id ${chatId}. Open the chat in the Teams tab once so it gets synced.` })
    const item: OutboxItem = { id: randomUUID(), chatId, chatName: chat.name, text, createdAt: Date.now(), wait: [] }
    this.#outbox.set(item.id, item)
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.#outbox.delete(item.id)
        resolve({ ok: false, error: item.claimedAt
          ? 'The extension picked the message up but did not confirm it within 45s. Check the Teams tab before retrying.'
          : 'No Teams tab picked the message up. Is teams.live.com open with the teams-sync extension enabled?' })
      }, SEND_TIMEOUT_MS)
      item.wait.push(r => { clearTimeout(timer); resolve(r) })
    })
  }

  #pending(): Omit<OutboxItem, 'wait'>[] {
    const now = Date.now()
    const out = []
    for (const item of this.#outbox.values()) {
      if (item.result) continue
      // Re-offer an item if the tab that claimed it went silent.
      if (item.claimedAt && now - item.claimedAt < CLAIM_TIMEOUT_MS) continue
      item.claimedAt = now
      out.push({ id: item.id, chatId: item.chatId, chatName: item.chatName, text: item.text, createdAt: item.createdAt })
    }
    return out
  }

  #complete(id: string, result: { ok: boolean; error?: string }): boolean {
    const item = this.#outbox.get(id)
    if (!item) return false
    item.result = result
    this.#outbox.delete(id)
    for (const fn of item.wait) fn(result)
    return true
  }

  listen(port = this.#cfg.bridgePort): Promise<number> {
    const server = createServer((req, res) => this.#handle(req, res).catch(err => json(res, 500, { error: String(err?.message ?? err) })))
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address()
        resolve(typeof addr === 'object' && addr ? addr.port : port)
      })
      this.#server = server
    })
  }

  close(): void {
    this.#server?.closeAllConnections()
    this.#server?.close()
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') return json(res, 204, null)
    // Pages on other origins must not drive the bridge; only the extension (or local CLI) holds the token.
    const origin = req.headers.origin
    if (origin && !origin.startsWith('chrome-extension://')) return json(res, 403, { error: 'origin not allowed' })
    if (req.headers['x-teams-sync-token'] !== this.#token) return json(res, 401, { error: 'bad token' })
    this.lastSeen = Date.now()

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, chats: Object.keys(this.#store.state.chats).length })
    if (req.method === 'POST' && url.pathname === '/ingest') {
      const body = await readJson(req) as { chats: IngestChat[] }
      return json(res, 200, { changes: this.ingest(body.chats ?? []) })
    }
    if (req.method === 'GET' && url.pathname === '/outbox') return json(res, 200, { items: this.#pending() })
    const done = /^\/outbox\/([\w-]+)$/.exec(url.pathname)
    if (req.method === 'POST' && done) {
      const body = await readJson(req) as { ok: boolean; error?: string }
      return json(res, this.#complete(done[1]!, { ok: !!body.ok, error: body.error }) ? 200 : 404, {})
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJson(req) as { chatId: string; text: string }
      return json(res, 200, await this.send(body.chatId, body.text))
    }
    return json(res, 404, { error: 'not found' })
  }
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-teams-sync-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(body === null ? undefined : JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 5_000_000) throw new Error('body too large')
  }
  return raw ? JSON.parse(raw) : {}
}

// Used by the CLI and by follower MCP processes to send through the process that owns the bridge.
export async function sendViaBridge(cfg: Config, chatId: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`http://127.0.0.1:${cfg.bridgePort}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teams-sync-token': bridgeToken(cfg) },
    body: JSON.stringify({ chatId, text }),
  }).catch(() => { throw new Error(`teams-sync bridge is not running on 127.0.0.1:${cfg.bridgePort}`) })
  return await res.json() as { ok: boolean; error?: string }
}
