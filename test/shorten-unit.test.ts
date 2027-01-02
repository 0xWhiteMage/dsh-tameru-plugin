import assert from 'node:assert/strict'
import { test } from 'node:test'
import { KEPT_PREFIX, RESTORED_PREFIX, SHORTENED_PREFIX, STOCK_PRUNE_MARKER, hasSpillNotice, type Message, type SessionEvent } from '../src/host/messages.ts'
import { callLabel, isStockCut, isTameruReplacement, listItems, readOriginal } from '../src/host/originals.ts'
import { DEFAULT_SHORTEN, PRECOMPUTE_MAX, compactionOpen, findCandidates, readSurface, rememberExtract, shortenPass, type PassContext, type SessionLike } from '../src/host/shorten.ts'
import type { CompressRequest, CompressResult } from '../src/shared/protocol.ts'

type LogEvent = SessionEvent & { sourceEventSeqs?: number[] }
type AppendOptions = { sourceEventSeqs?: number[]; surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number } }

function log() {
  const events: LogEvent[] = []
  const nodes: number[] = []
  const session: SessionLike = {
    surface: { nodes, replaceGeneration: 0 },
    get seq() { return events.length },
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data.message ?? null,
    append(type: any, data?: unknown, options?: unknown): any {
      if (Array.isArray(type)) return type.map(([t, d, o]) => session.append(t, d, o))
      const { sourceEventSeqs, surfaceOp } = (options ?? {}) as AppendOptions
      const event = { seq: events.length, type, data: data as SessionEvent['data'], ...(sourceEventSeqs ? { sourceEventSeqs } : {}) }
      if (surfaceOp) {
        const start = nodes.indexOf(surfaceOp.startSeq)
        const end = nodes.indexOf(surfaceOp.endSeq)
        assert.ok(start >= 0 && end >= start)
        nodes.splice(start, end - start + 1, event.seq)
        session.surface.replaceGeneration++
      } else if (event.data.message) nodes.push(event.seq)
      events.push(event)
      return event
    },
  }
  return { session, events, nodes }
}

const tool = (text: string): Message => ({
  role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash', callId: 'build' },
})
const assistant = { role: 'assistant', content: [{ type: 'text', text: 'I read the output.' }] }
const output = 'build line\n'.repeat(200) + 'ERROR: build failed'
const extract: CompressResult = {
  text: 'ERROR: build failed', failOpen: false, sanitized: false, confidence: 0.9,
  originalTokens: 600, keptTokens: 10, tokensSavedPct: 98, risk: null, contentType: 'log', reasons: [],
}

function pass(compress: (request: CompressRequest) => Promise<CompressResult | undefined>) {
  const { session, events, nodes } = log()
  session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'Find the build error.' }] } })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'build', name: 'bash', arguments: 'npm run build' }] } })
  const result = session.append('tool/result', { message: tool(output) })
  session.append('assistant/message', { message: assistant })
  const estimateMessage = (message: Message) => Math.ceil(message.content.reduce((count, block) => count + (block.text?.length ?? 0), 0) / 4)
  const ctx: PassContext = {
    session,
    meter: {
      measure: () => ({ totalTokens: 1000, nodes: nodes.map(seq => ({ seq, tokens: 500, heuristicTokens: seq === result.seq ? 500 : 20 })) }),
      estimateMessage,
    },
    client: { compress } as PassContext['client'],
    header: {},
    activationTokens: 1000,
    options: { ...DEFAULT_SHORTEN, minResultChars: 1000, protectRecent: 0 },
    declined: new Set(),
  }
  return { ctx, events, result, nodes }
}

test('a precomputed extract keyed in code points is used for astral text', async () => {
  let inlineCalls = 0
  let backgroundCalls = 0
  const { ctx } = pass(async () => { inlineCalls++; return undefined })
  ctx.session.eventAt(2)!.data.message = tool(`😀${output}`)
  ctx.bgClient = { compress: async () => { backgroundCalls++; return extract } } as PassContext['bgClient']
  ctx.extractCache = new Map()
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied')
  assert.equal(backgroundCalls, 1)
  assert.equal(inlineCalls, 0, 'the inline worker is not asked again when the precompute key matches')
})

