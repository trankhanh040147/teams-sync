// Local HTTP bridge for the browser extension (Teams personal / teams.live.com, where Graph is not available).
// The extension POSTs what it sees in the Teams tab to /ingest and pulls commands (send, open, history) from /outbox.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { basename, extname, join } from 'node:path'
import { matches, type Config } from './config.ts'
import type { StoredMessage, Store, TeamsEvent } from './store.ts'

export type IngestMessage = StoredMessage
export type IngestChat = {
  chatId: string
  chatName: string
  chatType?: string
  url?: string
  messages: IngestMessage[]
  // Sidebar line for a chat (Teams renders only the open chat's messages).
  preview?: { text: string; time: string }
}
export type TabDiag = {
  url?: string
  openChatId?: string | null
  messagesOnScreen?: number
  problems?: string[]
  version?: string
}

export type CommandKind = 'send' | 'open' | 'history'
export type CommandResult = { ok: boolean; error?: string; data?: any }

type OutboxItem = {
  id: string
  kind: CommandKind
  chatId: string
  chatName: string
  payload: any
  createdAt: number
  claimedAt?: number
  done: (r: CommandResult) => void
}

const CLAIM_TIMEOUT_MS = 30_000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const IMAGE_EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }
const SENDABLE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export function bridgeToken(cfg: Config): string {
  const file = join(cfg.home, 'bridge-token')
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString('base64url'), { mode: 0o600 })
  return readFileSync(file, 'utf8').trim()
}

export const COMMAND_TIMEOUT: Record<CommandKind, number> = { send: 60_000, open: 30_000, history: 300_000 }

export class Bridge {
  #cfg: Config
  #store: Store
  #token: string
  #outbox = new Map<string, OutboxItem>()
  #listeners = new Set<(ev: TeamsEvent) => void>()
  #server: Server | undefined
  status = { startedAt: Date.now(), lastPoll: 0, lastIngest: 0, waiting: 0, diag: undefined as TabDiag | undefined }
  // Long-poll waiters from Teams tabs; woken when a command is queued.
  #waiters = new Set<() => void>()

  constructor(cfg: Config, store: Store) {
    this.#cfg = cfg
    this.#store = store
    this.#token = bridgeToken(cfg)
  }

  onEvent(fn: (ev: TeamsEvent) => void): void {
    this.#listeners.add(fn)
  }

  #emit(ev: TeamsEvent): void {
    this.#store.appendEvent(ev)
    for (const fn of this.#listeners) fn(ev)
  }

