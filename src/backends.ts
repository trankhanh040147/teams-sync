import { Auth } from './auth.ts'
import { Bridge, bridgeRequest, commandViaBridge, type CommandKind, type CommandResult } from './bridge.ts'
import type { Config } from './config.ts'
import { Graph } from './graph.ts'
import type { Backend } from './mcp.ts'
import type { Store, TeamsEvent } from './store.ts'
import { SyncEngine } from './sync.ts'

const ago = (t: number) => (t ? `${Math.round((Date.now() - t) / 1000)}s ago` : 'never')

export function graphBackend(cfg: Config, store: Store): Backend & { engine(): SyncEngine } {
  let engine: SyncEngine | undefined
  let lastError = ''
  let lastOk = 0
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
    mode: 'graph',
    engine: get,
    start: (signal, log) => get().run(signal, s => {
      if (s.startsWith('sync error')) lastError = s
      else lastOk = Date.now()
      log(s)
    }),
    onEvent: fn => { listeners.push(fn); engine?.onEvent(fn) },
    async send(chatId, text, opts) {
      if (opts.replyTo || opts.images?.length) throw new Error('reply_to and image_paths are only supported in browser mode')
      const m = await get().send(chatId, text)
      return `sent message_id=${m.id}`
    },
    async status() {
      return [`poll every ${cfg.pollSeconds}s · last change ${ago(lastOk)}`, lastError ? `last error: ${lastError}` : 'no errors']
    },
    syncNow: () => get().pollOnce(),
  }
}