test('the precomputed extract cache is bounded to one background batch', () => {
  const cache = new Map<string, Promise<CompressResult | undefined>>()
  for (let i = 0; i < PRECOMPUTE_MAX + 3; i++) rememberExtract(cache, `item-${i}`, Promise.resolve(undefined))
  assert.equal(cache.size, PRECOMPUTE_MAX)
  assert.equal(cache.has('item-0'), false)
  assert.equal(cache.has(`item-${PRECOMPUTE_MAX + 2}`), true)
})

test('restored results wait for replies after the restore; held, unread and newest read results are not candidates', () => {
  const { session } = log()
  const kept = session.append('tool/result', { message: tool(output) })
  session.append('tool/result', { message: tool(KEPT_PREFIX + output) }, {
    sourceEventSeqs: [kept.seq], surfaceOp: { op: 'replace', startSeq: kept.seq, endSeq: kept.seq },
  })
  const original = session.append('tool/result', { message: tool(output) })
  session.append('assistant/message', { message: assistant })
  session.append('assistant/message', { message: assistant })
  const restored = session.append('tool/result', { message: tool(RESTORED_PREFIX + output) }, {
    sourceEventSeqs: [original.seq], surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
  })
  session.append('tool/result', { message: tool(output) })
  session.append('assistant/message', { message: assistant })
  session.append('assistant/message', { message: assistant })
  const options = { ...DEFAULT_SHORTEN, minResultChars: 1000, protectRecent: 1 }
  assert.deepEqual(findCandidates(session, readSurface(session), options), [])
  session.append('assistant/message', { message: assistant })
  session.append('tool/result', { message: tool(output) })
  assert.deepEqual(findCandidates(session, readSurface(session), options).map(({ seq, origin, text }) => ({ seq, origin, text })),
    [{ seq: restored.seq, origin: original.seq, text: output }])
})

test('a seed boundary clears an older compaction lock but not a newer one', () => {
  const { session } = log()
  session.append('compaction/start', {})
  assert.equal(compactionOpen(session), true)
  session.append('session/end-seed', {})
  assert.equal(compactionOpen(session), false)
  session.append('compaction/start', {})
  assert.equal(compactionOpen(session), true)
  session.append('compaction/end', {})
  assert.equal(compactionOpen(session), false)
})

test('non-shrinking, sanitized, fail-open and uncertain replies do not rewrite the session or get requested again', async t => {
  const cases = [
    ['non-shrinking', { text: output }, 'no_candidates'],
    ['sanitized', { sanitized: true }, 'no_candidates'],
    ['fail-open', { failOpen: true }, 'no_candidates'],
    ['unknown confidence', { confidence: null }, 'not_confident'],
    ['low confidence', { confidence: DEFAULT_SHORTEN.minConfidence - 0.01 }, 'not_confident'],
  ] as const
  for (const [name, patch, reason] of cases) await t.test(name, async () => {
    let calls = 0
    const { ctx, events, nodes } = pass(async () => { calls++; return { ...extract, ...patch } })
    assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason })
    assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason: 'no_candidates' })
    assert.equal(calls, 1)
    assert.equal(events.length, 4)
    assert.deepEqual(nodes, [0, 1, 2, 3])
  })
})

test('an unanswered result is retried once, then stops blocking future passes', async () => {
  let calls = 0
  const { ctx, events } = pass(async () => { calls++; return undefined })
  assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason: 'engine_unavailable' })
  assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason: 'engine_unavailable' })
  assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(calls, 2)
  assert.equal(events.length, 4)
})

test('the pass does not ask the engine below activation or during compaction', async () => {
  const { ctx, events } = pass(async () => assert.fail('the engine must not be reached'))
  assert.deepEqual(await shortenPass({ ...ctx, activationTokens: ctx.activationTokens + 1 }), { kind: 'skipped', reason: 'below_activation' })
  ctx.session.append('compaction/start', {})
  assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason: 'compaction_open' })
  assert.equal(events.length, 5)
})

