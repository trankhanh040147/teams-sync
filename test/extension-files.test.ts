// Chrome refuses to load an extension whose script contains a Unicode noncharacter (e.g. a literal
// U+FFFF written where '￿' was meant): "It isn't UTF-8 encoded. Could not load manifest."
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const DIR = join(import.meta.dirname, '..', 'extension')

test('every extension file is UTF-8 Chrome accepts, and the manifest lists files that exist', () => {
  for (const f of readdirSync(DIR)) {
    const raw = readFileSync(join(DIR, f))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    assert.doesNotMatch(text, /[￾￿﷐-﷯]/, `${f} contains a Unicode noncharacter`)
  }
  const manifest = JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8'))
  const files = [manifest.background.service_worker, manifest.options_page, ...manifest.content_scripts.flatMap((c: any) => c.js)]
  for (const f of files) assert.ok(readdirSync(DIR).includes(f), `manifest references missing ${f}`)
})
