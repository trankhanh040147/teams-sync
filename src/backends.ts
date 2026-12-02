import { Auth } from './auth.ts'
import { Bridge, sendViaBridge } from './bridge.ts'
import type { Config } from './config.ts'
import { Graph } from './graph.ts'
import type { Backend } from './mcp.ts'
import type { Store, TeamsEvent } from './store.ts'
import { SyncEngine } from './sync.ts'

export function graphBackend(cfg: Config, store: Store): Backend & { engine(): SyncEngine } {
  let engine: SyncEngine | undefined
  const listeners: ((ev: TeamsEvent) => void)[] = []
  // Built lazily so the MCP server still starts (and reports a clear error) without a clientId.
  const get = () => {
    if (!engine) {
      engine = new SyncEngine(cfg, new Graph(new Auth(cfg), cfg.graphBase), store)
      for (const fn of listeners) engine.onEvent(fn)
    }
    return engine
  }
  return {
    engine: get,
    start: (signal, log) => get().run(signal, log),
    onEvent: fn => { listeners.push(fn); engine?.onEvent(fn) },
    async send(chatId, text) {
      const m = await get().send(chatId, text)
      return `sent message_id=${m.id}${m.webUrl ? ` ${m.webUrl}` : ''}`
    },
    syncNow: () => get().pollOnce(),
  }
}

export function browserBackend(cfg: Config, store: Store): Backend & { bridge: Bridge } {
  const bridge = new Bridge(cfg, store)
  return {
    bridge,
    async start(signal, log) {
      const port = await bridge.listen()
      log(`bridge listening on 127.0.0.1:${port}; waiting for the Teams tab`)
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      bridge.close()
    },
    onEvent: fn => bridge.onEvent(fn),
    async send(chatId, text, leader) {
      const r = leader ? await bridge.send(chatId, text) : await sendViaBridge(cfg, chatId, text)
      if (!r.ok) throw new Error(r.error ?? 'send failed')
      return 'sent (the Teams tab confirmed the message appeared in the chat)'
    },
  }
}
