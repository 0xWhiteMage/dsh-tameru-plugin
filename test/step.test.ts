import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { EngineClient } from '../src/host/engine-client.ts'
import type { Message, SessionEvent } from '../src/host/messages.ts'
import { nodeWorkerSpawn } from '../src/host/process.ts'
import { normalizeSettings } from '../src/host/settings.ts'
import type { SessionLike } from '../src/host/shorten.ts'
import { onPreStep, type ChatStats, type StepAgent, type StepDeps } from '../src/host/step.ts'
import { compactionIsManagedElsewhere, policyFor, stockThreshold } from '../src/host/stock.ts'
import { statusText } from '../src/host/status.ts'
import type { CompressRequest, CompressResult, PlanReply, PlanRequest } from '../src/shared/protocol.ts'
import { bigOutput, root, skip, world } from './helpers/harness.ts'

const python = process.env.TAMERU_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const script = join(root, 'vendor', 'run_worker.py')

test('the stock trigger is read the way the Harness backend computes it', () => {
  // README of dsh-compaction-basic: floor(min(W * 0.8, W - O - 65,536))
  assert.equal(stockThreshold({ contextWindow: 128_000, reservedCompletionTokens: 8000 }), 54_464)
  assert.equal(stockThreshold({ contextWindow: 1_000_000, reservedCompletionTokens: 8000 }), 800_000)
  assert.equal(stockThreshold({ contextWindow: 64_000, reservedCompletionTokens: 8000 }), undefined, 'the default headroom does not fit a 64K window')
  assert.equal(stockThreshold({ contextWindow: 64_000, reservedCompletionTokens: 8000, headroomTokens: 4096 }), 51_200)
  assert.equal(stockThreshold({ contextWindow: 0, reservedCompletionTokens: 0 }), undefined)
  assert.equal(stockThreshold({ contextWindow: 100_000, reservedCompletionTokens: -1 }), undefined)
  assert.equal(stockThreshold({ contextWindow: 200_000, reservedCompletionTokens: 0, thresholdRatio: 0.5 }), 100_000)
})

test('a non-finite backend ratio or headroom is rejected the way a bad window is', () => {
  // Math.min over NaN is NaN: an unguarded NaN trigger turns every `tokens < trigger` false, so the
  // pass would run at every step instead of failing open.
  assert.equal(stockThreshold({ contextWindow: 128_000, reservedCompletionTokens: 8000, thresholdRatio: NaN }), undefined)
  assert.equal(stockThreshold({ contextWindow: 128_000, reservedCompletionTokens: 8000, thresholdRatio: Infinity * -1 }), undefined)
  assert.equal(stockThreshold({ contextWindow: 128_000, reservedCompletionTokens: 8000, headroomTokens: NaN }), undefined)
  assert.equal(stockThreshold({ contextWindow: 128_000, reservedCompletionTokens: 8000 }), 54_464)
})

test('a per-model override in the backend wins over its global settings', () => {
  const backend = { config: { thresholdRatio: 0.8, headroomTokens: 65_536, modelPolicies: [{ provider: 'a', model: 'b', thresholdRatio: 0.5, headroomTokens: 1000 }] } }
  assert.deepEqual(policyFor(backend, 'a', 'b'), { thresholdRatio: 0.5, headroomTokens: 1000 })
  assert.deepEqual(policyFor(backend, 'x', 'y'), { thresholdRatio: 0.8, headroomTokens: 65_536 })
  assert.deepEqual(policyFor(undefined, 'x', 'y'), {})
})

test('a malformed modelPolicies config falls back instead of throwing', () => {
  // The backend's config is untyped data at runtime: `modelPolicies` may be a non-array or hold non-object
  // entries, where `.find` and `policy.provider` would throw up through the pressure computation.
  const broken = { config: { thresholdRatio: 0.7, modelPolicies: 'per-model' as unknown as [] } }
  assert.deepEqual(policyFor(broken, 'a', 'b'), { thresholdRatio: 0.7 })
  const sparse = { config: { thresholdRatio: 0.7, modelPolicies: [null, { provider: 'a', model: 'b', thresholdRatio: 0.5 }] as [] } }
  assert.deepEqual(policyFor(sparse, 'a', 'b'), { thresholdRatio: 0.5 })
  assert.deepEqual(policyFor(sparse, 'x', 'y'), { thresholdRatio: 0.7 })
})

