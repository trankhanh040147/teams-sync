// Loads extension/page-hook.js as Chrome would (one script) and checks that every hook installs
// and that compose talks only through DOM attributes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

test('page-hook.js installs both hooks and answers ping and compose via attributes', () => {
  const attrs = new Map<string, string>()
  const listeners = new Map<string, (() => void)[]>()
  const documentElement = {
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => attrs.delete(k),
    hasAttribute: (k: string) => attrs.has(k),
  }
  const document = {
    documentElement,
    addEventListener: (t: string, f: () => void) => listeners.set(t, [...(listeners.get(t) ?? []), f]),
    dispatchEvent: (e: { type: string }) => { for (const f of listeners.get(e.type) ?? []) f(); return true },
    querySelector: () => null, // no editor in this fake page
  }
  class HTMLInputElement { click() {} }
  const window: any = {}
  const ctx = vm.createContext({ window, document, HTMLInputElement, JSON, String, Object })
  vm.runInContext(readFileSync(join(import.meta.dirname, '..', 'extension', 'page-hook.js'), 'utf8'), ctx)
  assert.equal(window.__teamsSyncPickHook, true)
  assert.equal(window.__teamsSyncComposeHook, true)

  document.dispatchEvent({ type: 'teams-sync-ping' })
  assert.equal(attrs.get('data-teams-sync-pong'), '1')

  attrs.set('data-teams-sync-compose', JSON.stringify({ id: 'x', segments: [{ text: 'hi' }] }))
  document.dispatchEvent({ type: 'teams-sync-compose' })
  assert.deepEqual(JSON.parse(attrs.get('data-teams-sync-compose-result')!), { id: 'x', ok: false, error: 'Teams editor not found' })
  assert.equal(attrs.has('data-teams-sync-compose'), false)

  // clear empties the editor through its API
  let data = 'draft'
  document.querySelector = (() => ({ ckeditorInstance: { setData: (v: string) => { data = v } } })) as any
  attrs.set('data-teams-sync-compose', JSON.stringify({ id: 'y', segments: [], clear: true }))
  document.dispatchEvent({ type: 'teams-sync-compose' })
  assert.deepEqual(JSON.parse(attrs.get('data-teams-sync-compose-result')!), { id: 'y', ok: true })
  assert.equal(data, '')
})