test('nonpositive token savings and insufficient savings for the rewritten tail both leave the log untouched', async t => {
  for (const [pricedOutput, tail, reason] of [[10, 20, 'no_candidates'], [500, 2000, 'not_worth_it']] as const) await t.test(reason, async () => {
    const { ctx, result, events, nodes } = pass(async () => extract)
    ctx.meter.measure = () => ({
      totalTokens: 3000,
      nodes: nodes.map(seq => {
        const cost = seq === result.seq ? pricedOutput : tail
        return { seq, tokens: cost, heuristicTokens: cost }
      }),
    })
    // The accept/decline test prices both messages with `estimateMessage`, so the "tiny original" this case describes has to be the
    // message estimate too; otherwise the node figure and the message figure disagree and the case tests nothing.
    ctx.meter.estimateMessage = message => (message.content[0]?.text?.length ?? 0) >= output.length ? pricedOutput : Math.ceil((message.content[0]?.text?.length ?? 0) / 4)
    assert.deepEqual(await shortenPass(ctx), { kind: 'skipped', reason })
    assert.equal(events.length, 4)
    assert.deepEqual(nodes, [0, 1, 2, 3])
  })
})

test('aborting or changing the surface while a usable answer is in flight leaves the original result intact', async t => {
  for (const [cause, reason] of [['abort', 'aborted'], ['replacement', 'surface_changed'], ['compaction', 'surface_changed']] as const) {
    await t.test(cause, async () => {
      const controller = new AbortController()
      const reply = Promise.withResolvers<CompressResult>()
      const asked = Promise.withResolvers<void>()
      const { ctx, result, events, nodes } = pass(() => { asked.resolve(); return reply.promise })
      const pending = shortenPass({ ...ctx, signal: controller.signal })
      await Promise.race([asked.promise, pending.then(outcome => assert.fail(`expected an engine request, got ${outcome.kind}`))])
      if (cause === 'abort') controller.abort()
      else if (cause === 'replacement') ctx.session.append('assistant/message', { message: assistant }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } })
      else ctx.session.append('compaction/start', {})
      const seq = ctx.session.seq
      reply.resolve(extract)
      assert.deepEqual(await pending, { kind: 'skipped', reason })
      assert.equal(events.length, seq)
      assert.ok(nodes.includes(result.seq))
    })
  }
})

test('an acceptable extract at the activation boundary writes a price event before replacing only the tool output', async () => {
  const requests: CompressRequest[] = []
  const { ctx, events, result, nodes } = pass(async request => {
    requests.push(request)
    return { ...extract, confidence: DEFAULT_SHORTEN.minConfidence }
  })
  const outcome = await shortenPass(ctx)
  assert.deepEqual(requests, [{ text: output, query: 'bash npm run build\nFind the build error.', redactSecrets: true, minSavingsRatio: 0.25 }])
  assert.equal(outcome.kind, 'applied')
  const [price, replacement] = events.slice(result.seq + 2)
  assert.deepEqual(price?.data, { shadowedRange: { start: result.seq, end: result.seq }, shadowedSeqs: [result.seq], shadowedTokenCount: Math.ceil(output.length / 4) })
  assert.equal(price?.type, 'compaction/prune')
  assert.equal(replacement?.type, 'tool/result')
  assert.deepEqual(replacement?.sourceEventSeqs, [result.seq])
  const message = replacement?.data.message
  assert.deepEqual(message?.source, tool(output).source)
  const text = message?.content[0]?.text
  assert.ok(text)
  assert.match(text, new RegExp(`ref=${result.seq}\\]\\nERROR: build failed$`))
  assert.deepEqual(nodes, [0, 1, replacement?.seq, 3])
  const afterTokens = Math.ceil(text.length / 4)
  // `beforeTokens` is now the meter's estimate of the original message (the same measure as `afterTokens`), not the node's heuristic
  // token count: comparing the two different scales let a reply longer than the original pass. The fixture's node tokens are a flat 500,
  // so the honest before figure is the message estimate.
  const beforeTokens = Math.ceil(output.length / 4)
  assert.deepEqual(outcome, {
    kind: 'applied', candidates: 1, freedTokens: beforeTokens - afterTokens,
    applied: [{ originalSeq: result.seq, replacementSeq: replacement?.seq, toolName: 'bash', beforeTokens, afterTokens }],
  })
})



test('a screened decision applies its safe replacement at the host entry point', async () => {
  const { ctx, events } = pass(async () => ({
    ...extract, text: 'screened safe summary', screened: true,
    decision: { accept: true, reason: 'screened', basis: '' },
  }))
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied')
  const text = events.at(-1)?.data.message?.content?.[0]?.text
  assert.ok(typeof text === 'string' && text.includes('screened safe summary'))
})

