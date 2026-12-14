import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EngineClient, type WorkerProcess } from '../src/host/engine-client.ts'
import { MAX_PROTOCOL_VERSION, PROTOCOL_VERSION } from '../src/shared/protocol.ts'

/** A scripted worker: `reply(request)` decides what comes back (a string line), or nothing to stay silent. */
function fake(reply: (request: any, push: (line: string) => void) => void = () => {}): { process: WorkerProcess; killed: () => boolean; die: () => void; sent: any[] } {
  let onLine: (line: string) => void = () => {}
  let onExit: () => void = () => {}
  let killed = false
  const sent: any[] = []
  const process: WorkerProcess = {
    send: line => {
      const request = JSON.parse(line)
      sent.push(request)
      queueMicrotask(() => reply(request, l => onLine(l)))
    },
    onLine: l => (onLine = l),
    onExit: l => (onExit = l),
    kill: () => {
      killed = true
      onExit()
    },
  }
  return { process, killed: () => killed, die: () => onExit(), sent }
}

const ok = (id: number, result: object): string => JSON.stringify({ id, ok: true, result })
const version = (protocol: number) => ({ engine_version: '2.0.0', vendored_from: null, protocol, presets: [], python: '3.12.0' })
const capabilitiesBody = {
  schema: 'tameru.capabilities/1',
  protocol: 4,
  engineVersion: '2.0.0',
  features: ['compress', 'plan', 'capabilities'],
  maxPayloadBytes: 4_194_304,
}

test('the negotiated ceiling is v4 while the request protocol stays v3', () => {
  assert.equal(PROTOCOL_VERSION, 3)
  assert.equal(MAX_PROTOCOL_VERSION, 4)
})

test('a v4 worker probes, speaks v4 and answers capabilities once, cached', async () => {
  const worker = fake((request, push) => {
    if (request.op === 'version') push(ok(request.id, version(4)))
    else if (request.op === 'capabilities') push(ok(request.id, capabilitiesBody))
  })
  const client = new EngineClient(() => worker.process)
  const probed = await client.probe()
  assert.equal(probed?.protocol, 4)
  assert.equal(await client.speaksV4(), true)
  const caps = await client.capabilities()
  assert.deepEqual(caps, capabilitiesBody)
  assert.equal(await client.capabilities(), caps, 'the second call is served from cache')
  assert.equal(worker.sent.filter(r => r.op === 'capabilities').length, 1, 'capabilities was asked exactly once')
  assert.equal(worker.sent.find(r => r.op === 'capabilities')?.protocol, 4)
  await client.dispose()
})

test('a v3 worker probes fine, speaks no v4, and capabilities() sends nothing and fails nothing', async () => {
  const worker = fake((request, push) => {
    if (request.op === 'version') push(ok(request.id, version(3)))
  })
  const client = new EngineClient(() => worker.process)
  const probed = await client.probe()
  assert.equal(probed?.protocol, 3)
  assert.equal(await client.speaksV4(), false)
  assert.equal(await client.capabilities(), undefined)
  assert.equal(worker.sent.filter(r => r.op === 'capabilities').length, 0, 'no capabilities request reached a v3 worker')
  assert.equal(client.status().lastError, undefined, 'a v3 worker is not an error')
  await client.dispose()
})

test('a worker beyond the ceiling is refused with protocol_mismatch', async () => {
  const worker = fake((request, push) => {
    if (request.op === 'version') push(ok(request.id, version(5)))
  })
  const client = new EngineClient(() => worker.process)
  assert.equal(await client.probe(), undefined)
  assert.equal(client.status().lastError, 'protocol_mismatch')
  assert.equal(await client.speaksV4(), false)
  await client.dispose()
})

test('a malformed capabilities reply fails open to undefined', async () => {
  const worker = fake((request, push) => {
    if (request.op === 'version') push(ok(request.id, version(4)))
    else if (request.op === 'capabilities') push(ok(request.id, { schema: 'tameru.capabilities/1', protocol: 3, engineVersion: '2.0.0', features: [] }))
  })
  const client = new EngineClient(() => worker.process)
  assert.equal(await client.speaksV4(), true)
  assert.equal(await client.capabilities(), undefined, 'protocol 3 in a capabilities body is not negotiable upward')
  assert.equal(client.status().lastError, undefined, 'a malformed body is not an engine error')
  await client.dispose()
})

test('a capabilities error reply fails open without counting as a failure', async () => {
  const worker = fake((request, push) => {
    if (request.op === 'version') push(ok(request.id, version(4)))
    else if (request.op === 'capabilities') push(JSON.stringify({ id: request.id, ok: false, error: 'unknown_op' }))
  })
  const client = new EngineClient(() => worker.process)
  assert.equal(await client.capabilities(), undefined)
  assert.equal(client.status().lastError, 'unknown_op')
  await client.dispose()
})
