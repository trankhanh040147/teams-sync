import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { matches, type Config } from './config.ts'
import { GraphError, type Chat, type ChatMessage, type Graph } from './graph.ts'
import { htmlToText, textToHtml } from './html.ts'
import type { Store, StoredMessage, TeamsEvent } from './store.ts'

function senderName(msg: ChatMessage): string {
  return msg.from?.user?.displayName ?? msg.from?.application?.displayName ?? 'system'
}

export function toStored(msg: ChatMessage, meId: string): StoredMessage {
  const fromMe = msg.from?.user?.id === meId
  const quoted = (msg.attachments ?? []).find(a => a.contentType === 'messageReference')
  const attachments = (msg.attachments ?? [])
    .filter(a => a.contentType !== 'messageReference')
    .map(a => ({ kind: (/^image\//.test(a.contentType) ? 'image' : 'file') as 'image' | 'file', name: a.name ?? a.contentType, url: a.contentUrl ?? undefined }))
  return {
    id: msg.id, time: msg.createdDateTime, sender: fromMe ? 'me' : senderName(msg), senderId: msg.from?.user?.id, fromMe,
    text: msg.body.contentType === 'html' ? htmlToText(msg.body.content) : msg.body.content.trim(),
    ...(quoted ? { quote: { sender: 'message', text: quoted.name ?? '(quoted message)' } } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(msg.lastEditedDateTime ? { edited: true } : {}),
    ...(msg.deletedDateTime ? { deleted: true } : {}),
  }
}

export function messageText(msg: ChatMessage): string {
  const body = msg.body.contentType === 'html' ? htmlToText(msg.body.content) : msg.body.content.trim()
  const extras = (msg.attachments ?? []).map(a =>
    a.contentType === 'messageReference' ? '[quoted reply]' : `[attachment: ${a.name ?? a.contentType}]${a.contentUrl ? ` ${a.contentUrl}` : ''}`)
  return [body, ...extras].filter(Boolean).join('\n')
}

export class SyncEngine {
  #cfg: Config
  #graph: Graph
  #store: Store
  #listeners = new Set<(ev: TeamsEvent) => void>()

  constructor(cfg: Config, graph: Graph, store: Store) {
    this.#cfg = cfg
    this.#graph = graph
    this.#store = store
  }

  onEvent(fn: (ev: TeamsEvent) => void): void {
    this.#listeners.add(fn)
  }

  async #me() {
    if (!this.#store.state.me) {
      const me = await this.#graph.me()
      this.#store.state.me = { id: me.id, name: me.displayName, email: (me.mail ?? me.userPrincipalName ?? '').toLowerCase() }
    }
    return this.#store.state.me
  }

  async #chatName(chat: Chat, meId: string): Promise<string> {
    if (chat.topic) return chat.topic
    const known = this.#store.chat(chat.id)
    if (known) return known.name
    const others = (await this.#graph.members(chat.id)).filter(m => m.userId !== meId).map(m => m.displayName ?? m.email ?? '?')
    return others.join(', ') || chat.chatType
  }

  async pollOnce(): Promise<number> {
    const me = await this.#me()
    let changes = 0
    for (const chat of await this.#graph.recentChats()) {
      if (!matches(this.#cfg.watchChats, chat.id)) continue
      const preview = chat.lastMessagePreview?.id
      const known = this.#store.chat(chat.id)
      if (known && known.previewId === preview) continue
      changes += await this.#syncChat(chat, me.id)
    }
    this.#store.save()
    return changes
  }

  async #syncChat(chat: Chat, meId: string): Promise<number> {
    const isNew = !this.#store.chat(chat.id)
    const name = await this.#chatName(chat, meId)
    const state = this.#store.ensureChat(chat.id, name, chat.chatType, chat.webUrl)
    const msgs = await this.#graph.messages(chat.id, isNew || !state.cursor
      ? { limit: this.#cfg.backfill }
      : { since: state.cursor, limit: 500 })
    let changes = 0
    for (const msg of msgs) {
      if (!state.cursor || msg.lastModifiedDateTime > state.cursor) state.cursor = msg.lastModifiedDateTime
      if (msg.messageType !== 'message') continue
      const m = toStored(msg, meId)
      const change = this.#store.record(chat.id, m)
      if (!change) continue
      changes++
      // Backfill is written to disk but never pushed as live events.
      if (isNew) continue
      this.#emit({ type: 'message', change, chatId: chat.id, chatName: name, chatType: chat.chatType, file: this.#store.mdPath(chat.id), at: new Date().toISOString(), msg: m })
    }
    state.previewId = chat.lastMessagePreview?.id
    return changes
  }

  #emit(ev: TeamsEvent): void {
    this.#store.appendEvent(ev)
    for (const fn of this.#listeners) fn(ev)
  }

  async send(chatId: string, text: string): Promise<ChatMessage> {
    const me = await this.#me()
    const msg = await this.#graph.sendChatMessage(chatId, textToHtml(text))
    if (!this.#store.chat(chatId)) {
      const chat = await this.#graph.chat(chatId)
      this.#store.ensureChat(chatId, await this.#chatName(chat, me.id), chat.chatType, chat.webUrl)
    }
    this.#store.record(chatId, toStored(msg, me.id))
    this.#store.save()
    return msg
  }

  async run(signal: AbortSignal, log: (s: string) => void): Promise<void> {
    let backoff = 0
    while (!signal.aborted) {
      try {
        const n = await this.pollOnce()
        if (n) log(`synced ${n} message change(s)`)
        backoff = 0
      } catch (err) {
        const fatal = err instanceof GraphError && (err.status === 401 || err.status === 403)
        log(`sync error: ${(err as Error).message}`)
        if (fatal || /Not logged in|Missing clientId/.test(String(err))) throw err
        backoff = Math.min(backoff ? backoff * 2 : 5, 300)
      }
      await sleep((backoff || this.#cfg.pollSeconds) * 1000, undefined, { signal }).catch(() => {})
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Single writer per data dir: returns a release fn, or undefined if another live process holds it.
export function acquireLock(dataDir: string): (() => void) | undefined {
  const file = join(dataDir, 'sync.lock')
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(file, 'wx')
      writeFileSync(fd, String(process.pid))
      closeSync(fd)
      const release = () => { try { if (readFileSync(file, 'utf8') === String(process.pid)) unlinkSync(file) } catch {} }
      process.once('exit', release)
      return release
    } catch {
      const pid = Number(readFileSync(file, 'utf8'))
      if (pid && alive(pid)) return undefined
      unlinkSync(file)
    }
  }
  return undefined
}
