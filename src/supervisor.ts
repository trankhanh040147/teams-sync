// `teams-sync mcp` runs this supervisor. Claude apps start an MCP server once and keep that process,
// so an update used to need a Claude restart. The supervisor owns the stdio connection to Claude and
// runs the real server (`mcp-worker`) as a child. When the code on disk changes it starts a new
// worker, replays the MCP handshake to it, switches over only after the new worker answered, and
// then stops the old one. A broken update keeps the old worker running.
import { spawn, type ChildProcess } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const SRC = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SRC, '..')
const CLI = join(SRC, 'cli.ts')
const CHECK_MS = Number(process.env.TEAMS_SYNC_RELOAD_CHECK_MS ?? 5000)
const HANDSHAKE_MS = 15_000
const log = (s: string) => console.error(`[teams-sync supervisor] ${s}`)

type Msg = { jsonrpc: '2.0'; id?: string | number; method?: string; params?: any; result?: any; error?: any }

// Newest modification time of the server code (src/*.ts and package.json).
export function codeStamp(): number {
  let newest = 0
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) visit(p)
      else if (name.endsWith('.ts')) newest = Math.max(newest, st.mtimeMs)
    }
  }
  try {
    visit(SRC)
    newest = Math.max(newest, statSync(join(ROOT, 'package.json')).mtimeMs)
  } catch {}
  return newest
}

class Worker {
  proc: ChildProcess
  #pending = new Map<string | number, (m: Msg) => void>()
  onMessage: (m: Msg) => void = () => {}
  exited: Promise<number | null>

  constructor() {
    this.proc = spawn(process.execPath, [CLI, 'mcp-worker'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
    this.exited = new Promise(resolve => this.proc.once('exit', code => resolve(code)))
    createInterface({ input: this.proc.stdout! }).on('line', line => {
      if (!line.trim()) return
      let m: Msg
      try { m = JSON.parse(line) } catch { return log(`worker wrote a non-JSON line: ${line.slice(0, 200)}`) }
      if (m.id !== undefined && !m.method && this.#pending.has(m.id)) {
        const cb = this.#pending.get(m.id)!
        this.#pending.delete(m.id)
        return cb(m)
      }
      this.onMessage(m)
    })
  }

  send(m: Msg): void {
    this.proc.stdin!.write(JSON.stringify(m) + '\n')
  }

  // Sends a request whose answer goes to the supervisor, not to Claude.
  request(m: Msg, ms: number): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.#pending.delete(m.id!); reject(new Error('worker did not answer')) }, ms)
      this.#pending.set(m.id!, r => { clearTimeout(t); resolve(r) })
      this.send(m)
    })
  }

  stop(): void {
    this.proc.stdin!.end()
    setTimeout(() => this.proc.kill('SIGTERM'), 3000).unref()
  }
}

export async function runSupervisor(): Promise<void> {
  const out = (m: Msg) => process.stdout.write(JSON.stringify(m) + '\n')
  let worker = new Worker()
  let initRequest: Msg | undefined // Claude's initialize request, replayed to new workers
  let initialized = false
  const inFlight = new Map<string | number, Msg>() // Claude's requests the current worker has not answered
  let stamp = codeStamp()
  let swapping = false
  let closing = false

  const attach = (w: Worker) => {
    w.onMessage = m => {
      if (w !== worker) return // a retired worker finishing up: its late answers are dropped
      if (m.id !== undefined && !m.method) inFlight.delete(m.id)
      out(m)
    }
    w.exited.then(code => {
      if (w !== worker || closing) return
      log(`worker exited (${code}); restarting`)
      // Answer what it was handling so Claude does not wait forever, then start a fresh one.
      for (const [id] of inFlight) out({ jsonrpc: '2.0', id, error: { code: -32603, message: 'teams-sync restarted while handling this call; retry it' } })
      inFlight.clear()
      setTimeout(() => swap('crash').catch(err => log(`restart failed: ${err.message}`)), 1000)
    })
  }
  attach(worker)

  async function swap(reason: string): Promise<void> {
    if (swapping || closing) return
    swapping = true
    const next = new Worker()
    try {
      if (initRequest) {
        const r = await next.request({ ...initRequest, id: `__supervisor_init_${Date.now()}` }, HANDSHAKE_MS)
        if (r.error) throw new Error(`initialize failed: ${r.error.message}`)
        if (initialized) next.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      }
      const old = worker
      worker = next
      attach(next)
      for (const [id] of inFlight) {
        out({ jsonrpc: '2.0', id, error: { code: -32603, message: 'teams-sync updated itself while handling this call; retry it' } })
      }
      inFlight.clear()
      old.stop()
      stamp = codeStamp()
      log(`switched to new code (${reason})`)
      if (initialized) out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    } catch (err) {
      log(`new code did not start (${(err as Error).message}); keeping the running version`)
      next.proc.kill('SIGKILL')
      stamp = codeStamp() // do not retry until the code changes again
    } finally {
      swapping = false
    }
  }

  createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return
    let m: Msg
    try { m = JSON.parse(line) } catch { return }
    if (m.method === 'initialize' && m.id !== undefined) initRequest = m
    if (m.method === 'notifications/initialized') initialized = true
    if (m.method && m.id !== undefined) inFlight.set(m.id, m)
    worker.send(m)
  })
  process.stdin.once('end', () => { closing = true; worker.stop() })

  const timer = setInterval(() => {
    if (swapping || codeStamp() <= stamp) return
    // Let an edit finish (several files), then switch.
    setTimeout(() => swap('code changed on disk').catch(err => log(`reload failed: ${err.message}`)), 1500)
    stamp = codeStamp()
  }, CHECK_MS)
  timer.unref()
  await new Promise(resolve => process.stdin.once('end', resolve))
}
