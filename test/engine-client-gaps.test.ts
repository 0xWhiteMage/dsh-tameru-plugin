import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { EngineClient, type WorkerProcess } from '../src/host/engine-client.ts'
import { harnessWorkerSpawn, LineSplitter } from '../src/host/process.ts'
import { fromWireResult, fromWireVersion, toWire } from '../src/shared/protocol.ts'

test('wire requests contain only the permitted fields with false and zero preserved', () => {
  assert.deepEqual(toWire(4, { text: '' }), { id: 4, op: 'compress', text: '', query: '' })
  assert.deepEqual(toWire(5, { text: '日本語😀', query: 'why', mode: 'precision', budgetRatio: 1, pinRecent: 0, minSavingsRatio: 0, deriveQuery: false, secret: 'not sent' } as any), {
    id: 5, op: 'compress', text: '日本語😀', query: 'why', mode: 'precision', budget_ratio: 1, pin_recent: 0, min_savings_ratio: 0, derive_query: false,
  })
})

test('wire result readers reject missing required fields and default optional metadata', () => {
  for (const value of [{}, { text: '' }, { text: 1, fail_open: true }, { text: '', fail_open: 1 }]) assert.equal(fromWireResult(value), undefined)
  assert.deepEqual(fromWireResult({ text: '', fail_open: true, original_tokens: NaN, kept_tokens: Infinity, tokens_saved_pct: '3', reasons: ['kept', null, 4], sanitized: 1 }), {
    text: '', failOpen: true, originalTokens: 0, keptTokens: 0, tokensSavedPct: 0, risk: null, confidence: null, contentType: 'text', reasons: ['kept'], sanitized: false, dropped: [],
  })
  assert.equal(fromWireVersion({ engine_version: '1.9.0' }), undefined)
  assert.equal(fromWireVersion({ engine_version: 1, protocol: 1 }), undefined)
  assert.deepEqual(fromWireVersion({ engine_version: '1.9.0', protocol: 1 }), { engineVersion: '1.9.0', protocol: 1, python: '', vendoredFrom: null, presets: [] })
})

// A compromised or buggy worker must not be able to push a number the host trusts into a write: an out-of-range confidence was accepted
// as-is, a negative token count could make a replacement look like a saving, and an out-of-range plan candidate made the engine reject the
// whole plan request (`bad_candidate`), silently disabling the pass.
test('every numeric field of a wire result is bounded, whatever the worker sends', () => {
  const bounds = (wire: Record<string, unknown>) => fromWireResult({ text: 'x', fail_open: false, sanitized: false, ...wire })!
  assert.equal(bounds({ confidence: -5 }).confidence, 0, 'a negative confidence clamps to 0')
  assert.equal(bounds({ confidence: 1e9 }).confidence, 1, 'a confidence above 1 clamps to 1')
  assert.equal(bounds({ confidence: 0.42 }).confidence, 0.42, 'a real confidence is kept')
  assert.equal(bounds({ confidence: null }).confidence, null, 'a missing confidence stays absent')
  assert.equal(bounds({ original_tokens: -1e9 }).originalTokens, 0)
  assert.equal(bounds({ kept_tokens: -1 }).keptTokens, 0)
  assert.equal(bounds({ tokens_saved_pct: -500 }).tokensSavedPct, -100)
  assert.equal(bounds({ tokens_saved_pct: 500 }).tokensSavedPct, 100)
  assert.equal(bounds({ fact_lines_dropped: -1e9 }).factLinesDropped, 0)
  assert.equal(bounds({ fact_lines_dropped: 3.7 }).factLinesDropped, 3)
})

test('line splitting preserves UTF-8 across every byte boundary and ignores empty CRLF lines', () => {
  const splitter = new LineSplitter()
  const lines: string[] = []
  for (const byte of new TextEncoder().encode('\n\r\n日本語😀\r\nsecond\nunfinished')) splitter.push(Uint8Array.of(byte), line => lines.push(line))
  assert.deepEqual(lines, ['日本語😀', 'second'])
  splitter.push('\n', line => lines.push(line))
  assert.deepEqual(lines, ['日本語😀', 'second', 'unfinished'])
})

for (const web of [false, true]) {
  test(`managed subprocess ${web ? 'Web' : 'Node'} stream uses isolation flags, frames requests and handles exit`, async () => {
    const node = new PassThrough()
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const stdout = web ? new ReadableStream<Uint8Array>({ start(value) { controller = value } }) : node
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    const writes: string[] = []
    let terminations = 0
    const abort = new AbortController()
    const worker = await harnessWorkerSpawn({ spawn(request) {
      assert.deepEqual(request, { argv: ['/python', '-I', '-B', '/vendor/run_worker.py'], cwd: '/work', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }, graceMs: 2000, signal: abort.signal })
      return { stdin: { write(chunk) { writes.push(chunk) } }, stdout, done, terminate() { terminations++; return Promise.reject(new Error('already dead')) } }
    } }, '/python', '/vendor/run_worker.py', '/work', abort.signal)()
    const lines: string[] = []
    worker.onLine(line => lines.push(line))
    let exits = 0
    worker.onExit(() => exits++)
    worker.send('{"op":"ping"}')
    assert.deepEqual(writes, ['{"op":"ping"}\n'])
    const bytes = new TextEncoder().encode('日本語😀\r\n')
    for (const chunk of [bytes.slice(0, 2), bytes.slice(2)]) {
      if (web) controller!.enqueue(chunk)
      else node.write(chunk)
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(lines, ['日本語😀'])
    if (web) controller!.close()
    else node.end()
    finish()
    await done
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(exits, 1)
    worker.onExit(() => exits++)
    assert.equal(exits, 2, 'a listener registered after exit is notified')
    worker.kill()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(terminations, 1)
  })
}

test('disposing during asynchronous startup reaps the worker and does not send queued requests', async () => {
  let started!: () => void
  const starting = new Promise<void>(resolve => { started = resolve })
  let supply!: (worker: WorkerProcess) => void
  const spawn = new Promise<WorkerProcess>(resolve => { supply = resolve })
  let killed = 0
  let sent = 0
  const client = new EngineClient(() => { started(); return spawn })
  const first = client.compress({ text: 'one' })
  const second = client.compress({ text: 'two' })
  await starting
  await client.dispose()
  supply({ send() { sent++ }, onLine() {}, onExit() {}, kill() { killed++ } })
  assert.deepEqual(await Promise.all([first, second]), [undefined, undefined])
  assert.equal(killed, 1)
  client.reset()
  assert.equal(await client.probe(), undefined)
  assert.equal(client.status().state, 'disabled')
  assert.equal(sent, 0, 'disposed worker must not receive requests')
})
