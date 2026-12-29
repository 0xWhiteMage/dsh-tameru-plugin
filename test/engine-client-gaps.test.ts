import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { EngineClient, type WorkerProcess } from '../src/host/engine-client.ts'
import { harnessWorkerSpawn, LineSplitter } from '../src/host/process.ts'
import { readOriginal } from '../src/host/originals.ts'
import { shortenedText, type SessionLike } from '../src/host/shorten.ts'
import { fromWirePlan, fromWireResult, fromWireVersion, toWire } from '../src/shared/protocol.ts'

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
test('a decision that accepts while reporting any failure reason becomes an explicit decline', () => {
  for (const reason of ['fail_open', 'risk', 'lost_fingerprint', 'low_confidence', 'no_gain', 'sanitized', 'not_enough_tokens', 'negative_ev', 'malformed']) {
    const contradiction = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false, decision: { accept: true, reason, basis: '' } })!
    assert.deepEqual(contradiction.decision, { accept: false, reason, basis: '' }, `contradictory accept with ${reason} becomes an explicit decline`)
  }
  for (const reason of ['ok', 'screened']) {
    const accepted = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false, decision: { accept: true, reason, basis: '' } })!
    assert.deepEqual(accepted.decision, { accept: true, reason, basis: '' }, `consistent accept with ${reason} is kept`)
  }
  // A wire reply claiming accept: true while fail_open or sanitized is true (and not screened) is also a contradiction.
  const failOpenAccept = fromWireResult({ text: 'x', confidence: 0.9, fail_open: true, sanitized: false, decision: { accept: true, reason: 'ok', basis: '' } })!
  assert.deepEqual(failOpenAccept.decision, { accept: false, reason: 'fail_open', basis: '' })
  const sanitizedAccept = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: true, decision: { accept: true, reason: 'ok', basis: '' } })!
  assert.deepEqual(sanitizedAccept.decision, { accept: false, reason: 'sanitized', basis: '' })
  const screenedSanitized = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: true, screened: true, decision: { accept: true, reason: 'screened', basis: '' } })!
  assert.deepEqual(screenedSanitized.decision, { accept: true, reason: 'screened', basis: '' })
  const declining = fromWireResult({ text: 'x', confidence: 0.1, fail_open: false, sanitized: false, decision: { accept: false, reason: 'low_confidence', basis: '' } })!
  assert.equal(declining.decision?.accept, false, 'a consistent decline is kept')
  // A reply with NO decision still has none, so the legacy fallback still runs for an older worker.
  const none = fromWireResult({ text: 'x', confidence: 0.9, fail_open: false, sanitized: false })!
  assert.equal(none.decision, undefined, 'a missing verdict stays missing')
})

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

// End to end through the plugin's own readers: a repaired extract is written as a replacement, the persisted text and the model-visible text
// are identical and well-formed, and read-original still returns the original byte for byte.
test('a repaired extract reaches the session well-formed, and read-original still returns the original', () => {
  const originalText = 'ORIGINAL: build line\nERROR: build failed\n' + 'filler line\n'.repeat(50)
  const events: Array<{ seq: number; type: string; data: any; sourceEventSeqs?: number[] }> = []
  const nodes: number[] = []
  const append = (type: string, data: any, options?: { sourceEventSeqs?: number[]; surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number } }) => {
    const { sourceEventSeqs, surfaceOp } = options ?? {}
    const event = { seq: events.length, type, data, ...(sourceEventSeqs ? { sourceEventSeqs } : {}) }
    if (surfaceOp) {
      const start = nodes.indexOf(surfaceOp.startSeq)
      const end = nodes.indexOf(surfaceOp.endSeq)
      nodes.splice(start, end - start + 1, event.seq)
    } else if (data?.message) nodes.push(event.seq)
    events.push(event)
    return event
  }
  const session = {
    surface: { nodes, replaceGeneration: 0 },
    get seq() { return events.length },
    eventAt: (seq: number) => events[seq],
    deriveEventMessage: (event: any) => event.data?.message ?? null,
    append,
  } as unknown as SessionLike
  append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'Find the build error.' }] } })
  append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'build', name: 'bash', arguments: 'npm run build' }] } })
  const result = append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: originalText }], source: { kind: 'tool', name: 'bash', callId: 'build' } } })
  append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'I read the output.' }] } })
  // The worker hands back an extract with a lone surrogate; the wire reader repairs it.
  const repaired = fromWireResult({ text: 'extract with a lone \ud800 surrogate', fail_open: false, sanitized: false, confidence: 1, decision: { accept: true, reason: 'ok', basis: '' } })!
  assert.equal(repaired.text.isWellFormed(), true, 'the repaired extract is well-formed')
  // The replacement the plugin builds from it is well-formed, and a UTF-8 encode changes nothing.
  const newText = shortenedText(originalText, repaired.text, result.seq, [])
  assert.equal(newText.isWellFormed(), true)
  assert.equal(Buffer.from(newText, 'utf8').toString('utf8'), newText)
  const replacement = append('tool/result', { message: { ...result.data.message, content: [{ type: 'text', text: newText }] } },
    { surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq }, sourceEventSeqs: [result.seq, result.seq] })
  // What the model receives is exactly the persisted replacement, and it is well-formed too.
  const modelText = events[nodes.find(seq => seq === replacement.seq) ?? replacement.seq]!.data.message.content[0].text
  assert.equal(modelText, newText, 'the persisted replacement and the model-visible text are identical')
  assert.equal(modelText.isWellFormed(), true, 'the model-visible text is well-formed')
  // read-original still returns the ORIGINAL text, byte for byte.
  const read = readOriginal(session, result.seq, 0, 10_000)
  assert.equal(read.ok, true)
  assert.ok(read.ok && read.text === originalText, 'read-original returns the original')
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

