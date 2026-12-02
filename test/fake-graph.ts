// Minimal in-memory stand-in for the Graph endpoints teams-sync calls. Test-only.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

type Msg = {
  id: string; messageType: string; createdDateTime: string; lastModifiedDateTime: string; deletedDateTime: null
  from: { user: { id: string; displayName: string } }; body: { contentType: 'html'; content: string }; attachments: []
}
type FakeChat = { id: string; topic: string | null; chatType: string; members: { userId: string; displayName: string }[]; messages: Msg[] }

export const ME = { id: 'u-me', displayName: 'Test User' }
export const ALICE = { id: 'u-alice', displayName: 'Alice Nguyen' }

export class FakeGraph {
  chats: FakeChat[] = []
  posted: { chatId: string; content: string }[] = []
  #clock = Date.parse('2026-12-02T03:00:00Z')
  #seq = 0
  #server: Server | undefined
  base = ''

  addChat(id: string, topic: string | null, chatType: string, others: { id: string; displayName: string }[]) {
    this.chats.push({ id, topic, chatType, members: [ME, ...others].map(u => ({ userId: u.id, displayName: u.displayName })), messages: [] })
  }

  inject(chatId: string, from: { id: string; displayName: string }, html: string): Msg {
    const ts = new Date((this.#clock += 1000)).toISOString()
    const msg: Msg = {
      id: String(++this.#seq + 1700000000000), messageType: 'message', createdDateTime: ts, lastModifiedDateTime: ts,
      deletedDateTime: null, from: { user: from }, body: { contentType: 'html', content: html }, attachments: [],
    }
    this.chats.find(c => c.id === chatId)!.messages.push(msg)
    return msg
  }

  async start(): Promise<string> {
    this.#server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://x')
      const path = decodeURIComponent(url.pathname.replace(/^\/v1\.0/, ''))
      const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (req.headers.authorization !== 'Bearer test-token') return json(401, { error: 'bad token' })

      if (path === '/me') return json(200, { ...ME, mail: 'me@example.test' })
      if (path === '/me/chats') {
        const rows = this.chats.map(c => {
          const last = c.messages.at(-1)
          return { id: c.id, topic: c.topic, chatType: c.chatType, lastUpdatedDateTime: last?.createdDateTime ?? '2026-01-01T00:00:00Z', lastMessagePreview: last ? { id: last.id, createdDateTime: last.createdDateTime } : null }
        }).sort((a, b) => (b.lastMessagePreview?.createdDateTime ?? '').localeCompare(a.lastMessagePreview?.createdDateTime ?? ''))
        return json(200, { value: rows })
      }
      const m = /^\/chats\/([^/]+)(\/members|\/messages)?$/.exec(path)
      const chat = m && this.chats.find(c => c.id === m[1])
      if (!chat) return json(404, { error: 'not found' })
      if (!m![2]) return json(200, { id: chat.id, topic: chat.topic, chatType: chat.chatType, lastUpdatedDateTime: '2026-01-01T00:00:00Z' })
      if (m![2] === '/members') return json(200, { value: chat.members })
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        const content = JSON.parse(body).body.content as string
        this.posted.push({ chatId: chat.id, content })
        return json(201, this.inject(chat.id, ME, content))
      }
      const filter = url.searchParams.get('$filter')
      const since = filter ? /lastModifiedDateTime gt (\S+)/.exec(filter)![1]! : ''
      const top = Number(url.searchParams.get('$top') ?? 50)
      const rows = chat.messages.filter(x => x.lastModifiedDateTime > since).slice().reverse().slice(0, top)
      return json(200, { value: rows })
    })
    await new Promise<void>(r => this.#server!.listen(0, '127.0.0.1', r))
    this.base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1.0`
    return this.base
  }

  stop() {
    this.#server?.closeAllConnections()
    this.#server?.close()
  }
}