test('a screened replacement that cannot shrink becomes bounded withholding', async () => {
  const { ctx, events } = pass(async () => ({
    ...extract, text: output, screened: true,
    decision: { accept: true, reason: 'screened', basis: '' },
  }))
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied')
  const text = events.at(-1)?.data.message?.content?.[0]?.text
  assert.ok(typeof text === 'string' && text.includes('[§] (flagged block withheld)'))
  assert.ok(!text.includes(output.slice(0, 100)))
})

test('an ordinary accepted replacement that cannot shrink is still declined', async () => {
  const { ctx, events, nodes } = pass(async () => ({
    ...extract, text: output, screened: false,
    decision: { accept: true, reason: 'ok', basis: '' },
  }))
  const outcome = await shortenPass(ctx)
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(events.length, 4)
  assert.deepEqual(nodes, [0, 1, 2, 3])
})

test('hybrid: a row under the stock threshold in code points does not ride a cut\'s free pass', async () => {
  // '💥' is one code point but two UTF-16 units: 800 of them read as 1600 `text.length`, over
  // `thresholdChars` 1500, while the stock pruner (which measures code points) would never cut the row.
  // Under the unit mix-up it sat in `cuts` — the rung that skips the pay-back rule — and anchored
  // `firstCut`, sharing a rewrite the stock pruner does not perform.
  const { ctx } = pass(async () => ({ ...extract, confidence: DEFAULT_SHORTEN.minConfidence }))
  ctx.options = { ...ctx.options, share: 1, minResultChars: 1 }
  ctx.trigger = { thresholdChars: 1500, cutChars: 4000, hybrid: true }
  const astral = '💥'.repeat(800)
  ctx.session.append = ctx.session.append // (type stays implicit)
  // replace the result's text in place: rebuild the log entry with the astral payload
  const resultEvent = ctx.session.eventAt(2)!
  resultEvent.data.message = tool(astral)
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'skipped')
  if (outcome.kind === 'skipped') assert.equal(outcome.reason, 'not_worth_it')
})

test('an extract within the stock cut in code points is not declined on its UTF-16 length', async () => {
  // The extract is 60 code points (fits `cutChars` 100) but 120 UTF-16 units; `cutChars` is a
  // code-point figure, so the fit check must measure code points too.
  const { ctx, events } = pass(async () => ({
    ...extract, text: '🔥'.repeat(60), confidence: DEFAULT_SHORTEN.minConfidence,
  }))
  ctx.options = { ...ctx.options, share: 0, minResultChars: 1 }
  ctx.trigger = { thresholdChars: 10, cutChars: 170, hybrid: false }
  ctx.reasons = {}
  const astral = '💥'.repeat(600)
  const resultEvent = ctx.session.eventAt(2)!
  resultEvent.data.message = tool(astral)
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied', JSON.stringify({ outcome, reasons: ctx.reasons }))
  const text = events.at(-1)?.data.message?.content?.[0]?.text
  assert.ok(typeof text === 'string' && text.includes('🔥'))
})

// With the backend's automatic compaction OFF there is no stock cut to fit: an accepted, token-saving extract longer than the stock cut must
// still be written. Declining it for a cut that never happens leaves the full output in context and puts the result in the decline set, so
// later passes skip it too.
test('with stock automatic compaction off, an accepted extract above the stock cut is still written', async () => {
  const { ctx, events } = pass(async () => ({ ...extract, confidence: DEFAULT_SHORTEN.minConfidence }))
  ctx.options = { ...ctx.options, share: 0 }
  // `cutChars` is tiny, so the extract is well above it — but stockAutomatic is false, so the veto must not apply.
  ctx.trigger = { thresholdChars: 10, cutChars: 40, hybrid: false, stockAutomatic: false }
  ctx.reasons = {}
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied', JSON.stringify({ outcome, reasons: ctx.reasons }))
  assert.ok(outcome.kind === 'applied' && outcome.freedTokens > 0, 'a real saving was written')
  const text = events.at(-1)?.data.message?.content?.[0]?.text
  assert.ok(typeof text === 'string' && text.includes('ERROR: build failed'))
})

test('with stock automatic compaction on, an extract above the stock cut is still declined', async () => {
  const { ctx, events } = pass(async () => ({ ...extract, confidence: DEFAULT_SHORTEN.minConfidence }))
  ctx.options = { ...ctx.options, share: 0 }
  ctx.trigger = { thresholdChars: 10, cutChars: 40, hybrid: false, stockAutomatic: true }
  ctx.reasons = {}
  const before = events.length
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'skipped')
  assert.equal(ctx.reasons?.['longer_than_stock_cut'], 1, 'the stock-size veto applied')
  assert.equal(events.length, before, 'nothing was written')
})

