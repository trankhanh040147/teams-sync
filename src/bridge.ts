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
  notify?: string
  store?: boolean
  tab?: string
  visible?: boolean
  openChatId?: string | null
  messagesOnScreen?: number
  problems?: string[]
  version?: string
}

export type WatchdogReport = { version?: string; tabs: number; lastAction?: string; lastActionAt?: number; tabState?: { frozen?: boolean; discarded?: boolean; active?: boolean; status?: string; audible?: boolean; contactAgo?: number | null }[] }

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
  extend: () => void
  lastProgress?: number
  claims: number
}

// Code version of this process, and the version now on disk: they differ after an update until the
// Claude app/session that started this MCP server is restarted.
const PKG = new URL('../package.json', import.meta.url)
const readVersion = () => { try { return JSON.parse(readFileSync(PKG, 'utf8')).version as string } catch { return '?' } }
export const CODE_VERSION = readVersion()
// Version of the unpacked extension on disk; a loaded extension that is older reloads itself.
const EXT_MANIFEST = new URL('../extension/manifest.json', import.meta.url)
const extensionOnDisk = () => { try { return JSON.parse(readFileSync(EXT_MANIFEST, 'utf8')).version as string } catch { return undefined } }

const T = Number(process.env.TEAMS_SYNC_COMMAND_TIMEOUT_MS) || 0 // tests only
// A working tab reports progress at least this often; each report pushes the deadline out.
const PROGRESS_GRACE_MS = T || 45_000
const MAX_CLAIMS = 3
const COMMAND_MAX_MS = 10 * 60_000
const ATTEMPT_TTL_MS = 48 * 3600_000

const CLAIM_TIMEOUT_MS = 30_000
// A visible tab that polled this recently is still there (it re-polls right after each answer).
const VISIBLE_TAB_GRACE_MS = 5_000
// A tab not heard from for this long is gone.
const TAB_GONE_MS = 90_000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const IMAGE_EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }
const SENDABLE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export function bridgeToken(cfg: Config): string {
  const file = join(cfg.home, 'bridge-token')
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString('base64url'), { mode: 0o600 })
  return readFileSync(file, 'utf8').trim()
}

export const COMMAND_TIMEOUT: Record<CommandKind, number> = { send: T || 120_000, open: T || 30_000, history: T || 300_000 }

