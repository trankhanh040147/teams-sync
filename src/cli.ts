#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Auth } from './auth.ts'
import { browserBackend, graphBackend } from './backends.ts'
import { Bridge, bridgeToken, commandViaBridge } from './bridge.ts'
import { loadConfig } from './config.ts'
import { Graph } from './graph.ts'
import { runMcp } from './mcp.ts'
import { runSupervisor } from './supervisor.ts'
import { Store } from './store.ts'
import { acquireLock } from './sync.ts'

const USAGE = `teams-sync <command>      (mode from ~/.teams-sync/config.json: "browser" default, or "graph")

  mcp                    MCP server over stdio (Claude Code, Claude Desktop); reloads itself when the code changes
  sync                   Mirror chats without an MCP client, until Ctrl+C
                           browser mode: runs the local bridge the Chrome extension talks to
                           graph mode:   polls Microsoft Graph ("sync --once" for a single pass)
  send <chatId> <text...>
  token                  Print the bridge token for the extension options (browser mode)
  status                 Bridge / extension health (browser mode)
  rebuild                Regenerate every messages.md from messages.jsonl
  install-desktop [--config <path>]
                         Register the MCP server in Claude Desktop's config (backup kept)

  graph mode only:
  login | logout | whoami | chats`

const CLI_PATH = resolve(fileURLToPath(import.meta.url))

function desktopConfigPath(): string {
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json')
}

export function installDesktop(file: string): { file: string; backup?: string; entry: unknown } {
  const entry = { command: process.execPath, args: [CLI_PATH, 'mcp'] }
  let config: any = {}
  let backup: string | undefined
  if (existsSync(file)) {
    config = JSON.parse(readFileSync(file, 'utf8') || '{}')
    backup = `${file}.bak-${Date.now()}`
    copyFileSync(file, backup)
  } else {
    mkdirSync(dirname(file), { recursive: true })
  }
  config.mcpServers = { ...(config.mcpServers ?? {}), teams: entry }
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  return { file, backup, entry }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const cfg = loadConfig()
  if (!cmd || cmd === 'help' || cmd === '--help') return console.log(USAGE)
  const browser = cfg.mode === 'browser'

  switch (cmd) {
    case 'token':
      return console.log(bridgeToken(cfg))
    case 'install-desktop': {
      const i = rest.indexOf('--config')
      const r = installDesktop(i >= 0 ? rest[i + 1]! : desktopConfigPath())
      console.log(`Added "teams" to ${r.file}${r.backup ? ` (backup: ${r.backup})` : ''}\n${JSON.stringify(r.entry, null, 2)}\nRestart Claude Desktop to load it.`)
      return
    }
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
  }

  const store = new Store(cfg.dataDir)
  switch (cmd) {
    case 'rebuild':
      return console.log(`Rendered ${store.rebuild()} chat file(s) in ${cfg.dataDir}`)
    case 'status': {
      const lines = await browserBackend(cfg, store).status(false)
      return console.log(lines.join('\n'))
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
      backend.onEvent(ev => {
        const who = ev.msg ? (ev.msg.fromMe ? 'me' : ev.msg.sender) : 'sidebar'
        const body = ev.msg?.text ?? ev.preview ?? ''
        console.log(`${ev.change.padEnd(7)} [${ev.chatName}] ${who}: ${body.split('\n')[0]!.slice(0, 120)}`)
      })
      return backend.start(ac.signal, s => console.error(s))
    }
    case 'send': {
      const [chatId, ...words] = rest
      if (!chatId || !words.length) throw new Error('usage: teams-sync send <chatId> <text...>')
      if (browser) {
        const r = await commandViaBridge(cfg, 'send', chatId, { text: words.join(' '), images: Bridge.loadFiles([]) })
        if (!r.ok) throw new Error(r.error)
        return console.log('sent')
      }
      const msg = await graphBackend(cfg, store).engine().send(chatId, words.join(' '))
      return console.log(`sent ${msg.id}`)
    }
    case 'mcp':
      // Supervisor: reloads the server when its code changes, without restarting Claude.
      if (process.env.TEAMS_SYNC_NO_SUPERVISOR !== '1') return runSupervisor()
      return runMcp(cfg, store, browser ? browserBackend(cfg, store) : graphBackend(cfg, store))
    case 'mcp-worker':
      return runMcp(cfg, store, browser ? browserBackend(cfg, store) : graphBackend(cfg, store))
    default:
      console.error(USAGE)
      process.exitCode = 2
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(CLI_PATH)) {
  main().catch(err => {
    console.error(`error: ${err.message}`)
    process.exit(1)
  })
}
