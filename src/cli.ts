#!/usr/bin/env node
import { Auth } from './auth.ts'
import { browserBackend, graphBackend } from './backends.ts'
import { bridgeToken, sendViaBridge } from './bridge.ts'
import { loadConfig } from './config.ts'
import { Graph } from './graph.ts'
import { runMcp } from './mcp.ts'
import { Store } from './store.ts'
import { acquireLock } from './sync.ts'

const USAGE = `teams-sync <command>      (mode from ~/.teams-sync/config.json: "browser" default, or "graph")

  sync               Mirror chats to Markdown files until Ctrl+C
                       browser mode: runs the local bridge the Chrome extension talks to
                       graph mode:   polls Microsoft Graph ("sync --once" for a single pass)
  send <chatId> <text...>
  mcp                MCP server over stdio (tools + Claude Code channel)
  token              Print the bridge token to paste into the extension options (browser mode)

  graph mode only:
  login | logout | whoami | chats`

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const cfg = loadConfig()
  if (!cmd || cmd === 'help' || cmd === '--help') return console.log(USAGE)
  const store = new Store(cfg.dataDir)
  const browser = cfg.mode === 'browser'

  switch (cmd) {
    case 'token':
      return console.log(bridgeToken(cfg))
    case 'login':
      return console.log(`Signed in as ${await new Auth(cfg).login()}`)
    case 'logout':
      await new Auth(cfg).logout()
      return console.log('Signed out')
    case 'whoami': {
      const me = await new Graph(new Auth(cfg), cfg.graphBase).me()
      return console.log(`${me.displayName} <${me.mail ?? me.userPrincipalName}> id=${me.id}`)
    }
    case 'chats': {
      for (const c of await new Graph(new Auth(cfg), cfg.graphBase).recentChats()) {
        console.log(`${c.lastMessagePreview?.createdDateTime ?? c.lastUpdatedDateTime}  ${c.chatType.padEnd(9)}  ${c.id}  ${c.topic ?? ''}`)
      }
      return
    }
    case 'sync':
    case 'bridge': {
      if (!acquireLock(cfg.dataDir)) throw new Error(`Another teams-sync process is syncing ${cfg.dataDir}`)
      const backend = browser ? browserBackend(cfg, store) : graphBackend(cfg, store)
      if (!browser && rest.includes('--once')) return console.log(`synced ${await backend.syncNow!()} change(s) into ${cfg.dataDir}`)
      const ac = new AbortController()
      process.once('SIGINT', () => ac.abort())
      process.once('SIGTERM', () => ac.abort())
      console.error(`Writing into ${cfg.dataDir} (${cfg.mode} mode, Ctrl+C to stop)`)
      backend.onEvent(ev => console.log(`${ev.change.padEnd(7)} [${ev.chatName}] ${ev.sender}: ${ev.text.split('\n')[0]!.slice(0, 120)}`))
      return backend.start(ac.signal, s => console.error(s))
    }
    case 'send': {
      const [chatId, ...words] = rest
      if (!chatId || !words.length) throw new Error('usage: teams-sync send <chatId> <text...>')
      if (browser) {
        const r = await sendViaBridge(cfg, chatId, words.join(' '))
        if (!r.ok) throw new Error(r.error)
        return console.log('sent')
      }
      const msg = await graphBackend(cfg, store).engine().send(chatId, words.join(' '))
      return console.log(`sent ${msg.id}`)
    }
    case 'mcp':
      return runMcp(cfg, store, browser ? browserBackend(cfg, store) : graphBackend(cfg, store))
    default:
      console.error(USAGE)
      process.exitCode = 2
  }
}

main().catch(err => {
  console.error(`error: ${err.message}`)
  process.exit(1)
})
