import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatMarkdown } from './format.ts'
import { htmlToText } from './html.ts'

// One normalized message, the same for browser and Graph mode.
export type StoredMessage = {
  id: string
  time: string // ISO
  sender: string
  senderId?: string
  fromMe: boolean
  text: string // plain text; mentions as @Name, links inline
  quote?: { sender: string; time?: string; text: string }
  mentions?: { name: string; id?: string; me?: boolean }[]
  attachments?: { kind: 'image' | 'file'; name: string; url?: string; file?: string }[] // file = path relative to the chat dir
  edited?: boolean
  deleted?: boolean
  legacy?: boolean // read from a v0.1 line; the first fresh copy replaces it silently
  src?: 'dom' | 'store' // browser mode: read from the open chat's page, or from Teams' local store
}

export type ChatState = {
  name: string
  chatType: string
  dir: string
  webUrl?: string
  cursor?: string // Graph: max lastModifiedDateTime seen
  previewId?: string // Graph: lastMessagePreview id; browser: sidebar preview key
  preview?: { text: string; time: string } // browser: last sidebar line
  lastActivity?: string
  seen: Record<string, string> // message id -> content version
}

export type SendAttempt = { text: string; images: number; quote: boolean; at: number }

type State = {
  schema?: number
  me?: { id: string; name: string; email: string }
  chats: Record<string, ChatState>
  // Recent teams_send attempts per chat, so the tab can recognise a half-built draft as its own
  // even after the extension, the tab or the MCP server restarted.
  sendAttempts?: Record<string, SendAttempt[]>
}

const SCHEMA = 2

export type TeamsEvent = {
  type: 'message'
  change: 'new' | 'edited' | 'deleted' | 'preview'
  chatId: string
  chatName: string
  chatType: string
  file: string
  at: string
  msg?: StoredMessage // new/edited/deleted
  preview?: string // preview
}

const SEEN_CAP = 5000

export function slugify(name: string, id: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  const hash = createHash('sha1').update(id).digest('hex').slice(0, 6)
  return `${base || 'chat'}-${hash}`
}

export function messageVersion(m: StoredMessage): string {
  const key = JSON.stringify([m.text, m.quote?.text ?? '', m.deleted ? 1 : 0, (m.attachments ?? []).map(a => a.name + (a.file ?? ''))])
  return createHash('sha1').update(key).digest('hex').slice(0, 12)
}

// messages.jsonl written by v0.1 stored Graph-shaped objects; read them too.
function fromLine(line: string, meId?: string): StoredMessage | undefined {
  let o: any
  try { o = JSON.parse(line) } catch { return undefined }
  if (!o || !o.id) return undefined
  if (typeof o.time === 'string') return o as StoredMessage
  const user = o.from?.user
  const fromMe = user?.id === 'me' || (!!meId && user?.id === meId)
  const content = o.body?.content ?? ''
  return {
    id: o.id, time: o.createdDateTime, sender: fromMe ? 'me' : user?.displayName ?? o.from?.application?.displayName ?? 'system',
    senderId: user?.id, fromMe, text: o.body?.contentType === 'html' ? htmlToText(content) : String(content).trim(),
    deleted: !!o.deletedDateTime || undefined, legacy: true,
  }
}

export function legacyEvent(o: any): TeamsEvent {
  if (o.msg || o.change === 'preview' && 'preview' in o) return o
  return {
    type: 'message', change: o.change, chatId: o.chatId, chatName: o.chatName, chatType: o.chatType, file: o.file, at: o.createdAt,
    ...(o.change === 'preview'
      ? { preview: o.text }
      : { msg: { id: o.messageId, time: o.createdAt, sender: o.sender, senderId: o.senderId, fromMe: o.fromMe, text: o.text } }),
  }
}

export class Store {
  readonly dataDir: string
  readonly eventsFile: string
  #stateFile: string
  #cache = new Map<string, { size: number; msgs: Map<string, StoredMessage> }>()
  #dirty = new Set<string>()
  state: State

