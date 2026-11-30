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
  // An out-of-range confidence is UNAVAILABLE (`null`), not clamped: clamping would turn a nonsense score into a plausible one that the host
  // then accepts a write on. A real probability is kept exactly.
  assert.equal(bounds({ confidence: -5 }).confidence, null, 'a negative confidence is unavailable')
  assert.equal(bounds({ confidence: 1e9 }).confidence, null, 'a confidence above 1 is unavailable')
  assert.equal(bounds({ confidence: NaN }).confidence, null, 'a non-finite confidence is unavailable')
  assert.equal(bounds({ confidence: 0.42 }).confidence, 0.42, 'a real confidence is kept')
  assert.equal(bounds({ confidence: 1 }).confidence, 1)
  assert.equal(bounds({ confidence: 0 }).confidence, 0, 'zero is a real confidence, not "absent"')
  assert.equal(bounds({ confidence: null }).confidence, null, 'a missing confidence stays absent')
  assert.equal(bounds({ original_tokens: -1e9 }).originalTokens, 0)
  assert.equal(bounds({ kept_tokens: -1 }).keptTokens, 0)
  assert.equal(bounds({ tokens_saved_pct: -500 }).tokensSavedPct, -100)
  assert.equal(bounds({ tokens_saved_pct: 500 }).tokensSavedPct, 100)
  assert.equal(bounds({ fact_lines_dropped: -1e9 }).factLinesDropped, 0)
  assert.equal(bounds({ fact_lines_dropped: 3.7 }).factLinesDropped, 3)
})

// The host acts on `decision.accept` alone and reads no confidence itself (an architecture test enforces that). A decision that claims
// `accept` while its reason is a confidence failure is a contradiction: it must become an explicit DECLINE, not be dropped. Dropping it would
// send the reply through the legacy rule (the fallback for a worker with NO verdict), and a high enough score there would write the extract.
test('a decision that accepts while reporting a confidence failure becomes an explicit decline', () => {
  const contradiction = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false, decision: { accept: true, reason: 'low_confidence', basis: '' } })!
  assert.deepEqual(contradiction.decision, { accept: false, reason: 'low_confidence', basis: '' }, 'an explicit decline, not a missing verdict')
  const normal = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false, decision: { accept: true, reason: 'ok', basis: '' } })!
  assert.deepEqual(normal.decision, { accept: true, reason: 'ok', basis: '' }, 'a consistent decision is kept')
  const declining = fromWireResult({ text: 'x', confidence: 0.1, fail_open: false, sanitized: false, decision: { accept: false, reason: 'low_confidence', basis: '' } })!
  assert.equal(declining.decision?.accept, false, 'a consistent decline is kept')
  // A reply with NO decision still has none, so the legacy fallback still runs for an older worker.
  const none = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false })!
  assert.equal(none.decision, undefined, 'a missing verdict stays missing')
// A lone surrogate is valid UTF-16 but not valid Unicode, and every UTF-8 encode (the HTTP body, a log write) turns it into U+FFFD, so the
// bytes the model receives differ from what the host built. A worker reply is repaired at the boundary.
test('a lone surrogate in a worker reply is repaired before it reaches the session', () => {
  const result = fromWireResult({ text: 'a lone \ud800 here', fail_open: false, sanitized: false, confidence: 1, dropped: [['log', 3, 'line \udc00 x']], decision: { accept: true, reason: 'ok' } })!
  assert.equal(result.text.isWellFormed(), true, 'the extract text is well-formed')
  assert.equal(Buffer.from(result.text, 'utf8').toString('utf8'), result.text, 'a UTF-8 encode changes nothing')
  assert.match(result.text, /a lone . here/)
  assert.equal(result.dropped[0]!.where.isWellFormed(), true, 'the dropped locator is well-formed too')
  assert.equal(result.dropped[0]!.category.isWellFormed(), true)
  // A well-formed reply is untouched, byte for byte.
  const clean = fromWireResult({ text: 'emoji \u{1f600} and text', fail_open: false, sanitized: false })!
  assert.equal(clean.text, 'emoji \u{1f600} and text')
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
      assert.deepEqual(request, { argv: ['/python', '-I', '-B', '-S', '/vendor/run_worker.py'], cwd: '/work', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }, graceMs: 2000, signal: abort.signal })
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
