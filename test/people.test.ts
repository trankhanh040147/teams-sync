import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseMentions, resolvePerson } from '../src/people.ts'
import { Store } from '../src/store.ts'

test('mention names resolve by word prefix before substring', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-people-'))
  try {
    const store = new Store(dir)
    store.ensureChat('c1', 'Ninja', 'chat')
    store.ensureChat('c2', 'Other', 'chat')
    const msg = (id: string, sender: string, senderId: string, time: string) => ({ id, sender, senderId, fromMe: false, text: 'x', time })
    store.record('c1', msg('1', 'Ha Danh Son', '8:orgid:ha', '2026-12-04T01:00:00Z'))
    store.record('c1', msg('2', 'Khánh Trần', '8:live:khanh', '2026-12-04T01:01:00Z'))
    store.record('c1', msg('3', 'Khánh Trần Quang', '8:live:quang', '2026-12-04T01:02:00Z'))
    store.record('c2', msg('4', 'Hà Nguyễn', '8:live:hanguyen', '2026-12-04T01:03:00Z'))
    assert.equal(resolvePerson(store, 'c1', 'Hà').name, 'Ha Danh Son') // not "Khánh" (k-ha-nh), and chat first
    assert.equal(resolvePerson(store, 'c1', 'danh son').name, 'Ha Danh Son')
    assert.equal(resolvePerson(store, 'c1', 'Khánh Trần').name, 'Khánh Trần') // exact beats longer name
    assert.throws(() => resolvePerson(store, 'c1', 'Khánh'), /matches several people/)
    assert.equal(resolvePerson(store, 'c2', 'Hà').name, 'Hà Nguyễn')
    assert.throws(() => resolvePerson(store, 'c1', 'Zed'), /not someone teams-sync has seen/)
    const r = parseMentions(store, 'c1', 'ê @[Hà] xem giúp @[quang]')
    assert.equal(r.plain, 'ê @Ha Danh Son xem giúp @Khánh Trần Quang')
    assert.deepEqual(r.segments.map(s => ('mention' in s ? s.mention.mri : s.text)), ['ê ', '8:orgid:ha', ' xem giúp ', '8:live:quang'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