// The hybrid exemption rests on a stock cut rewriting the same suffix. With automatic compaction off there is no such cut, so a hybrid
// replacement above the stock cut must pass the share test itself, not ride the exemption.
test('hybrid: with stock automatic compaction off, an above-cut replacement must pass the share test', async () => {
  // A large result whose extract saves little: the saving cannot pay for rewriting the whole remaining surface at a high share.
  const huge = ('x'.repeat(400) + '\n').repeat(200) + 'ERROR: build failed'
  const { ctx, events } = pass(async () => ({ ...extract, text: huge.slice(-4000), confidence: DEFAULT_SHORTEN.minConfidence }))
  ctx.options = { ...ctx.options, share: 0.9 }
  ctx.trigger = { thresholdChars: 10, cutChars: 5000, hybrid: true, stockAutomatic: false }
  ctx.reasons = {}
  const before = events.length
  const outcome = await shortenPass(ctx)
  // The extract is accepted and above the stock cut, but the saving cannot pay for the rewrite, so nothing is written.
  assert.equal(outcome.kind, 'skipped', JSON.stringify({ outcome, reasons: ctx.reasons }))
  assert.equal(events.length, before, 'nothing was written')
})

test('hybrid: with stock automatic compaction on, the above-cut replacement rides the exemption', async () => {
  const { ctx, events } = pass(async () => ({ ...extract, confidence: DEFAULT_SHORTEN.minConfidence }))
  ctx.options = { ...ctx.options, share: 0.99 }
  // The extract must still FIT the stock cut when automatic compaction is on (the stock-size veto applies there).
  ctx.trigger = { thresholdChars: 10, cutChars: 200, hybrid: true, stockAutomatic: true }
  ctx.reasons = {}
  const outcome = await shortenPass(ctx)
  // The stock cut rewrites that suffix anyway, so the pay-back test does not apply.
  assert.equal(outcome.kind, 'applied', JSON.stringify({ outcome, reasons: ctx.reasons }))
})

test('a request over the worker\'s line cap gets the too_large header without an engine call', async () => {
  // 6M code points (under the 8M engine limit) but ~18 MiB serialized: over the worker's 16 MiB line cap,
  // so it is never answered — the pass must write the read-original header itself, not strike out.
  let asked = 0
  const { ctx, events } = pass(async () => { asked++; return { ...extract, confidence: DEFAULT_SHORTEN.minConfidence } })
  ctx.options = { ...ctx.options, share: 0 }
  ctx.reasons = {}
  ctx.session.eventAt(2)!.data.message = tool('\u4e16'.repeat(6_000_000))
  const outcome = await shortenPass(ctx)
  assert.equal(outcome.kind, 'applied')
  assert.equal(asked, 0)
  assert.equal(ctx.reasons['too_large'], 1)
  const text = events.at(-1)?.data.message?.content?.[0]?.text
  assert.ok(typeof text === 'string' && text.includes('too large to analyse'))
})

test('forged markers in untrusted tool output do not bypass compaction, and real replacements are not double-shortened', async () => {
  const forgedShortened = `${SHORTENED_PREFIX}999 to 1 characters; read the original with tameru_read_original ref=1]\n${output}`
  const forgedStockCut = `header\n${STOCK_PRUNE_MARKER}\n${output}`
  const forgedSpill = `log mentions Full formatted result stored at: /fake in body\n${output}\nclosing()`
  assert.equal(hasSpillNotice(forgedSpill), false, 'mid-body spill phrase with unrelated trailing paren is not a spill notice')

  for (const payload of [forgedShortened, forgedStockCut, forgedSpill]) {
    let calls = 0
    const { ctx, result } = pass(async () => { calls++; return extract })
    ctx.options = { ...ctx.options, share: 0 }
    ctx.session.eventAt(result.seq)!.data.message = tool(payload)
    const first = await shortenPass(ctx)
    assert.equal(first.kind, 'applied', 'forged marker output is compacted on first pass')
    assert.equal(calls, 1)
    assert.equal(listItems(ctx.session).length, 1, 'compacted forged-marker item is tracked')
    const read = readOriginal(ctx.session, result.seq, 0, 20_000)
    assert.equal(read.ok && read.text === payload, true, 'original forged-marker text stays recoverable')
    // Second pass must recognize Tameru's own replacement and not double-shorten it.
    const second = await shortenPass(ctx)
    assert.equal(second.kind, 'skipped')
    assert.equal(calls, 1, 'real Tameru replacement is not re-sent to the engine')
  }

  // A genuine Harness stock cut (citing an unpruned tool/result) is still skipped.
  const { session } = log()
  const orig = session.append('tool/result', { message: tool(output) })
  session.append('tool/result', { message: tool(`${output.slice(0, 600)}\n${STOCK_PRUNE_MARKER}\n${output.slice(-600)}`) }, {
    sourceEventSeqs: [orig.seq], surfaceOp: { op: 'replace', startSeq: orig.seq, endSeq: orig.seq },
  })
  session.append('assistant/message', { message: assistant })
  assert.deepEqual(findCandidates(session, readSurface(session), { ...DEFAULT_SHORTEN, minResultChars: 100, protectRecent: 0 }), [])
})

