import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMessage } from './graph.ts'

export type ChatState = {
  name: string
  chatType: string
  dir: string
  webUrl?: string
  cursor?: string // max lastModifiedDateTime seen
  previewId?: string // lastMessagePreview id at last check
  lastActivity?: string
  seen: Record<string, string> // message id -> lastModifiedDateTime
}

type State = { me?: { id: string; name: string; email: string }; chats: Record<string, ChatState> }

export type TeamsEvent = {
  type: 'message'
  change: 'new' | 'edited' | 'deleted' | 'preview'
  chatId: string
  chatName: string
  chatType: string
  messageId: string
  senderId: string
  sender: string
  fromMe: boolean
  text: string
  createdAt: string
  file: string
}

const SEEN_CAP = 2000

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

function fmtTime(iso: string): string {
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export class Store {
  readonly dataDir: string
  readonly eventsFile: string
  #stateFile: string
  state: State

  constructor(dataDir: string) {
    this.dataDir = dataDir
    mkdirSync(join(dataDir, 'chats'), { recursive: true, mode: 0o700 })
    this.eventsFile = join(dataDir, 'events.jsonl')
    this.#stateFile = join(dataDir, 'state.json')
    this.state = existsSync(this.#stateFile) ? JSON.parse(readFileSync(this.#stateFile, 'utf8')) : { chats: {} }
  }

  reload(): void {
    if (existsSync(this.#stateFile)) this.state = JSON.parse(readFileSync(this.#stateFile, 'utf8'))
  }

  save(): void {
    const tmp = `${this.#stateFile}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2))
    renameSync(tmp, this.#stateFile)
    this.#writeIndex()
  }

  chat(id: string): ChatState | undefined {
    return this.state.chats[id]
  }

  ensureChat(id: string, name: string, chatType: string, webUrl?: string): ChatState {
    let c = this.state.chats[id]
    if (!c) {
      c = { name, chatType, dir: join('chats', slugify(name, id)), webUrl, seen: {} }
      this.state.chats[id] = c
      mkdirSync(join(this.dataDir, c.dir), { recursive: true })
      writeFileSync(join(this.dataDir, c.dir, 'messages.md'), `# ${name}\n\nchat_id: \`${id}\` · type: ${chatType}\n`)
    }
    c.name = name
    if (webUrl) c.webUrl = webUrl
    return c
  }

  mdPath(chatId: string): string {
    return join(this.dataDir, this.state.chats[chatId]!.dir, 'messages.md')
  }

  // Appends the message to the chat files; returns what changed (or undefined if nothing did).
  // `version` changes when the message changes; defaults to lastModifiedDateTime (Graph).
  record(chatId: string, msg: ChatMessage, text: string, version = msg.lastModifiedDateTime): 'new' | 'edited' | 'deleted' | undefined {
    const c = this.state.chats[chatId]!
    const prev = c.seen[msg.id]
    if (prev === version) return undefined
    const change = msg.deletedDateTime ? 'deleted' : prev ? 'edited' : 'new'

    c.seen[msg.id] = version
    const ids = Object.keys(c.seen)
    if (ids.length > SEEN_CAP) for (const k of ids.slice(0, ids.length - SEEN_CAP)) delete c.seen[k]
    if (!c.cursor || msg.lastModifiedDateTime > c.cursor) c.cursor = msg.lastModifiedDateTime
    if (!c.lastActivity || msg.createdDateTime > c.lastActivity) c.lastActivity = msg.createdDateTime

    const dir = join(this.dataDir, c.dir)
    appendFileSync(join(dir, 'messages.jsonl'), JSON.stringify(msg) + '\n')
    const sender = senderName(msg)
    const tag = change === 'new' ? '' : ` · _(${change})_`
    const body = change === 'deleted' ? '_(message deleted)_' : text || '_(empty)_'
    appendFileSync(join(dir, 'messages.md'), `\n---\n**${sender}** · ${fmtTime(msg.createdDateTime)} · \`msg:${msg.id}\`${tag}\n\n${body}\n`)
    return change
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

export function senderName(msg: ChatMessage): string {
  return msg.from?.user?.displayName ?? msg.from?.application?.displayName ?? 'system'
}