  constructor(dataDir: string) {
    this.dataDir = dataDir
    mkdirSync(join(dataDir, 'chats'), { recursive: true, mode: 0o700 })
    this.eventsFile = join(dataDir, 'events.jsonl')
    this.#stateFile = join(dataDir, 'state.json')
    this.state = existsSync(this.#stateFile) ? JSON.parse(readFileSync(this.#stateFile, 'utf8')) : { schema: SCHEMA, chats: {} }
    // v0.1 data: recompute content versions so old messages are not re-reported as edits.
    if ((this.state.schema ?? 1) < SCHEMA) {
      this.state.schema = SCHEMA
      this.rebuild()
    }
  }

  reload(): void {
    if (existsSync(this.#stateFile)) this.state = JSON.parse(readFileSync(this.#stateFile, 'utf8'))
  }

  save(): void {
    for (const id of this.#dirty) this.render(id)
    this.#dirty.clear()
    const tmp = `${this.#stateFile}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2))
    renameSync(tmp, this.#stateFile)
    this.#writeIndex()
  }

  chat(id: string): ChatState | undefined {
    return this.state.chats[id]
  }

  chatDir(chatId: string): string {
    return join(this.dataDir, this.state.chats[chatId]!.dir)
  }

  mdPath(chatId: string): string {
    return join(this.chatDir(chatId), 'messages.md')
  }

  ensureChat(id: string, name: string, chatType: string, webUrl?: string): ChatState {
    let c = this.state.chats[id]
    if (!c) {
      c = { name, chatType, dir: join('chats', slugify(name, id)), webUrl, seen: {} }
      this.state.chats[id] = c
      mkdirSync(join(this.dataDir, c.dir), { recursive: true })
      this.#dirty.add(id)
    }
    // Renames keep the folder (stable paths) but refresh the rendered header.
    if (name && c.name !== name) { c.name = name; this.#dirty.add(id) }
    if (chatType && chatType !== 'chat' && c.chatType !== chatType) { c.chatType = chatType; this.#dirty.add(id) }
    if (webUrl) c.webUrl = webUrl
    return c
  }

  // All known messages of a chat, latest version of each, oldest first.
  messages(chatId: string): StoredMessage[] {
    const c = this.state.chats[chatId]
    if (!c) return []
    const file = join(this.dataDir, c.dir, 'messages.jsonl')
    const size = existsSync(file) ? statSync(file).size : 0
    let cached = this.#cache.get(chatId)
    if (!cached || cached.size !== size) {
      const msgs = new Map<string, StoredMessage>()
      if (size) {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          const m = line && fromLine(line, this.state.me?.id)
          if (m) msgs.set(m.id, m)
        }
      }
      cached = { size, msgs }
      this.#cache.set(chatId, cached)
    }
    return [...cached.msgs.values()].sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id))
  }

  // Stores the message if it is new or changed; returns what changed.
  // `upgrade`: replacing a legacy copy of the same message, which is not a user edit.
  record(chatId: string, m: StoredMessage, opts: { upgrade?: boolean } = {}): 'new' | 'edited' | 'deleted' | undefined {
    const c = this.state.chats[chatId]!
    const version = messageVersion(m)
    const prev = c.seen[m.id]
    if (prev === version) return undefined
    const change = m.deleted ? 'deleted' : prev ? 'edited' : 'new'
    if (change === 'edited' && !opts.upgrade) m = { ...m, edited: true }

    c.seen[m.id] = version
    const ids = Object.keys(c.seen)
    if (ids.length > SEEN_CAP) for (const k of ids.slice(0, ids.length - SEEN_CAP)) delete c.seen[k]
    if (!c.lastActivity || m.time > c.lastActivity) c.lastActivity = m.time

    const file = join(this.dataDir, c.dir, 'messages.jsonl')
    this.messages(chatId) // make sure the cache is current before appending
    appendFileSync(file, JSON.stringify(m) + '\n')
    const cached = this.#cache.get(chatId)!
    cached.msgs.set(m.id, m)
    cached.size = statSync(file).size
    this.#dirty.add(chatId)
    return change
  }

  render(chatId: string): void {
    const c = this.state.chats[chatId]
    if (!c) return
    writeFileSync(join(this.dataDir, c.dir, 'messages.md'), chatMarkdown({ id: chatId, name: c.name, chatType: c.chatType }, this.messages(chatId)))
  }

  rebuild(): number {
    const ids = Object.keys(this.state.chats)
    for (const id of ids) {
      const c = this.state.chats[id]!
      for (const m of this.messages(id)) c.seen[m.id] = messageVersion(m)
      this.#dirty.add(id)
    }
    this.save()
    return ids.length
  }

  appendEvent(ev: TeamsEvent): void {
    appendFileSync(this.eventsFile, JSON.stringify(ev) + '\n')
  }

  #writeIndex(): void {
    const chats = Object.entries(this.state.chats)
      .map(([chatId, c]) => ({ chatId, name: c.name, chatType: c.chatType, lastActivity: c.lastActivity ?? null, file: join(c.dir, 'messages.md'), webUrl: c.webUrl }))
      .sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
    writeFileSync(join(this.dataDir, 'index.json'), JSON.stringify({ me: this.state.me, chats }, null, 2))
  }
}