test('malformed or unrecognized wire decisions fail closed instead of falling back to legacy acceptance', () => {
  for (const bad of [
    null,
    'ok',
    42,
    {},
    { accept: true, reason: 'future_accept_reason' },
    { accept: false, reason: 'future_decline_reason' },
    { accept: 'yes', reason: 'ok' },
  ]) {
    const parsed = fromWireResult({ text: 'x', confidence: 0.99, fail_open: false, sanitized: false, decision: bad })!
    assert.deepEqual(parsed.decision, { accept: false, reason: 'malformed', basis: '' }, `bad decision ${JSON.stringify(bad)} must fail closed`)
  }
})

test('fromWireVersion requires integer protocol and non-negative integer result_schema', () => {
  assert.equal(fromWireVersion({ engine_version: '1.10.0', protocol: Number.NaN }), undefined)
  assert.equal(fromWireVersion({ engine_version: '1.10.0', protocol: 2.5 }), undefined)
  assert.equal(fromWireVersion({ engine_version: '1.10.0', protocol: Infinity }), undefined)
  const badSchema = fromWireVersion({ engine_version: '1.10.0', protocol: 3, result_schema: -1 })!
  assert.equal(badSchema.resultSchema, undefined)
  const floatSchema = fromWireVersion({ engine_version: '1.10.0', protocol: 3, result_schema: 1.5 })!
  assert.equal(floatSchema.resultSchema, undefined)
  const good = fromWireVersion({ engine_version: '1.10.0', protocol: 3, result_schema: 2 })!
  assert.equal(good.resultSchema, 2)
})

test('fromWirePlan rejects unknown actions and duplicate item ids', () => {
  const validAction = { id: '3:100', event: 't', action: 'extract', reason: 'ok', p_hat: 0.9, V: 1, L: 0 }
  assert.ok(fromWirePlan({ acted: true, gate: 'ok', actions: [validAction] }))
  assert.equal(fromWirePlan({ acted: true, gate: 'ok', actions: [{ ...validAction, action: 'delete_all' }] }), undefined)
  assert.equal(fromWirePlan({ acted: true, gate: 'ok', actions: [validAction, { ...validAction, action: 'stub' }] }), undefined)
})

test('repeated bad JSON frames trip the circuit breaker and reap the misbehaving worker', async () => {
  let killed = 0
  let onLine: (line: string) => void = () => {}
  const worker: WorkerProcess = {
    send() {
      queueMicrotask(() => {
        onLine('not json 1')
        onLine('not json 2')
        onLine('not json 3')
      })
    },
    onLine(l) { onLine = l },
    onExit() {},
    kill() { killed++ },
  }
  const client = new EngineClient(() => worker, { maxFailures: 3, timeoutMs: 5000, startupMs: 0 })
  const started = Date.now()
  assert.equal(await client.compress({ text: 'x', query: 'q' }), undefined)
  assert.equal(client.status().state, 'disabled')
  assert.equal(client.status().lastError, 'bad_reply')
  assert.equal(killed, 1, 'tripping the breaker on bad_reply must reap the running worker')
  assert.ok(Date.now() - started < 500, 'in-flight request must settle immediately once breaker reaps worker')
  await client.dispose()
})

test('circuit-breaker disablement reaps a still-running worker', async () => {
  let killed = 0
  let onLine: (line: string) => void = () => {}
  const worker: WorkerProcess = {
    send(line) {
      const req = JSON.parse(line)
      // Return a protocol version outside the supported range so probe() notes protocol_mismatch without dropping the worker itself
      queueMicrotask(() => onLine(JSON.stringify({ id: req.id, ok: true, result: { engine_version: '9.0.0', protocol: 99 } })))
    },
    onLine(l) { onLine = l },
    onExit() {},
    kill() { killed++ },
  }
  const client = new EngineClient(() => worker, { maxFailures: 1, timeoutMs: 5000, startupMs: 0 })
  assert.equal(await client.probe(), undefined)
  assert.equal(client.status().state, 'disabled')
  assert.equal(killed, 1, 'disabling the client must kill the running worker')
  await client.dispose()
})

test('EngineClient bounds its serial queue and fails open when full without tripping the breaker', async () => {
  let releaseFirst!: () => void
  let onLine: (line: string) => void = () => {}
  const worker: WorkerProcess = {
    send(line) {
      const req = JSON.parse(line)
      if (req.id === 1) {
        releaseFirst = () => onLine(JSON.stringify({ id: req.id, ok: true, result: { engine_version: '1.10.0', protocol: 3 } }))
      } else {
        queueMicrotask(() => onLine(JSON.stringify({ id: req.id, ok: true, result: { engine_version: '1.10.0', protocol: 3 } })))
      }
    },
    onLine(l) { onLine = l },
    onExit() {},
    kill() {},
  }
  const client = new EngineClient(() => worker, { maxQueue: 2, timeoutMs: 5000, startupMs: 0 })
  const first = client.probe()
  const second = client.probe()
  const overflow = await client.probe()
  assert.equal(overflow, undefined, 'request past maxQueue fails open immediately')
  assert.equal(client.status().lastError, 'queue_full')
  assert.notEqual(client.status().state, 'disabled', 'queue_full must not trip the circuit breaker')
  await new Promise(resolve => setImmediate(resolve))
  releaseFirst()
  assert.equal((await first)?.protocol, 3)
  assert.equal((await second)?.protocol, 3)
  // After draining, the queue accepts new requests again.
  assert.equal((await client.probe())?.protocol, 3)
  await client.dispose()
})
