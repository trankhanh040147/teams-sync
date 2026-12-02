import { setTimeout as sleep } from 'node:timers/promises'
import type { Auth } from './auth.ts'

export type GraphUser = { id: string; displayName: string; mail?: string; userPrincipalName?: string }

export type ChatMessage = {
  id: string
  messageType: string
  createdDateTime: string
  lastModifiedDateTime: string
  deletedDateTime: string | null
  lastEditedDateTime?: string | null
  chatId?: string
  webUrl?: string | null
  from: { user?: { id: string; displayName: string } | null; application?: { displayName: string } | null } | null
  body: { contentType: 'html' | 'text'; content: string }
  attachments?: { contentType: string; name?: string | null; contentUrl?: string | null }[]
}

export type Chat = {
  id: string
  topic: string | null
  chatType: 'oneOnOne' | 'group' | 'meeting' | string
  lastUpdatedDateTime: string
  webUrl?: string
  lastMessagePreview?: { id: string; createdDateTime: string } | null
}

export type ChatMember = { displayName: string | null; userId?: string; email?: string | null }

export class GraphError extends Error {
  status: number
  constructor(status: number, body: string, method: string, url: string) {
    super(`Graph ${method} ${url} -> ${status}: ${body.slice(0, 500)}`)
    this.status = status
  }
}

type Page<T> = { value: T[]; '@odata.nextLink'?: string }

export class Graph {
  #auth: Auth
  #base: string

  constructor(auth: Auth, base: string) {
    this.#auth = auth
    this.#base = base.replace(/\/$/, '')
  }

  async req<T>(method: string, pathOrUrl: string, body?: unknown): Promise<T> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : this.#base + pathOrUrl
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${await this.#auth.token()}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if ([429, 503, 504].includes(res.status) && attempt < 5) {
        const wait = Number(res.headers.get('retry-after')) || 2 ** attempt
        await sleep(wait * 1000)
        continue
      }
      if (!res.ok) throw new GraphError(res.status, await res.text(), method, url)
      return (res.status === 204 ? undefined : await res.json()) as T
    }
  }

  me(): Promise<GraphUser> {
    return this.req('GET', '/me?$select=id,displayName,mail,userPrincipalName')
  }

  // Most recently active chats first; one page is enough to spot new activity.
  async recentChats(top = 50): Promise<Chat[]> {
    const q = `$expand=lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc&$top=${top}`
    const page = await this.req<Page<Chat>>('GET', `/me/chats?${q}`)
    return page.value
  }

  async chat(chatId: string): Promise<Chat> {
    return this.req('GET', `/chats/${encodeURIComponent(chatId)}`)
  }

  async members(chatId: string): Promise<ChatMember[]> {
    const page = await this.req<Page<ChatMember>>('GET', `/chats/${encodeURIComponent(chatId)}/members`)
    return page.value
  }

  // Returns messages oldest-first. With `since`, only messages modified after it.
  async messages(chatId: string, opts: { since?: string; limit: number }): Promise<ChatMessage[]> {
    const params = new URLSearchParams({ $top: String(Math.min(opts.limit, 50)) })
    if (opts.since) {
      params.set('$orderby', 'lastModifiedDateTime desc')
      params.set('$filter', `lastModifiedDateTime gt ${opts.since}`)
    } else {
      params.set('$orderby', 'createdDateTime desc')
    }
    const out: ChatMessage[] = []
    let next: string | undefined = `/chats/${encodeURIComponent(chatId)}/messages?${params}`
    while (next && out.length < opts.limit) {
      const page: Page<ChatMessage> = await this.req('GET', next)
      out.push(...page.value)
      next = page['@odata.nextLink']
    }
    return out.slice(0, opts.limit).reverse()
  }

  sendChatMessage(chatId: string, html: string): Promise<ChatMessage> {
    return this.req('POST', `/chats/${encodeURIComponent(chatId)}/messages`, {
      body: { contentType: 'html', content: html },
    })
  }
}
