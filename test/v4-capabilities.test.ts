import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EngineClient, type WorkerProcess } from '../src/host/engine-client.ts'
import { WORKER_FLAGS } from '../src/host/process.ts'
import { MAX_PROTOCOL_VERSION, PROTOCOL_VERSION } from '../src/shared/protocol.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'vendor', 'run_worker.py')
const python = process.env.TAMERU_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
// Optional live v2 engine checkout for the end-to-end test; unset in CI, where
// the synthetic v4 worker below covers the same path self-contained.
const V2_ENGINE_SRC = process.env.TAMERU_V2_ENGINE_SRC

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

/** A real ``run_worker.py`` subprocess as a ``WorkerProcess`` (lines in, lines out). */
function pythonWorker(args: string[], env: Record<string, string> = {}): WorkerProcess {
  const child = spawn(python, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lineListeners: ((line: string) => void)[] = []
  const exitListeners: (() => void)[] = []
  let buffered = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffered += chunk
    let at = buffered.indexOf('\n')
    while (at >= 0) {
      const line = buffered.slice(0, at)
      buffered = buffered.slice(at + 1)
      if (line) for (const listener of lineListeners) listener(line)
      at = buffered.indexOf('\n')
    }
  })
  child.on('exit', () => { for (const listener of exitListeners) listener() })
  child.on('error', () => { for (const listener of exitListeners) listener() })
  return {
    send: line => { child.stdin.write(`${line}\n`) },
    onLine: listener => { lineListeners.push(listener) },
    onExit: listener => { exitListeners.push(listener) },
    kill: () => { child.kill() },
  }
}

/** One request/response pair against a raw worker (bypasses EngineClient's id map). */
function ask(worker: WorkerProcess, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply for op ${String(request.op)}`)), 30_000)
    worker.onLine(line => {
      let reply: Record<string, unknown>
      try {
        reply = JSON.parse(line)
      } catch {
        return
      }
      if (reply.id === request.id) {
        clearTimeout(timer)
        resolve(reply)
      }
    })
    worker.send(JSON.stringify(request))
  })
}

test('the real vendored v1.10.x worker reports protocol 3 and refuses capabilities', { timeout: 60_000 }, async () => {
  const client = new EngineClient(() => pythonWorker([...WORKER_FLAGS, script]), { timeoutMs: 30_000, startupMs: 30_000 })
  try {
    const probed = await client.probe()
    assert.equal(probed?.protocol, 3)
    assert.equal(await client.speaksV4(), false)
    assert.equal(await client.capabilities(), undefined)
    assert.equal(client.status().lastError, undefined, 'a v1 worker is not an error')
  } finally {
    await client.dispose()
  }
})

const V4_STUB = `"""Minimal tameru.protocol.v4 for the synthetic worker test."""
PROTOCOL_V4_VERSION = 4
CAPABILITIES_SCHEMA = "tameru.capabilities/1"


def capabilities_response():
    return {
        "schema": CAPABILITIES_SCHEMA,
        "protocol_versions": [1, 2, 3, 4],
        "supported_ops": [
            "capabilities", "compress", "plan", "version", "ping", "shutdown",
            "ingest", "stats", "step", "restore",
        ],
        "engine_version": "1.10.0",
        "python_version": "3.13",
        "supports_raw_json_surrogates": True,
        "supports_idempotency": False,
    }
`

test('a synthetic v4 engine worker advertises only the ops it dispatches', { timeout: 60_000 }, async () => {
  // run_worker.py + the vendored v1.10.x tree, with protocol.py promoted to a
  // package holding a minimal v4 module — the same shape a real v2 vendored
  // tree has, so `from tameru.protocol import v4` resolves for real.
  const home = mkdtempSync(join(tmpdir(), 'tameru-v4s-'))
  try {
    cpSync(script, join(home, 'run_worker.py'))
    cpSync(join(root, 'vendor', 'tameru'), join(home, 'tameru'), {
      recursive: true,
      filter: src => !src.split(/[\\/]/).includes('__pycache__'),
    })
    // v1.10.x ships ``tameru/protocol.py`` as a module whose relative imports
    // need ``.`` = ``tameru``; a real v2 tree has ``tameru/protocol/`` as a
    // package. Renaming the module keeps its imports working, and the shim
    // ``__init__`` re-exports it so ``from tameru import protocol`` is unchanged.
    renameSync(join(home, 'tameru', 'protocol.py'), join(home, 'tameru', 'protocol_v1.py'))
    mkdirSync(join(home, 'tameru', 'protocol'))
    writeFileSync(join(home, 'tameru', 'protocol', '__init__.py'), 'from tameru.protocol_v1 import *\n')
    writeFileSync(join(home, 'tameru', 'protocol', 'v4.py'), V4_STUB)
    const worker = pythonWorker([...WORKER_FLAGS, join(home, 'run_worker.py')])
    const client = new EngineClient(() => worker, { timeoutMs: 30_000, startupMs: 30_000 })
    try {
      assert.equal((await client.probe())?.protocol, 4)
      assert.equal(await client.speaksV4(), true)
      const caps = await client.capabilities()
      assert.deepEqual(caps?.features, ['compress', 'plan', 'capabilities', 'version', 'ping', 'shutdown'])
      for (const [index, op] of (caps?.features ?? []).entries()) {
        const request: Record<string, unknown> = { id: 200 + index, op }
        if (op === 'compress') Object.assign(request, { text: 'hello world', query: 'q' })
        if (op === 'capabilities') request.protocol = 4
        const reply = await ask(worker, request)
        assert.notEqual(reply.error, 'unknown_op', `advertised op ${op} answered unknown_op`)
      }
    } finally {
      await client.dispose()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the real v2 engine worker reports protocol 4 and advertises only dispatched ops', { timeout: 90_000 }, async t => {
  if (!V2_ENGINE_SRC || !existsSync(join(V2_ENGINE_SRC, 'tameru', 'api.py'))) {
    t.skip('TAMERU_V2_ENGINE_SRC is not set to a v2 engine src tree')
    return
  }
  // run_worker.py resolves ``import tameru`` from its own directory first, so a
  // copy in an empty temp dir lets PYTHONPATH supply the real v2 engine.
  const home = mkdtempSync(join(tmpdir(), 'tameru-v4-'))
  const workerScript = join(home, 'run_worker.py')
  cpSync(script, workerScript)
  const worker = pythonWorker(['-B', workerScript], { PYTHONPATH: V2_ENGINE_SRC })
  const client = new EngineClient(() => worker, { timeoutMs: 30_000, startupMs: 30_000 })
  try {
    const probed = await client.probe()
    assert.equal(probed?.protocol, 4, 'version reports the v4 ceiling on a v2 engine')
    assert.equal(await client.speaksV4(), true)
    const caps = await client.capabilities()
    assert.equal(caps?.schema, 'tameru.capabilities/1')
    assert.equal(caps?.protocol, 4)
    assert.deepEqual(caps?.features, ['compress', 'plan', 'capabilities', 'version', 'ping', 'shutdown'])
    // every advertised op is actually dispatched by handle(), not unknown_op
    for (const [index, op] of (caps?.features ?? []).entries()) {
      const request: Record<string, unknown> = { id: 100 + index, op }
      if (op === 'compress') Object.assign(request, { text: 'hello world', query: 'q' })
      if (op === 'capabilities') request.protocol = 4
      const reply = await ask(worker, request)
      assert.notEqual(reply.error, 'unknown_op', `advertised op ${op} answered unknown_op`)
    }
  } finally {
    await client.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