export class Bridge {
  #cfg: Config
  #store: Store
  #token: string
  #outbox = new Map<string, OutboxItem>()
  #listeners = new Set<(ev: TeamsEvent) => void>()
  #server: Server | undefined
  status = {
    startedAt: Date.now(), lastPoll: 0, lastIngest: 0, waiting: 0, diag: undefined as TabDiag | undefined,
    // The extension's service-worker watchdog: last check and what it saw/did.
    lastWatchdog: 0, watchdog: undefined as WatchdogReport | undefined,
    // Last time a Claude tool needed the Teams tab; the watchdog recovers a stuck tab right away then.
    lastWanted: 0,
    extVersion: '',
  }
  // Long-poll waiters from Teams tabs; woken when a command is queued.
  #waiters = new Map<() => void, string>()
  // Teams tabs by page-load id: whether the user is looking at it, when it last talked, what it shows.
  #tabs = new Map<string, { visible: boolean; seen: number; diag?: TabDiag }>()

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
  ingest(chats: IngestChat[], opts: { quietPreviews?: boolean } = {}): { changes: number; need: { chatId: string; id: string; index: number; url: string }[] } {
    let changes = 0
    const need: { chatId: string; id: string; index: number; url: string }[] = []
    let touched = false
    for (const chat of chats) {
      if (!chat.chatId || !matches(this.#cfg.watchChats, chat.chatId)) continue
      const isNew = !this.#store.chat(chat.chatId)
      const name = chat.chatName && chat.chatName !== chat.chatId ? chat.chatName : this.#store.chat(chat.chatId)?.name ?? chat.chatId
      const state = this.#store.ensureChat(chat.chatId, name, chat.chatType ?? 'chat', chat.url)
      touched = true
      if (chat.preview) {
        const key = `${chat.preview.time}|${chat.preview.text}`
        const changed = state.previewId !== undefined && state.previewId !== key
        if (state.previewId !== key) { state.previewId = key; state.preview = chat.preview }
        // The open chat's preview is tracked silently (its messages are mirrored in full).
        // Teams prefixes your own last message with "You:".
        if (changed && !chat.messages.length && !opts.quietPreviews && !/^you:/i.test(chat.preview.text)) {
          this.#emit({ type: 'message', change: 'preview', chatId: chat.chatId, chatName: state.name, chatType: state.chatType, file: this.#store.mdPath(chat.chatId), at: new Date().toISOString(), preview: chat.preview.text })
        }
      }
      if (!chat.messages.length) continue
      const known = new Map(this.#store.messages(chat.chatId).map(m => [m.id, m]))
      // Only messages newer than the newest one already mirrored are news; older ones are history
      // arriving late (e.g. the first read of Teams' local store) and are stored silently.
      const newestBefore = state.lastActivity ?? ''
      for (const incoming of chat.messages) {
        if (!incoming.id || !incoming.time) continue
        const prev = known.get(incoming.id)
        const m = carryFiles(incoming, prev)
        m.attachments?.forEach((a, index) => {
          // Only images the Teams tab can fetch itself (inline AMS images); OneDrive links need another sign-in.
          if (a.kind === 'image' && !a.file && a.url && /asm\.skype\.com|teams\.live\.com/.test(a.url)) need.push({ chatId: chat.chatId, id: m.id, index, url: a.url })
        })
        // A copy from the other source (page vs store) replaces the stored one silently: same message.
        const upgrade = !!prev?.legacy || (!!prev && (prev.src ?? 'dom') !== (m.src ?? 'dom'))
        const change = this.#store.record(chat.chatId, m, { upgrade })
        if (!change) continue
        changes++
        if (upgrade) continue
        // First sight of a chat = history already on screen; mirror it but don't push it.
        if (isNew) continue
        if (change === 'new' && m.time <= newestBefore) continue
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
    if (kind === 'send') payload = { ...payload, recent: this.#recordAttempt(chatId, payload) }
    return new Promise(resolve => {
      const id = randomUUID()
      const started = Date.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const onTimeout = () => {
        const item = this.#outbox.get(id)
        // The tab went silent mid-command (Chrome froze or reloaded it). Hand the command to the
        // next tab that polls (the watchdog reloads a frozen tab) instead of failing; the tab checks
        // whether a send already went out before doing it again.
        if (item?.claimedAt && item.claims < MAX_CLAIMS && Date.now() - started < COMMAND_MAX_MS - COMMAND_TIMEOUT[kind]) {
          item.claimedAt = undefined
          for (const wake of this.#waiters.keys()) wake()
          return arm(COMMAND_TIMEOUT[kind])
        }
        this.#outbox.delete(id)
        resolve({ ok: false, error: item?.claimedAt
          ? `The Teams tab picked up the ${kind} command but stopped reporting progress (${Math.round((Date.now() - started) / 1000)}s). Check the tab before retrying; a retry clears what this attempt left in the message box.`
          : 'No Teams tab picked the command up. Is a teams.live.com tab open with the teams-sync extension enabled? (teams_status shows details)' })
      }
      const arm = (ms: number) => {
        clearTimeout(timer)
        timer = setTimeout(onTimeout, Math.min(ms, COMMAND_MAX_MS - (Date.now() - started)))
      }
      arm(COMMAND_TIMEOUT[kind])
      this.#outbox.set(id, {
        id, kind, chatId, chatName: chat.name, payload, createdAt: started,
        done: r => { clearTimeout(timer); resolve(r) },
        extend: () => { this.#outbox.get(id)!.lastProgress = Date.now(); arm(PROGRESS_GRACE_MS) },
        claims: 0,
      })
      for (const wake of this.#waiters.keys()) wake()
    })
  }

  // Persists this send attempt and returns the chat's recent attempts (this one included).
  #recordAttempt(chatId: string, payload: any) {
    const state = this.#store.state
    const all = (state.sendAttempts ??= {})
    const now = Date.now()
    const list = (all[chatId] ?? []).filter(a => now - a.at < ATTEMPT_TTL_MS)
    list.push({ text: String(payload.text ?? ''), images: (payload.images ?? []).length, quote: !!payload.replyTo, at: now })
    all[chatId] = list.slice(-20)
    this.#store.save()
    return all[chatId]!.map(({ text, images, quote }) => ({ text, images, quote }))
  }

  #touchTab(tab: string | null, visible: boolean | undefined, diag?: TabDiag): void {
    if (!tab) return
    const prev = this.#tabs.get(tab)
    this.#tabs.set(tab, { visible: visible ?? prev?.visible ?? true, seen: Date.now(), diag: diag ?? prev?.diag })
    const now = Date.now()
    for (const [id, t] of this.#tabs) if (now - t.seen > TAB_GONE_MS && ![...this.#waiters.values()].includes(id)) this.#tabs.delete(id)
  }

  // Commands drive the Teams UI, which Chrome slows down in a background tab: a hidden tab gets
  // work only when no visible tab is around to take it.
  #mayTake(tab: string | null): boolean {
    if (!tab || this.#tabs.get(tab)?.visible !== false) return true
    const now = Date.now()
    const waiting = new Set(this.#waiters.values())
    for (const [id, t] of this.#tabs) if (id !== tab && t.visible && (waiting.has(id) || now - t.seen < VISIBLE_TAB_GRACE_MS)) return false
    return true
  }

  #shownDiag(): TabDiag | undefined {
    let best: { visible: boolean; seen: number; diag?: TabDiag } | undefined
    for (const t of this.#tabs.values()) {
      if (!t.diag) continue
      if (!best || (t.visible && !best.visible) || (t.visible === best.visible && t.seen > best.seen)) best = t
    }
    return best?.diag ?? this.status.diag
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
      if (item.claimedAt) continue // being worked on; a stall puts it back (see onTimeout)
      item.claimedAt = now
      item.claims++
      out.push({ id: item.id, kind: item.kind, chatId: item.chatId, chatName: item.chatName, payload: { ...item.payload, startedAt: item.createdAt, attempt: item.claims } })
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

  want(): void {
    this.status.lastWanted = Date.now()
  }

  // What the watchdog needs to decide whether to recover a Teams tab now.
  #watchdogView() {
    const now = Date.now()
    const tabAlive = this.status.waiting > 0 || now - this.status.lastPoll < 60_000
    return {
      tabAlive,
      pending: this.#outbox.size,
      urgent: !tabAlive && (this.#outbox.size > 0 || now - this.status.lastWanted < 120_000),
      extensionOnDisk: extensionOnDisk(),
    }
  }

  statusReport() {
    const now = Date.now()
    const waiting = new Set(this.#waiters.values())
    const tabs = [...this.#tabs].filter(([id, t]) => waiting.has(id) || now - t.seen < TAB_GONE_MS)
      .map(([, t]) => ({ visible: t.visible, openChatId: t.diag?.openChatId ?? null }))
    return { ...this.status, diag: this.#shownDiag(), tabs, now, pending: this.#outbox.size, codeVersion: CODE_VERSION, diskVersion: readVersion() }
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
    if (route === 'POST /want') { this.want(); return json(res, 200, {}) }
    if (route === 'POST /watchdog') {
      this.status.lastWatchdog = Date.now()
      this.status.watchdog = await readJson(req) as WatchdogReport
      return json(res, 200, this.#watchdogView())
    }
    if (route === 'POST /ingest') {
      const body = await readJson(req) as { chats: IngestChat[]; diag?: TabDiag; quietPreviews?: boolean }
      if (body.diag) {
        this.status.diag = body.diag
        this.#touchTab(body.diag.tab ?? null, body.diag.visible, body.diag)
      }
      return json(res, 200, this.ingest(body.chats ?? [], { quietPreviews: body.quietPreviews }))
    }
    if (route === 'POST /file') return json(res, 200, { file: this.saveFile(await readJson(req) as any) })
    if (route === 'GET /outbox') {
      // ?wait=N holds the request up to N seconds until a command arrives. Background tabs get
      // their timers throttled by Chrome, but a pending request answers as soon as work exists.
      this.status.lastPoll = Date.now()
      const tab = url.searchParams.get('tab')
      if (url.searchParams.get('v')) this.status.extVersion = url.searchParams.get('v')!
      const visible = url.searchParams.has('visible') ? url.searchParams.get('visible') === '1' : undefined
      this.#touchTab(tab, visible)
      const take = () => (this.#mayTake(tab) ? this.#pending() : [])
      let items = take()
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 25) * 1000
      const until = Date.now() + wait
      // A hidden tab woken while a visible one takes the work goes back to waiting.
      while (!items.length && !res.destroyed && Date.now() < until) {
        this.status.waiting++
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(t); this.#waiters.delete(wake); res.off('close', wake); resolve() }
          const t = setTimeout(wake, until - Date.now())
          this.#waiters.set(wake, tab ?? '')
          res.once('close', wake) // client went away
        })
        this.status.waiting--
        this.status.lastPoll = Date.now()
        this.#touchTab(tab, undefined)
        if (res.destroyed) break
        // Let a visible tab woken by the same command claim it first.
        if (!this.#mayTake(tab)) continue
        items = this.#pending()
      }
      if (res.destroyed) items = []
      if (res.destroyed) return
      return json(res, 200, { items })
    }
    // The tab is reloading into the command's chat: offer the command again to the next page.
    const requeue = /^POST \/outbox\/([\w-]+)\/requeue$/.exec(route)
    if (requeue) {
      const item = this.#outbox.get(requeue[1]!)
      if (item) { item.claimedAt = undefined; item.extend(); for (const wake of this.#waiters.keys()) wake() }
      return json(res, item ? 200 : 404, {})
    }
    const progress = /^POST \/outbox\/([\w-]+)\/progress$/.exec(route)
    if (progress) {
      const item = this.#outbox.get(progress[1]!)
      item?.extend()
      return json(res, item ? 200 : 404, {})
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
// Retries while nothing listens: right after an update the bridge moves to the new worker, which
// takes a few seconds. A refused connection means the request never arrived, so a retry is safe.
export async function bridgeRequest(cfg: Config, path: string, body?: unknown, waitMs = 15_000): Promise<any> {
  const end = Date.now() + waitMs
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.bridgePort}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-teams-sync-token': bridgeToken(cfg) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return await res.json()
    } catch (err) {
      const refused = /ECONNREFUSED|fetch failed/i.test(String((err as any)?.cause?.code ?? (err as Error).message))
      if (!refused || Date.now() > end) throw new Error(`teams-sync bridge is not running on 127.0.0.1:${cfg.bridgePort}`)
      await new Promise(r => setTimeout(r, 500))
    }
  }
}

export function commandViaBridge(cfg: Config, kind: CommandKind, chatId: string, payload?: any): Promise<CommandResult> {
  return bridgeRequest(cfg, '/command', { kind, chatId, payload })
}