test('a backend another plugin has taken over is recognised, and a plain one is not', () => {
  class Plain {
    config = { auto: true }
    compactIfNeeded() {}
  }
  assert.equal(compactionIsManagedElsewhere(new Plain() as any), false, 'prototype methods are the backend itself')
  const taken: any = new Plain()
  taken.compactIfNeeded = () => null
  assert.equal(compactionIsManagedElsewhere(taken), true, 'an own property shadows the backend, as DS Bot does')
  // `auto: false` means the backend's OWN automatic compaction is switched off, not that another plugin took it over. Standing down for it
  // left Tameru inert in every chat of a deployment that simply turned stock compaction off.
  assert.equal(compactionIsManagedElsewhere({ config: { auto: false } }), false, 'auto:false is not "managed elsewhere"')
  assert.equal(compactionIsManagedElsewhere({ config: { auto: true } }), false)
  assert.equal(compactionIsManagedElsewhere(undefined), false)
})

test('settings out of range or of the wrong type fall back to defaults', () => {
  assert.deepEqual(normalizeSettings({ activation: 0.6, share: 0.4, protectRecent: 3.7, minResultChars: 9000, maxPerPass: 10, shorten: false }), {
    activation: 0.6,
    share: 0.4,
    protectRecent: 3,
    minResultChars: 9000,
    maxPerPass: 10,
    shorten: false,
  })
  assert.deepEqual(normalizeSettings({ minConfidence: 0.5 }), { minConfidence: 0.5 })
  assert.deepEqual(normalizeSettings({ minConfidence: 2 }), {})
  assert.deepEqual(normalizeSettings({ activation: 5, share: 'x', protectRecent: -1, minResultChars: 5, maxPerPass: 0, shorten: 'yes' }), {})
  assert.deepEqual(normalizeSettings(undefined), {})
})

async function stepWorld(options: { window?: number; backend?: any; info?: any } = {}) {
  const w = await world()
  for (let i = 0; i < 8; i++) w.step({ name: 'bash', args: { command: `step ${i}` } }, bigOutput(`s${i}`))
  w.pendingCall({ name: 'bash', args: { command: 'npm test' } }, bigOutput('pending'))
  w.header(8000)
  const client = new EngineClient(nodeWorkerSpawn(python, script, root), { timeoutMs: 30_000 })
  const stats = new WeakMap<object, ChatStats>()
  const deps: StepDeps = {
    client,
    meter: () => w.meter,
    resolveModelInfo: async () => options.info ?? { context: { contextWindow: options.window ?? 128_000 }, defaultMaxTokens: 8000 },
    backendFor: () => options.backend ?? { config: { auto: true } },
    settings: { protectRecent: 2, policy: 'every-step' },
    stats,
  }
  const agent = { session: w.session } as unknown as StepAgent
  return { w, client, stats, deps, agent }
}

test('at a step boundary above 75% of the stock trigger, results are shortened and the chat statistics say so', { skip }, async () => {
  const { w, client, stats, deps, agent } = await stepWorld()
  try {
    const before = w.meter.measure(w.session).totalTokens
    assert.ok(before > 40_848, `fixture is above 75% of the 54,464 stock trigger (it is ${before})`)
    const outcome = await onPreStep(deps, agent)
    assert.equal(outcome.kind, 'applied')
    const chat = stats.get(w.session)!
    assert.ok(chat.shortened >= 1 && chat.freedTokens > 0 && chat.passes === 1)
    assert.ok(w.meter.measure(w.session).totalTokens < before)
    const text = statusText({ pluginVersion: '0.1.0', enabled: true, python: { path: 'p', source: 'setting' }, worker: client.status(), chat })
    assert.match(text, /In this chat: shortened \d+ tool results?, freeing about [\d,]+ tokens\./)
  } finally {
    await client.dispose()
  }
})

