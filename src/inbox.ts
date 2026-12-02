// Pull-based inbox over events.jsonl, for clients without channel push (Claude Desktop, Code tab).
import { existsSync, openSync, readFileSync, readSync, closeSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { legacyEvent, type Store, type TeamsEvent } from './store.ts'

export function isInbound(ev: TeamsEvent): boolean {
  if (ev.change === 'preview') return true
  return ev.change === 'new' && !!ev.msg && !ev.msg.fromMe
}

export class Inbox {
  #store: Store
  #cursorFile: string

  constructor(store: Store) {
    this.#store = store
    this.#cursorFile = join(store.dataDir, 'inbox.json')
  }

  offset(): number {
    if (!existsSync(this.#cursorFile)) {
      // First use: start from now, not from the whole history.
      const size = this.#size()
      this.setOffset(size)
      return size
    }
    return JSON.parse(readFileSync(this.#cursorFile, 'utf8')).offset ?? 0
  }

  setOffset(offset: number): void {
    writeFileSync(this.#cursorFile, JSON.stringify({ offset, at: new Date().toISOString() }))
  }

  #size(): number {
    return existsSync(this.#store.eventsFile) ? statSync(this.#store.eventsFile).size : 0
  }

  // Inbound events after the cursor; `end` is the byte offset to commit once they are shown.
  read(): { events: TeamsEvent[]; end: number } {
    let start = this.offset()
    const end = this.#size()
    if (end < start) start = 0 // file was truncated
    if (end === start) return { events: [], end }
    const buf = Buffer.alloc(end - start)
    const fd = openSync(this.#store.eventsFile, 'r')
    try { readSync(fd, buf, 0, buf.length, start) } finally { closeSync(fd) }
    const text = buf.toString('utf8')
    // Only consume complete lines.
    const lastNl = text.lastIndexOf('\n')
    const complete = lastNl < 0 ? '' : text.slice(0, lastNl + 1)
    const events = complete.split('\n').filter(Boolean).flatMap(l => {
      try { return [legacyEvent(JSON.parse(l))] } catch { return [] }
    }).filter(isInbound)
    return { events, end: start + Buffer.byteLength(complete) }
  }

  // Unread inbound counts per chat (for listings).
  unreadByChat(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const ev of this.read().events) if (ev.change === 'new') counts.set(ev.chatId, (counts.get(ev.chatId) ?? 0) + 1)
    return counts
  }
}
