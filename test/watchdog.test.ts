// Runs extension/background.js against a fake chrome API to check the watchdog's decisions.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import vm from 'node:vm'

type Tab = { id: number; windowId: number; active: boolean; discarded?: boolean; status?: string; autoDiscardable?: boolean; url: string }

function harness(opts: { tabs: Tab[]; view?: any; bridgeDown?: boolean; pong?: (id: number) => boolean | 'hang'; focused?: boolean; autoOpen?: boolean; notify?: string }) {
  const calls = { reload: [] as number[], create: [] as any[], update: [] as any[], watchdogBodies: [] as any[], selfReload: 0, notifySet: [] as any[] }
  let notify = opts.notify ?? 'allow'
  const stored: Record<string, any> = {}
  let onAlarm: ((a: any) => void) | undefined
  let onInstalled: ((d: any) => void) | undefined
  const listeners: any[] = []
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '0.4.0' }),
      reload: () => { calls.selfReload++ },
      onMessage: { addListener: (f: any) => listeners.push(f) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: (f: any) => { onInstalled = f } },
    },
    storage: { local: {
      get: async () => ({ token: 't', port: 8790, ...(opts.autoOpen === undefined ? {} : { autoOpen: opts.autoOpen }), ...stored }),
      set: async (o: any) => { Object.assign(stored, o) },
    } },
    alarms: { get: async () => ({ name: 'watchdog' }), create: () => {}, onAlarm: { addListener: (f: any) => { onAlarm = f } } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    tabs: {
      query: async () => opts.tabs,
      update: async (id: number, p: any) => { calls.update.push([id, p]); return opts.tabs.find(t => t.id === id) },
      reload: async (id: number) => { calls.reload.push(id) },
      create: async (p: any) => { calls.create.push(p) },
      sendMessage: (id: number) => {
        const r = opts.pong?.(id) ?? false
        if (r === 'hang') return new Promise(() => {})
        return r ? Promise.resolve({ pong: true }) : Promise.reject(new Error('Receiving end does not exist'))
      },
    },
    windows: { get: async () => ({ focused: opts.focused ?? false }), update: async () => {} },
    contentSettings: { notifications: { get: async () => ({ setting: notify }), set: async (d: any) => { calls.notifySet.push(d); notify = d.setting } } },
  }
  const fetch = async (url: string, init: any) => {
    if (opts.bridgeDown) throw new Error('ECONNREFUSED')
    if (url.endsWith('/watchdog')) calls.watchdogBodies.push(JSON.parse(init.body))
    return { ok: true, json: async () => opts.view ?? { tabAlive: false, pending: 0, urgent: false } }
  }
  const ctx = vm.createContext({ chrome, fetch, console: { info: () => {}, log: () => {} }, setTimeout, clearTimeout, URLSearchParams })
  vm.runInContext(readFileSync(join(import.meta.dirname, '..', 'extension', 'background.js'), 'utf8'), ctx)
  return {
    calls,
    message: (tabId: number) => listeners[0]({ type: 'sleep', ms: 0 }, { tab: { id: tabId } }, () => {}),
    alarm: async () => { onAlarm!({ name: 'watchdog' }); await sleep(3600) },
    installed: async (reason: string) => { await onInstalled!({ reason }); await sleep(10) },
  }
}

const teams = (id: number, extra: Partial<Tab> = {}): Tab => ({ id, windowId: 1, active: false, url: 'https://teams.live.com/v2/', ...extra })

test('reloads a Teams tab whose content script no longer answers, and pins it against discarding', async () => {
  const h = harness({ tabs: [teams(1)], pong: () => false })
  await h.alarm()
  assert.deepEqual(h.calls.reload, [1])
  assert.equal(JSON.stringify(h.calls.update[0]), JSON.stringify([1, { autoDiscardable: false }]))
})

test('leaves a healthy tab alone (answers the ping, or talked recently)', async () => {
  const h = harness({ tabs: [teams(1)], pong: () => true })
  await h.alarm()
  assert.deepEqual(h.calls.reload, [])
  const h2 = harness({ tabs: [teams(2)], pong: () => false, view: { tabAlive: true, urgent: false } })
  h2.message(2) // recent contact from the tab
  await h2.alarm()
  assert.deepEqual(h2.calls.reload, [])
})

test('reloads a frozen tab whose ping never returns, and a discarded tab without pinging', async () => {
  const h = harness({ tabs: [teams(1), teams(2, { discarded: true })], pong: () => 'hang' })
  await h.alarm()
  assert.deepEqual(h.calls.reload.sort(), [1, 2])
})

test('does not reload the tab the user is using unless recovery is urgent', async () => {
  const h = harness({ tabs: [teams(1, { active: true })], focused: true, pong: () => false })
  h.message(1)
  await sleep(10)
  // contact is recent but the bridge says no tab is alive and nothing is urgent: wait
  await h.alarm()
  assert.deepEqual(h.calls.reload, [])
  const urgent = harness({ tabs: [teams(1, { active: true })], focused: true, pong: () => false, view: { tabAlive: false, urgent: true } })
  urgent.message(1)
  await urgent.alarm()
  assert.deepEqual(urgent.calls.reload, [1])
})

test('opens a pinned background Teams tab when none is open, unless disabled', async () => {
  const h = harness({ tabs: [] })
  await h.alarm()
  assert.equal(JSON.stringify(h.calls.create), JSON.stringify([{ url: 'https://teams.live.com/v2/', active: false, pinned: true }]))
  const off = harness({ tabs: [], autoOpen: false })
  await off.alarm()
  assert.deepEqual(off.calls.create, [])
  const urgent = harness({ tabs: [], autoOpen: false, view: { tabAlive: false, urgent: true } })
  await urgent.alarm()
  assert.equal(urgent.calls.create.length, 1)
})

test('does nothing without a bridge, and reloads Teams tabs after an extension update', async () => {
  const h = harness({ tabs: [teams(1)], bridgeDown: true, pong: () => false })
  await h.alarm()
  assert.deepEqual(h.calls.reload, [])
  const u = harness({ tabs: [teams(1), teams(2)] })
  await u.installed('update')
  assert.deepEqual(u.calls.reload, [1, 2])
})

test('reloads itself once when a newer extension is on disk', async () => {
  const h = harness({ tabs: [teams(1)], pong: () => true, view: { tabAlive: true, urgent: false, extensionOnDisk: '0.4.1' } })
  await h.alarm()
  assert.equal(h.calls.selfReload, 1)
  await h.alarm() // same version still on disk after the reload: loaded from elsewhere, do not loop
  assert.equal(h.calls.selfReload, 1)
  const same = harness({ tabs: [teams(1)], pong: () => true, view: { tabAlive: true, urgent: false, extensionOnDisk: '0.4.0' } })
  await same.alarm()
  assert.equal(same.calls.selfReload, 0)
})

test('allows notifications for teams.live.com once and reloads Teams tabs so Chrome stops freezing them', async () => {
  const h = harness({ tabs: [teams(1)], pong: () => true, notify: 'ask', view: { tabAlive: true, urgent: false } })
  await h.alarm()
  assert.equal(JSON.stringify(h.calls.notifySet), JSON.stringify([{ primaryPattern: 'https://teams.live.com/*', setting: 'allow' }]))
  assert.deepEqual(h.calls.reload, [1])
  await h.alarm() // already allowed: nothing more
  assert.equal(h.calls.notifySet.length, 1)
  assert.deepEqual(h.calls.reload, [1])
})