test('below 75% of the stock trigger nothing is done and the reason is recorded', { skip }, async () => {
  const { w, client, stats, deps, agent } = await stepWorld({ window: 1_000_000 })
  try {
    const seq = w.session.seq
    const outcome = await onPreStep(deps, agent)
    assert.deepEqual(outcome, { kind: 'skipped', reason: 'below_activation' })
    assert.equal(w.session.seq, seq)
    assert.equal(stats.get(w.session)!.lastSkip, 'below_activation')
  } finally {
    await client.dispose()
  }
})

test('a chat whose backend another plugin manages is left completely alone', { skip }, async () => {
  const taken: any = { config: { auto: true } }
  taken.compactIfNeeded = () => null
  const { w, client, deps, agent } = await stepWorld({ backend: taken })
  try {
    const seq = w.session.seq
    assert.deepEqual(await onPreStep(deps, agent), { kind: 'skipped', reason: 'managed_elsewhere' })
    assert.equal(w.session.seq, seq)
  } finally {
    await client.dispose()
  }
})

test('a model without a context window, an unusable one, and no request yet are all skipped, not guessed', { skip }, async () => {
  const none = await stepWorld({ info: {} })
  assert.deepEqual(await onPreStep(none.deps, none.agent), { kind: 'skipped', reason: 'no_context_window' })
  await none.client.dispose()
  const tiny = await stepWorld({ window: 64_000 })
  assert.deepEqual(await onPreStep(tiny.deps, tiny.agent), { kind: 'skipped', reason: 'unusable_context_window' })
  await tiny.client.dispose()
  const w = await world()
  const client = new EngineClient(nodeWorkerSpawn(python, script, root))
  const bare = { client, meter: () => w.meter, resolveModelInfo: async () => ({}), backendFor: () => undefined, settings: {}, stats: new WeakMap() }
  assert.deepEqual(await onPreStep(bare as unknown as StepDeps, { session: w.session } as unknown as StepAgent), { kind: 'skipped', reason: 'no_request_yet' })
  await client.dispose()
})

test('whatever goes wrong, the step handler returns instead of throwing', { skip }, async () => {
  const { w, client, deps, agent } = await stepWorld()
  try {
    const seq = w.session.seq
    const boom = {
      ...deps,
      resolveModelInfo: async () => {
        throw new Error('provider unreachable')
      },
    }
    assert.deepEqual(await onPreStep(boom, agent), { kind: 'skipped', reason: 'error' })
    assert.deepEqual(await onPreStep({ ...deps, settings: { shorten: false } }, agent), { kind: 'skipped', reason: 'off' })
    assert.deepEqual(await onPreStep({ ...deps, meter: () => undefined }, agent), { kind: 'skipped', reason: 'no_token_meter' })
    assert.equal(w.session.seq, seq)
  } finally {
    await client.dispose()
  }
})