export function browserBackend(cfg: Config, store: Store): Backend & { bridge: Bridge } {
  const bridge = new Bridge(cfg, store)
  const run = (kind: CommandKind, chatId: string, payload: any, leader: boolean): Promise<CommandResult> =>
    leader ? bridge.command(kind, chatId, payload) : commandViaBridge(cfg, kind, chatId, payload)
  return {
    mode: 'browser',
    bridge,
    async start(signal, log) {
      const port = await bridge.listen()
      log(`bridge listening on 127.0.0.1:${port}; waiting for the Teams tab`)
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      bridge.close()
    },
    onEvent: fn => bridge.onEvent(fn),
    async send(chatId, text, opts, leader) {
      const images = Bridge.loadFiles(opts.images)
      const r = await run('send', chatId, { text, segments: opts.segments, replyTo: opts.replyTo, images }, leader)
      if (!r.ok) throw new Error(r.error ?? 'send failed')
      return 'sent (the Teams tab confirmed the message appeared in the chat)'
    },
    async want(leader) {
      if (leader) bridge.want()
      else await bridgeRequest(cfg, '/want', {}, 0).catch(() => {})
    },
    // A note for read results when the mirror may be behind because no Teams tab is connected.
    async staleNote(leader) {
      let s: ReturnType<Bridge['statusReport']>
      try { s = leader ? bridge.statusReport() : await bridgeRequest(cfg, '/status', undefined, 2000) } catch { return 'Note: the teams-sync bridge is not reachable, so these messages may be out of date.' }
      if (s.waiting || (s.lastPoll && s.now - s.lastPoll < 60_000)) return undefined
      const since = s.lastIngest ? `since ${Math.round((s.now - s.lastIngest) / 60000)} min ago` : 'yet'
      return s.lastWatchdog && s.now - s.lastWatchdog < 90_000
        ? `Note: no Teams tab is connected (no update ${since}), so newer messages may be missing. The extension's watchdog is reloading or reopening the Teams tab now; read again in about a minute instead of asking the user to reload.`
        : `Note: no Teams tab is connected (no update ${since}), so newer messages may be missing. Chrome may be closed, or the extension is older than 0.3: open Chrome with a teams.live.com tab.`
    },
    open: (chatId, leader) => run('open', chatId, {}, leader),
    history: (chatId, opts, leader) => run('history', chatId, opts, leader),
    async status(leader) {
      let s: ReturnType<Bridge['statusReport']>
      try {
        s = leader ? bridge.statusReport() : await bridgeRequest(cfg, '/status', undefined, 5000)
      } catch (err) {
        return [`bridge: NOT reachable on 127.0.0.1:${cfg.bridgePort} (${(err as Error).message})`, 'fix: start an MCP client with the teams server (Claude Code / Claude Desktop) or run `teams-sync sync`.']
      }
      const out = [
        `bridge: listening on 127.0.0.1:${cfg.bridgePort} · up ${Math.round((s.now - s.startedAt) / 60000)} min · pending commands ${s.pending} · code ${s.codeVersion ?? 'older than 0.3.3'}${s.extVersion ? ` · extension ${s.extVersion}` : ''}`,
        `extension: ${s.waiting ? `connected (${s.waiting} tab${s.waiting > 1 ? 's' : ''} waiting for commands)` : `last poll ${ago(s.lastPoll)}`} · last snapshot ${ago(s.lastIngest)}`,
      ]
      const tabs = s.tabs ?? []
      const shown = tabs.filter(t => t.visible).length
      if (tabs.length) out.push(`Teams tabs: ${tabs.length} (${shown} in front) · commands go to the tab in front, else to a background one`)
      const d = s.diag
      if (d) {
        const open = d.openChatId ? store.chat(d.openChatId)?.name ?? d.openChatId : 'none'
        out.push(`Teams tab: open chat "${open}" · ${d.messagesOnScreen ?? 0} messages on screen · extension ${d.version ?? '?'}`)
        out.push(d.store ? 'mirror: all chats from Teams\' local store (no need to open them)' : 'mirror: only the chat open in the Teams tab (local store not readable)')
      }
      const w = s.watchdog
      const watchdogUp = !!s.lastWatchdog && s.now - s.lastWatchdog < 90_000
      out.push(watchdogUp
        ? `watchdog: checked ${ago(s.lastWatchdog)} · ${w?.tabs ?? 0} Teams tab(s)${w?.lastAction ? ` · last action: ${w.lastAction} (${ago(w.lastActionAt ?? 0)})` : ''}`
        : 'watchdog: not reporting (Chrome closed, extension older than 0.3, or token not set)')
      for (const t of w?.tabState ?? []) {
        out.push(`  Teams tab state: ${t.frozen ? 'FROZEN by Chrome' : 'running'}${t.discarded ? ', discarded' : ''}${t.active ? ', active in its window' : ', background tab'}, ${t.status}${t.contactAgo != null ? `, last contact ${t.contactAgo}s ago` : ''}`)
      }
      const warn: string[] = []
      // The process that owns the bridge keeps the code it started with until its Claude app/session restarts.
      if (!s.codeVersion || (s.diskVersion && s.codeVersion !== s.diskVersion)) {
        warn.push(`The teams-sync MCP server that owns the bridge runs old code (${s.codeVersion ?? '< 0.3.3'}; installed: ${s.diskVersion ?? 'newer'}). Restart the Claude app or session that started it (Claude Desktop: quit and reopen).`)
      }
      if (s.extVersion && s.codeVersion && s.extVersion.split('.').slice(0, 2).join('.') !== s.codeVersion.split('.').slice(0, 2).join('.')) {
        warn.push(`Extension ${s.extVersion} and server ${s.codeVersion} differ. Reload the extension in chrome://extensions (and restart Claude if the server is the older one).`)
      }
      if (!s.waiting && (!s.lastPoll || s.now - s.lastPoll > 60_000)) {
        warn.push(watchdogUp
          ? 'No Teams tab is connected right now. The extension watchdog reloads a stuck tab or opens one automatically within about a minute; check again before asking the user to do anything.'
          : 'No Teams tab is connected and the extension watchdog is not reporting. Open Chrome with the teams-sync extension (0.3+) enabled and check the token in the extension options.')
      }
      if (tabs.length > 1) warn.push(`${tabs.length} Teams tabs are open. Each one mirrors what it shows; close the extra ones so status and commands refer to one tab.`)
      for (const p of d?.problems ?? []) {
        if (/notifications are not allowed/.test(p)) warn.push(`Chrome freezes the Teams tab in the background (JavaScript stops: no sync, no sending) unless teams.live.com may show notifications. Extension 0.5.7+ allows it by itself (current: ${d?.notify ?? '?'}); otherwise: icon left of the address → Notifications → Allow. Until then the extension reloads a frozen tab, which adds delays.`)
        else if (/page hook not answering/.test(p)) warn.push(`Teams page: ${p}.`)
        else warn.push(`Teams page: ${p}. The Teams web UI may have changed; update extension/selectors.js.`)
      }
      out.push(warn.length ? `warnings:\n- ${warn.join('\n- ')}` : 'warnings: none')
      return out
    },
  }
}