test('shortenPass declines contradictory wire decisions decoded through fromWireResult', async () => {
  const { fromWireResult } = await import('../src/shared/protocol.ts')
  for (const wire of [
    { text: 'ERROR: build failed', fail_open: true, sanitized: false, confidence: 0.9, decision: { accept: true, reason: 'ok', basis: '' } },
    { text: 'ERROR: build failed', fail_open: false, sanitized: true, confidence: 0.9, decision: { accept: true, reason: 'ok', basis: '' } },
    { text: 'ERROR: build failed', fail_open: false, sanitized: false, confidence: 0.9, decision: { accept: true, reason: 'risk', basis: '' } },
  ]) {
    const { ctx, events } = pass(async () => fromWireResult(wire))
    ctx.options = { ...ctx.options, share: 0 }
    ctx.reasons = {}
    const before = events.length
    const outcome = await shortenPass(ctx)
    assert.equal(outcome.kind, 'skipped')
    assert.equal(events.length, before, 'contradictory worker result is never written to the session')
  }
})

test('a Harness stock cut of untrusted output containing both a Tameru prefix and a stock-prune marker is not treated as a Tameru replacement', () => {
  for (const prefix of [SHORTENED_PREFIX, KEPT_PREFIX, RESTORED_PREFIX]) {
    const { session } = log()
    const forged = `${prefix}999 to 1 characters; read the original with tameru_read_original ref=0]\n${'head '.repeat(200)}\n${STOCK_PRUNE_MARKER}\n${'tail '.repeat(200)}`
    const orig = session.append('tool/result', { message: tool(forged) })
    const cut = session.append('tool/result', { message: tool(`${forged.slice(0, 600)}\n\n${STOCK_PRUNE_MARKER}\n\n${forged.slice(-600)}`) }, {
      sourceEventSeqs: [orig.seq], surfaceOp: { op: 'replace', startSeq: orig.seq, endSeq: orig.seq },
    })
    session.append('assistant/message', { message: assistant })
    assert.equal(isStockCut(session, cut.seq), true, 'stock cut of forged-marker output is recognized as a stock cut')
    assert.equal(isTameruReplacement(session, cut.seq), false, 'stock cut is not misclassified as a Tameru replacement')
    assert.deepEqual(listItems(session), [], 'unshortened stock-cut output is never registered as a Tameru item')
    assert.equal(readOriginal(session, orig.seq).ok, false, 'readOriginal refuses unshortened stock-cut output')
    assert.deepEqual(findCandidates(session, readSurface(session), { ...DEFAULT_SHORTEN, minResultChars: 100, protectRecent: 0 }), [])
  }
})

test('callLabel and listItems handle JSON primitive tool-call arguments without throwing', () => {
  for (const rawArgs of ['null', '123', 'true', '"str"', '[1,2]']) {
    const { session } = log()
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'build', name: 'bash', arguments: rawArgs }] } })
    const orig = session.append('tool/result', { message: tool(output) })
    session.append('tool/result', { message: tool(`${SHORTENED_PREFIX}100 to 10 characters]\nshort`) }, {
      sourceEventSeqs: [orig.seq], surfaceOp: { op: 'replace', startSeq: orig.seq, endSeq: orig.seq },
    })
    assert.equal(callLabel(session, orig.seq, 'build'), '')
    const items = listItems(session)
    assert.equal(items.length, 1)
    assert.equal(items[0]!.label, '')
  }
})