function planStepWorld() {
  const events: SessionEvent[] = []
  const nodes: number[] = []
  const commit = (type: string, data?: unknown, options?: unknown): { seq: number } => {
    const { sourceEventSeqs, surfaceOp } = (options ?? {}) as {
      sourceEventSeqs?: number[]
      surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number }
    }
    const event = {
      seq: events.length,
      type,
      data: data as SessionEvent['data'],
      ...(sourceEventSeqs ? { sourceEventSeqs } : {}),
    }
    if (surfaceOp) {
      const start = nodes.indexOf(surfaceOp.startSeq)
      const end = nodes.indexOf(surfaceOp.endSeq)
      assert.ok(start >= 0 && end >= start)
      nodes.splice(start, end - start + 1, event.seq)
      session.surface.replaceGeneration++
    } else if (event.data.message) {
      nodes.push(event.seq)
    }
    events.push(event)
    return event
  }
  const session: SessionLike & { requestHeader: () => { config: { provider: string; model: string; maxTokens: number } } } = {
    surface: { nodes, replaceGeneration: 0 },
    get seq() { return events.length },
    eventAt: seq => events[seq],
    deriveEventMessage: event => (event.data as { message?: Message }).message ?? null,
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8000 } }),
    append(type: any, data?: unknown, options?: unknown): any {
      if (Array.isArray(type)) return type.map(([t, d, o]) => commit(t, d, o))
      return commit(type, data, options)
    },
  }
  const addCuttableToolResult = (label: string) => {
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: label, name: 'bash', arguments: `run ${label}` }] } })
    session.append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: `${label}\n`.repeat(3000) }], source: { kind: 'tool', name: 'bash', callId: label } } })
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `read ${label}` }] } })
  }
  session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'Run checks.' }] } })
  addCuttableToolResult('step-0')

  const seen: PlanRequest[] = []
  let totalTokens = 60_000 // above 128K window's 54,464 stock trigger
  const meter = {
    measure: () => ({
      totalTokens,
      nodes: nodes.map(seq => ({ seq, heuristicTokens: 10_000 })),
    }),
    estimateMessage: (message: Message) => {
      const blocks = Array.isArray(message.content) ? message.content : []
      const chars = blocks.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0)
      return Math.max(1, Math.ceil(chars / 4))
    },
  }
  const client = {
    speaksV3: async () => true,
    compress: async () => undefined,
    plan: async (request: PlanRequest): Promise<PlanReply> => {
      seen.push(request)
      const gated = request.stepsSinceLastAct !== null && request.stepsSinceLastAct !== undefined && request.stepsSinceLastAct < request.K
      if (gated) {
        return {
          event: 'trigger',
          hostMode: 'prune',
          acted: false,
          gate: 'hysteresis',
          actions: [],
          predictedCharsAfter: 0,
          predictedCharsStock: 0,
          predictedV: 0,
          predictedL: 0,
        }
      }
      return {
        event: 'trigger',
        hostMode: 'prune',
        acted: true,
        gate: 'acted',
        actions: request.items.map(item => ({
          id: item.id,
          event: 'trigger' as const,
          action: item.stockAction === 'cut' ? ('stub' as const) : ('keep' as const),
          reason: 'for_test',
          pHat: null,
          V: null,
          L: null,
        })),
        predictedCharsAfter: 0,
        predictedCharsStock: 0,
        predictedV: 0,
        predictedL: 0,
      }
    },
  } as unknown as EngineClient
  const stats = new WeakMap<object, ChatStats>()
  const deps: StepDeps = {
    client,
    meter: () => meter,
    resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 8000 }),
    backendFor: () => ({ config: { auto: true } }),
    settings: { channel: 'beta', policy: 'plan' },
    stats,
  }
  const agent = { session } as unknown as StepAgent
  return {
    deps,
    agent,
    stats,
    seen,
    addCuttableToolResult,
    setTotalTokens: (n: number) => { totalTokens = n },
  }
}