  // Returns how many messages changed and which images still need their bytes.
  ingest(chats: IngestChat[]): { changes: number; need: { chatId: string; id: string; index: number; url: string }[] } {
    let changes = 0
    const need: { chatId: string; id: string; index: number; url: string }[] = []
    let touched = false
    for (const chat of chats) {
      if (!chat.chatId || !matches(this.#cfg.watchChats, chat.chatId)) continue
      const isNew = !this.#store.chat(chat.chatId)
      const state = this.#store.ensureChat(chat.chatId, chat.chatName || chat.chatId, chat.chatType ?? 'chat', chat.url)
      touched = true
      if (chat.preview) {
        const key = `${chat.preview.time}|${chat.preview.text}`
        const changed = state.previewId !== undefined && state.previewId !== key
        if (state.previewId !== key) { state.previewId = key; state.preview = chat.preview }
        // The open chat's preview is tracked silently (its messages are mirrored in full).
        // Teams prefixes your own last message with "You:".
        if (changed && !chat.messages.length && !/^you:/i.test(chat.preview.text)) {
          this.#emit({ type: 'message', change: 'preview', chatId: chat.chatId, chatName: state.name, chatType: state.chatType, file: this.#store.mdPath(chat.chatId), at: new Date().toISOString(), preview: chat.preview.text })
        }
      }
      if (!chat.messages.length) continue
      const known = new Map(this.#store.messages(chat.chatId).map(m => [m.id, m]))
      for (const incoming of chat.messages) {
        if (!incoming.id || !incoming.time) continue
        const prev = known.get(incoming.id)
        const m = carryFiles(incoming, prev)
        m.attachments?.forEach((a, index) => {
          if (a.kind === 'image' && !a.file && a.url) need.push({ chatId: chat.chatId, id: m.id, index, url: a.url })
        })
        const upgrade = !!prev?.legacy
        const change = this.#store.record(chat.chatId, m, { upgrade })
        if (!change) continue
        changes++
        if (upgrade) continue
        // First sight of a chat = history already on screen; mirror it but don't push it.
        if (isNew) continue
        this.#emit({ type: 'message', change, chatId: chat.chatId, chatName: state.name, chatType: state.chatType, file: this.#store.mdPath(chat.chatId), at: new Date().toISOString(), msg: m })
      }
    }
    if (touched) this.#store.save()
    this.status.lastIngest = Date.now()
    return { changes, need }
  }

  // Image bytes fetched by the extension from the Teams tab.
  saveFile(body: { chatId: string; id: string; index: number; mime: string; dataBase64: string }): string {
    if (!this.#store.chat(body.chatId)) throw new Error('unknown chat')
    const msg = this.#store.messages(body.chatId).find(m => m.id === body.id)
    const att = msg?.attachments?.[body.index]
    if (!msg || !att) throw new Error('unknown message or attachment')
    const bytes = Buffer.from(body.dataBase64, 'base64')
    if (bytes.length > MAX_FILE_BYTES) throw new Error('file too large')
    const ext = IMAGE_EXT[body.mime] ?? (extname(att.name) || '.bin')
    const rel = join('files', `${body.id}-${body.index}${ext}`)
    mkdirSync(join(this.#store.chatDir(body.chatId), 'files'), { recursive: true })
    writeFileSync(join(this.#store.chatDir(body.chatId), rel), bytes)
    const attachments = msg.attachments!.map((a, i) => (i === body.index ? { ...a, file: rel } : a))
    this.#store.record(body.chatId, { ...msg, attachments })
    this.#store.save()
    return rel
  }

  command(kind: CommandKind, chatId: string, payload: any = {}): Promise<CommandResult> {
    const chat = this.#store.chat(chatId)
    if (!chat) return Promise.resolve({ ok: false, error: `Unknown chat_id ${chatId}. Use teams_list_chats.` })
    return new Promise(resolve => {
      const id = randomUUID()
      const timer = setTimeout(() => {
        const item = this.#outbox.get(id)
        this.#outbox.delete(id)
        resolve({ ok: false, error: item?.claimedAt
          ? `The Teams tab picked up the ${kind} command but did not finish within ${COMMAND_TIMEOUT[kind] / 1000}s. Check the tab before retrying.`
          : 'No Teams tab picked the command up. Is a teams.live.com tab open with the teams-sync extension enabled? (teams_status shows details)' })
      }, COMMAND_TIMEOUT[kind])
      this.#outbox.set(id, { id, kind, chatId, chatName: chat.name, payload, createdAt: Date.now(), done: r => { clearTimeout(timer); resolve(r) } })
      for (const wake of this.#waiters) wake()
    })
  }

  // Reads files for a send command; only images are supported by the Teams paste path.
  static loadFiles(paths: string[] = []): { name: string; mime: string; dataBase64: string }[] {
    return paths.map(p => {
      const mime = SENDABLE[extname(p).toLowerCase()]
      if (!mime) throw new Error(`Only images can be sent (png, jpg, gif, webp): ${p}`)
      if (!existsSync(p)) throw new Error(`File not found: ${p}`)
      if (statSync(p).size > MAX_FILE_BYTES) throw new Error(`File larger than 25 MB: ${p}`)
      return { name: basename(p), mime, dataBase64: readFileSync(p).toString('base64') }
    })
  }

  #pending() {
    const now = Date.now()
    const out = []
    for (const item of this.#outbox.values()) {
      // Re-offer an item if the tab that claimed it went silent.
      if (item.claimedAt && now - item.claimedAt < CLAIM_TIMEOUT_MS + COMMAND_TIMEOUT[item.kind]) continue
      item.claimedAt = now
      out.push({ id: item.id, kind: item.kind, chatId: item.chatId, chatName: item.chatName, payload: item.payload })
    }
    return out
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

  statusReport() {
    return { ...this.status, now: Date.now(), pending: this.#outbox.size }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') return json(res, 204, null)
    // Pages on other origins must not drive the bridge; only the extension (or local processes) hold the token.
    const origin = req.headers.origin
    if (origin && !origin.startsWith('chrome-extension://')) return json(res, 403, { error: 'origin not allowed' })
    if (req.headers['x-teams-sync-token'] !== this.#token) return json(res, 401, { error: 'bad token' })

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = `${req.method} ${url.pathname}`
    if (route === 'GET /health') return json(res, 200, { ok: true, chats: Object.keys(this.#store.state.chats).length })
    if (route === 'GET /status') return json(res, 200, this.statusReport())
    if (route === 'POST /ingest') {
      const body = await readJson(req) as { chats: IngestChat[]; diag?: TabDiag }
      if (body.diag) this.status.diag = body.diag
      return json(res, 200, this.ingest(body.chats ?? []))
    }
    if (route === 'POST /file') return json(res, 200, { file: this.saveFile(await readJson(req) as any) })
    if (route === 'GET /outbox') {
      // ?wait=N holds the request up to N seconds until a command arrives. Background tabs get
      // their timers throttled by Chrome, but a pending request answers as soon as work exists.
      this.status.lastPoll = Date.now()
      let items = this.#pending()
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 25) * 1000
      if (!items.length && wait > 0) {
        this.status.waiting++
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(t); this.#waiters.delete(wake); resolve() }
          const t = setTimeout(wake, wait)
          this.#waiters.add(wake)
          res.once('close', wake) // client went away
        })
        this.status.waiting--
        this.status.lastPoll = Date.now()
        items = res.destroyed ? [] : this.#pending()
      }
      if (res.destroyed) return
      return json(res, 200, { items })
    }
    const done = /^POST \/outbox\/([\w-]+)$/.exec(route)
    if (done) {
      const body = await readJson(req) as CommandResult
      const item = this.#outbox.get(done[1]!)
      if (!item) return json(res, 404, {})
      this.#outbox.delete(item.id)
      item.done({ ok: !!body.ok, error: body.error, data: body.data })
      return json(res, 200, {})
    }
    if (route === 'POST /command') {
      const body = await readJson(req) as { kind: CommandKind; chatId: string; payload?: any }
      return json(res, 200, await this.command(body.kind, body.chatId, body.payload))
    }
    return json(res, 404, { error: 'not found' })
  }
}

// Keep already-downloaded image paths when the tab re-sends a message without them.
function carryFiles(m: StoredMessage, prev?: StoredMessage): StoredMessage {
  if (!m.attachments?.length || !prev?.attachments?.length) return m
  return {
    ...m,
    attachments: m.attachments.map((a, i) => {
      const old = prev.attachments!.find(p => p.url && p.url === a.url) ?? prev.attachments![i]
      return old?.file && old.name === a.name ? { ...a, file: old.file } : a
    }),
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
    if (raw.length > 40_000_000) throw new Error('body too large')
  }
  return raw ? JSON.parse(raw) : {}
}

// Used by the CLI and by follower MCP processes to reach the process that owns the bridge.
export async function bridgeRequest(cfg: Config, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${cfg.bridgePort}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-teams-sync-token': bridgeToken(cfg) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => { throw new Error(`teams-sync bridge is not running on 127.0.0.1:${cfg.bridgePort}`) })
  return res.json()
}

export function commandViaBridge(cfg: Config, kind: CommandKind, chatId: string, payload?: any): Promise<CommandResult> {
  return bridgeRequest(cfg, '/command', { kind, chatId, payload })
}
