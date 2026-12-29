// Recovery after a rest: the passes ask for the protocol before they build a request, so the protocol question itself has to end the rest,
// and a request that asks for redaction must never go out without it because the worker's protocol is not known yet.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { EngineClient, type WorkerProcess } from '../src/host/engine-client.ts'
import { textOnly, type Message } from '../src/host/messages.ts'
import { planPass } from '../src/host/plan.ts'
import { nodeWorkerSpawn } from '../src/host/process.ts'
import { DEFAULT_SHORTEN, shortenPass, type ShortenOptions } from '../src/host/shorten.ts'
import { STOCK_PRUNE_DEFAULTS } from '../src/host/stub.ts'
import { bigOutput, root, skip, world } from './helpers/harness.ts'

const python = process.env.TAMERU_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const spawnReal = nodeWorkerSpawn(python, join(root, 'vendor', 'run_worker.py'), root)
const options: ShortenOptions = { ...DEFAULT_SHORTEN, protectRecent: 0, minResultChars: 6000 }
const PLANTED = 'hunter2-planted-value'

/** The real worker behind a spawn that fails `failures` times first, a hand-moved clock, and every request line that was written. */
function recovering(failures: number) {
  const sent: any[] = []
  const clock = { now: 0 }
  let starts = 0
  const client = new EngineClient(async () => {
    if (starts++ < failures) throw new Error('python is not ready')
    const worker = await spawnReal()
    return { ...worker, send: (line: string) => (sent.push(JSON.parse(line)), worker.send(line)) } as WorkerProcess
  }, { timeoutMs: 30_000, now: () => clock.now })
  return { client, clock, sent, starts: () => starts }
}

async function sessionWithSecret() {
  const w = await world()
  const output = bigOutput('build', 20_000)
  w.step({ name: 'bash', args: { command: 'npm run build' } }, `${output}\nERROR: login failed password=${PLANTED}\n${output}`)
  w.pendingCall({ name: 'bash', args: { command: 'npm test' } }, 'ok')
  return w
}

const rest = async (client: EngineClient): Promise<void> => {
  for (let i = 0; i < 3; i++) assert.equal(await client.speaksV3(), false)
  assert.equal(client.status().state, 'disabled')
}

for (const [how, end] of [
  ['60 seconds', (r: ReturnType<typeof recovering>) => void (r.clock.now += 60_000)],
  ['20 steps', (r: ReturnType<typeof recovering>) => { for (let i = 0; i < 20; i++) r.client.noteStep() }],
] as const) {
  test(`three failed startup probes: the ordinary pass recovers with redaction after ${how} (real worker)`, { skip }, async () => {
    const w = await sessionWithSecret()
    const r = recovering(3)
    try {
      await rest(r.client)
      const run = () => shortenPass({ session: w.session, meter: w.meter, client: r.client, header: undefined, activationTokens: 0, options })
      assert.equal((await run()).kind, 'skipped')
      assert.equal(r.starts(), 3, 'nothing is started during the rest')
      end(r)
      const outcome = await run()
      const requests = r.sent.filter(request => request.op === 'compress')
      assert.ok(requests.length >= 1)
      for (const request of requests) assert.equal(request.redact_secrets, true, `sent without redaction: ${Object.keys(request)}`)
      assert.equal(outcome.kind, 'applied')
      if (outcome.kind !== 'applied') return
      for (const applied of outcome.applied) {
        const text = textOnly(w.session.deriveEventMessage(w.session.eventAt(applied.replacementSeq)!) as Message)!
        assert.ok(!text.includes(PLANTED), 'the planted credential reached the shortened result')
      }
    } finally {
      await r.client.dispose()
    }
  })

  test(`three failed startup probes: the plan pass recovers after ${how} (real worker)`, { skip }, async () => {
    const w = await sessionWithSecret()
    const r = recovering(3)
    try {
      await rest(r.client)
      const run = () => planPass({ session: w.session, meter: w.meter, client: r.client, header: undefined, activationTokens: 0, stockPruner: STOCK_PRUNE_DEFAULTS, ev: { priceProfile: 'deepseek-v4-pro', strength: 'normal' } })
      assert.deepEqual(await run(), { kind: 'skipped', reason: 'engine_unavailable' })
      assert.equal(r.starts(), 3, 'nothing is started during the rest')
      end(r)
      await run()
      assert.equal(r.client.status().state, 'running')
      assert.ok(r.sent.some(request => request.op === 'plan'), 'the engine was asked to plan')
      for (const request of r.sent.filter(request => request.op === 'compress')) assert.equal(request.redact_secrets, true)
    } finally {
      await r.client.dispose()
    }
  })
}

test('one failed probe: the request that follows it still asks for redaction (real worker)', { skip }, async () => {
  const w = await sessionWithSecret()
  const r = recovering(1)
  try {
    await shortenPass({ session: w.session, meter: w.meter, client: r.client, header: undefined, activationTokens: 0, options })
    const requests = r.sent.filter(request => request.op === 'compress')
    assert.ok(requests.length >= 1)
    for (const request of requests) assert.equal(request.redact_secrets, true, `sent without redaction: ${Object.keys(request)}`)
  } finally {
    await r.client.dispose()
  }
})

test('a request that asks for redaction is not sent while the protocol is unknown', async () => {
  const sent: any[] = []
  let answer = false
  let onLine: (line: string) => void = () => {}
  const client = new EngineClient(() => ({
    send: line => {
      const request = JSON.parse(line)
      sent.push(request)
      const reply = request.op !== 'version' ? { ok: true, result: { text: 'short', fail_open: false } }
        : answer ? { ok: true, result: { engine_version: '1.9.0', protocol: 1, python: '3' } } : { ok: false, error: 'internal' }
      queueMicrotask(() => onLine(JSON.stringify({ id: request.id, ...reply })))
    },
    onLine: listener => (onLine = listener),
    onExit: () => {},
    kill: () => {},
  }))
  const compress = () => client.compress({ text: 'long', query: 'q', redactSecrets: true })
  for (let i = 0; i < 4; i++) assert.equal(await compress(), undefined)
  assert.ok(sent.every(request => request.op === 'version'), 'only the version was asked')
  answer = true
  await compress()
  assert.equal(sent.at(-1).op, 'compress', 'a worker that reported protocol 1 is still served')
  await client.dispose()
})