test('plan hysteresis counts stepsSinceLastAct from 1 on the step after an act and clears K = 3 on the 3rd step', async () => {
  const { deps, agent, seen, addCuttableToolResult } = planStepWorld()

  // Step 1: no prior act -> stepsSinceLastAct is null, plan acts
  const first = await onPreStep(deps, agent)
  assert.equal(first.kind, 'applied')
  assert.equal(seen[0]!.stepsSinceLastAct, null)

  // Step 2 (1 step after act): stepsSinceLastAct must be 1 (< K=3 -> hysteresis stand-down)
  addCuttableToolResult('step-1')
  const second = await onPreStep(deps, agent)
  assert.deepEqual(second, { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(seen[1]!.stepsSinceLastAct, 1)

  // Step 3 (2 steps after act): stepsSinceLastAct must be 2 (< K=3 -> hysteresis stand-down)
  const third = await onPreStep(deps, agent)
  assert.deepEqual(third, { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(seen[2]!.stepsSinceLastAct, 2)

  // Step 4 (3 steps after act): stepsSinceLastAct must be 3 (=== K=3 -> hysteresis clears, plan acts)
  const fourth = await onPreStep(deps, agent)
  assert.equal(fourth.kind, 'applied')
  assert.equal(seen[3]!.stepsSinceLastAct, 3)

  // Step 5 (1 step after the second act): stepsSinceLastAct resets to 1
  addCuttableToolResult('step-4')
  const fifth = await onPreStep(deps, agent)
  assert.deepEqual(fifth, { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(seen[4]!.stepsSinceLastAct, 1)
})

test('plan stepsSinceLastAct advances across below-activation steps and does not advance when shortening is off', async () => {
  const { deps, agent, seen, addCuttableToolResult, setTotalTokens } = planStepWorld()

  // Step 1: act
  assert.equal((await onPreStep(deps, agent)).kind, 'applied')
  assert.equal(seen[0]!.stepsSinceLastAct, null)

  // Step 2: below activation (still counts as a step elapsed since the act)
  setTotalTokens(10_000)
  assert.deepEqual(await onPreStep(deps, agent), { kind: 'skipped', reason: 'below_activation' })
  assert.equal(seen.length, 1)

  // Disabled call: does not reach planPass and does not advance the step counter
  assert.deepEqual(await onPreStep({ ...deps, settings: { ...deps.settings, shorten: false } }, agent), { kind: 'skipped', reason: 'off' })

  // Step 3: back above activation -> 2 steps have elapsed since Step 1
  setTotalTokens(60_000)
  addCuttableToolResult('step-2')
  assert.deepEqual(await onPreStep(deps, agent), { kind: 'skipped', reason: 'no_candidates' })
  assert.equal(seen[1]!.stepsSinceLastAct, 2)
})

type FakeLogEvent = SessionEvent & { sourceEventSeqs?: number[] }
type FakeAppendOptions = { sourceEventSeqs?: number[]; surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number } }

function fakeStepEnv(options: {
  totalTokens?: () => number
  settings?: StepDeps['settings']
  compress: (request: CompressRequest) => Promise<CompressResult | undefined>
  bgCompress?: (request: CompressRequest) => Promise<CompressResult | undefined>
  plan?: (request: PlanRequest) => Promise<{ acted: boolean; gate: string; actions: Array<{ id: string; action: 'extract' | 'stub' | 'keep'; reason: string }> } | undefined>
}) {
  const events: FakeLogEvent[] = []
  const nodes: number[] = []
  const session: SessionLike & { requestHeader(): { config: { provider: string; model: string; maxTokens?: number } } } = {
    surface: { nodes, replaceGeneration: 0 },
    get seq() { return events.length },
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data.message ?? null,
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8000 } }),
    append(type: any, data?: unknown, opts?: unknown): any {
      if (Array.isArray(type)) return type.map(([t, d, o]) => session.append(t, d, o))
      const { sourceEventSeqs, surfaceOp } = (opts ?? {}) as FakeAppendOptions
      const event: FakeLogEvent = { seq: events.length, type, data: data as SessionEvent['data'], ...(sourceEventSeqs ? { sourceEventSeqs } : {}) }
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
  const output = 'build line\n'.repeat(800) + 'ERROR: build failed'
  session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'Find the build error.' }] } })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'build', name: 'bash', arguments: 'npm run build' }] } })
  const resultEvent = session.append('tool/result', {
    message: { role: 'tool', content: [{ type: 'text', text: output }], source: { kind: 'tool', name: 'bash', callId: 'build' } },
  })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'I read the output.' }] } })

  const estimateMessage = (message: Message) => Math.ceil(message.content.reduce((count, block) => count + (block.text?.length ?? 0), 0) / 4)
  const getTotalTokens = options.totalTokens ?? (() => 60_000)
  const stats = new WeakMap<object, ChatStats>()
  const deps: StepDeps = {
    client: {
      speaksV2: async () => true,
      speaksV3: async () => options.plan !== undefined,
      compress: options.compress,
      ...(options.plan ? { plan: options.plan } : {}),
    } as unknown as StepDeps['client'],
    ...(options.bgCompress ? { bgClient: { speaksV2: async () => true, compress: options.bgCompress } as unknown as StepDeps['bgClient'] } : {}),
    meter: () => ({
      measure: () => ({
        totalTokens: getTotalTokens(),
        nodes: nodes.map(seq => ({ seq, tokens: 500, heuristicTokens: seq === resultEvent.seq ? 2000 : 20 })),
      }),
      estimateMessage,
    }),
    resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 8000 }),
    backendFor: () => ({ config: { auto: true } }),
    settings: { protectRecent: 0, minResultChars: 1000, ...options.settings },
    stats,
    stockPruner: { thresholdChars: 1000, cutChars: 500, headChars: 200, tailChars: 200 },
  }
  const agent: StepAgent = { session }
  return { session, stats, deps, agent, resultEvent, output }
}

