import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PublicClientApplication, type ICachePlugin } from '@azure/msal-node'
import type { Config } from './config.ts'

export const SCOPES = ['User.Read', 'Chat.Read', 'ChatMessage.Send']

function fileCache(file: string): ICachePlugin {
  return {
    async beforeCacheAccess(ctx) {
      if (existsSync(file)) ctx.tokenCache.deserialize(readFileSync(file, 'utf8'))
    },
    async afterCacheAccess(ctx) {
      if (ctx.cacheHasChanged) writeFileSync(file, ctx.tokenCache.serialize(), { mode: 0o600 })
    },
  }
}

export class Auth {
  #pca: PublicClientApplication | undefined
  // For tests or a token copied from Graph Explorer; skips MSAL entirely.
  #staticToken = process.env.TEAMS_SYNC_ACCESS_TOKEN

  constructor(cfg: Config) {
    if (this.#staticToken) return
    if (!cfg.clientId) {
      throw new Error(`Missing clientId. Set it in ${join(cfg.home, 'config.json')} or TEAMS_SYNC_CLIENT_ID (see README).`)
    }
    this.#pca = new PublicClientApplication({
      auth: { clientId: cfg.clientId, authority: `https://login.microsoftonline.com/${cfg.tenantId}` },
      cache: { cachePlugin: fileCache(join(cfg.home, 'msal-cache.json')) },
    })
  }

  async login(): Promise<string> {
    if (!this.#pca) return 'static token'
    const res = await this.#pca.acquireTokenByDeviceCode({
      scopes: SCOPES,
      deviceCodeCallback: r => console.error(r.message),
    })
    if (!res) throw new Error('Device code login returned no token')
    return res.account?.username ?? 'unknown'
  }

  async logout(): Promise<void> {
    if (!this.#pca) return
    const cache = this.#pca.getTokenCache()
    for (const a of await cache.getAllAccounts()) await cache.removeAccount(a)
  }

  async token(): Promise<string> {
    if (this.#staticToken) return this.#staticToken
    const pca = this.#pca!
    const [account] = await pca.getTokenCache().getAllAccounts()
    if (!account) throw new Error('Not logged in. Run: teams-sync login')
    const res = await pca.acquireTokenSilent({ account, scopes: SCOPES })
    return res.accessToken
  }
}
