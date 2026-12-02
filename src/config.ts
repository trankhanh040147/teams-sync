import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ChatFilter = 'all' | string[]

export type Config = {
  home: string
  // 'browser' = Chrome extension on teams.live.com (personal accounts); 'graph' = Microsoft Graph (work accounts)
  mode: 'browser' | 'graph'
  bridgePort: number
  clientId: string
  tenantId: string
  dataDir: string
  graphBase: string
  pollSeconds: number
  backfill: number
  // chat ids to sync; 'all' = every chat that shows activity
  watchChats: ChatFilter
  // chat ids whose inbound messages are pushed into the Claude session
  notifyChats: ChatFilter
  // optional sender allowlist (Entra user id or email); empty = any sender in notifyChats
  notifySenders: string[]
}

export function loadConfig(): Config {
  const home = process.env.TEAMS_SYNC_HOME ?? join(homedir(), '.teams-sync')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const file = join(home, 'config.json')
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  return {
    home,
    mode: process.env.TEAMS_SYNC_MODE ?? raw.mode ?? 'browser',
    bridgePort: Number(process.env.TEAMS_SYNC_BRIDGE_PORT ?? raw.bridgePort ?? 8790),
    clientId: process.env.TEAMS_SYNC_CLIENT_ID ?? raw.clientId ?? '',
    tenantId: process.env.TEAMS_SYNC_TENANT_ID ?? raw.tenantId ?? 'organizations',
    dataDir: process.env.TEAMS_SYNC_DATA_DIR ?? raw.dataDir ?? join(home, 'data'),
    graphBase: process.env.TEAMS_SYNC_GRAPH_BASE ?? raw.graphBase ?? 'https://graph.microsoft.com/v1.0',
    pollSeconds: Number(raw.pollSeconds ?? 5),
    backfill: Number(raw.backfill ?? 30),
    watchChats: raw.watchChats ?? 'all',
    notifyChats: raw.notifyChats ?? 'all',
    notifySenders: (raw.notifySenders ?? []).map((s: string) => s.toLowerCase()),
  }
}

export function matches(filter: ChatFilter, id: string): boolean {
  return filter === 'all' || filter.includes(id)
}