const makeV2Result = (confidence: number, minConfidence: number): CompressResult => ({
  text: 'ERROR: build failed',
  failOpen: false,
  sanitized: false,
  confidence,
  originalTokens: 2000,
  keptTokens: 10,
  tokensSavedPct: 99,
  risk: 'low',
  contentType: 'log',
  reasons: [],
  decision: confidence >= minConfidence ? { accept: true, reason: 'ok' } : { accept: false, reason: 'low_confidence' },
})

test('lowering the confidence gate invalidates declined cache so previously declined results are re-evaluated and shortened', async () => {
  const seenGates: number[] = []
  const { session, stats, deps, agent } = fakeStepEnv({
    settings: { minConfidence: 0.85 },
    compress: async req => {
      const gate = req.policy?.minConfidence ?? 0.7
      seenGates.push(gate)
      return makeV2Result(0.65, gate)
    },
  })

  // Step 1: Less (0.85) declines a 0.65-confidence extract.
  const first = await onPreStep(deps, agent)
  assert.deepEqual(first, { kind: 'skipped', reason: 'not_confident' })
  assert.deepEqual(seenGates, [0.85])
  assert.equal(stats.get(session)!.declined.size, 1)

  // Step 2: Same gate (0.85) keeps the decline cache and does not re-ask the engine.
  const second = await onPreStep(deps, agent)
  assert.deepEqual(second, { kind: 'skipped', reason: 'no_candidates' })
  assert.deepEqual(seenGates, [0.85])

  // Step 3: Lowering to More (0.55) invalidates the cache and shortens the previously declined result.
  deps.settings.minConfidence = 0.55
  const third = await onPreStep(deps, agent)
  assert.equal(third.kind, 'applied')
  assert.deepEqual(seenGates, [0.85, 0.55])
})

test('switching policy from stable every-step to beta at-trigger invalidates declined cache', async () => {
  const seenGates: number[] = []
  const { deps, agent } = fakeStepEnv({
    settings: { channel: 'stable' },
    compress: async req => {
      const gate = req.policy?.minConfidence ?? 0.7
      seenGates.push(gate)
      return makeV2Result(0.6, gate)
    },
  })

  // Step 1: stable every-step (default gate 0.70) declines a 0.60-confidence extract.
  const first = await onPreStep(deps, agent)
  assert.deepEqual(first, { kind: 'skipped', reason: 'not_confident' })
  assert.deepEqual(seenGates, [0.7])

  // Step 2: switching to beta (unset policy -> at-trigger, gate 0) invalidates declined and applies.
  deps.settings.channel = 'beta'
  const second = await onPreStep(deps, agent)
  assert.equal(second.kind, 'applied')
  assert.deepEqual(seenGates, [0.7, 0])
})

test('switching policy from stable every-step to beta plan invalidates declined cache', async () => {
  let compressCalls = 0
  let planCalls = 0
  const { deps, agent } = fakeStepEnv({
    settings: { channel: 'stable', minConfidence: 0.85 },
    compress: async req => {
      compressCalls++
      const gate = req.policy?.minConfidence ?? 0.7
      return makeV2Result(0.65, gate)
    },
    plan: async req => {
      planCalls++
      return {
        acted: true,
        gate: 'ok',
        actions: req.items
          .filter(item => item.stockAction === 'cut')
          .map(item => ({ id: item.id, action: item.candidate ? 'extract' : 'stub', reason: 'ev' })),
      }
    },
  })

  // Step 1: every-step at 0.85 declines the result.
  const first = await onPreStep(deps, agent)
  assert.deepEqual(first, { kind: 'skipped', reason: 'not_confident' })
  assert.equal(compressCalls, 1)

  // Step 2: switching to beta + plan invalidates declined so planPass fetches an extract instead of skipping it.
  deps.settings.channel = 'beta'
  deps.settings.policy = 'plan'
  const second = await onPreStep(deps, agent)
  assert.equal(second.kind, 'applied')
  assert.equal(compressCalls, 2)
  assert.equal(planCalls, 1)
})

test('changing the confidence gate invalidates extractCache and ready in both directions', async () => {
  const bgGates: number[] = []
  const { session, stats, deps, agent, output } = fakeStepEnv({
    settings: { minConfidence: 0.85 },
    compress: async req => makeV2Result(0.65, req.policy?.minConfidence ?? 0.7),
    bgCompress: async req => {
      const gate = req.policy?.minConfidence ?? 0.7
      bgGates.push(gate)
      return makeV2Result(0.65, gate)
    },
  })

  // Step 1: bgClient caches a declined result computed at 0.85.
  const first = await onPreStep(deps, agent)
  assert.deepEqual(first, { kind: 'skipped', reason: 'not_confident' })
  assert.deepEqual(bgGates, [0.85])
  const chat = stats.get(session)!
  assert.equal(chat.extractCache.size, 1)
  chat.ready.set('stale-ready', { text: output, query: 'q', result: makeV2Result(0.65, 0.85) })

  // Step 2: lowering gate to 0.55 invalidates extractCache and ready, re-querying bgClient at 0.55 and applying.
  deps.settings.minConfidence = 0.55
  const second = await onPreStep(deps, agent)
  assert.equal(second.kind, 'applied')
  assert.deepEqual(bgGates, [0.85, 0.55])
  assert.equal(chat.ready.has('stale-ready'), false)

  // Raising the gate: a cached 0.55-accepted result must not be reused once gate is raised to 0.85.
  let tokens = 10_000
  const raised = fakeStepEnv({
    totalTokens: () => tokens,
    settings: { minConfidence: 0.55 },
    compress: async req => makeV2Result(0.65, req.policy?.minConfidence ?? 0.7),
    bgCompress: async req => makeV2Result(0.65, req.policy?.minConfidence ?? 0.7),
  })
  const below = await onPreStep(raised.deps, raised.agent)
  assert.deepEqual(below, { kind: 'skipped', reason: 'below_activation' })
  const raisedChat = raised.stats.get(raised.session)!
  const itemKeyForResult = `${raised.resultEvent.seq}:${raised.output.length}`
  raisedChat.extractCache.set(itemKeyForResult, Promise.resolve(makeV2Result(0.65, 0.55)))
  raisedChat.ready.set('accepted-at-0.55', { text: raised.output, query: 'q', result: makeV2Result(0.65, 0.55) })

  tokens = 60_000
  raised.deps.settings.minConfidence = 0.85
  const afterRaise = await onPreStep(raised.deps, raised.agent)
  assert.deepEqual(afterRaise, { kind: 'skipped', reason: 'not_confident' })
  assert.equal(raisedChat.ready.has('accepted-at-0.55'), false)
})

test('changing unrelated settings does not invalidate declined, extractCache, or ready', async () => {
  let calls = 0
  const { session, stats, deps, agent, output } = fakeStepEnv({
    settings: { minConfidence: 0.85, activation: 0.75, share: 0.35 },
    compress: async req => {
      calls++
      return makeV2Result(0.65, req.policy?.minConfidence ?? 0.7)
    },
  })

  await onPreStep(deps, agent)
  assert.equal(calls, 1)
  const chat = stats.get(session)!
  chat.extractCache.set('keep-me', Promise.resolve(undefined))
  chat.ready.set('keep-ready', { text: output, query: 'q', result: makeV2Result(0.65, 0.85) })

  deps.settings.activation = 0.6
  deps.settings.share = 0.25
  await onPreStep(deps, agent)
  assert.equal(calls, 1, 'declined result is not re-asked when gate and policy did not change')
  assert.equal(chat.extractCache.has('keep-me'), true)
  assert.equal(chat.ready.has('keep-ready'), true)
})
