import {
  MAX_PROTOCOL_VERSION,
  OLDEST_PROTOCOL,
  PROTOCOL_VERSION,
  capabilitiesToWire,
  fromWireCapabilities,
  fromWirePlan,
  fromWireResult,
  fromWireVersion,
  planToWire,
  toWire,
  type CompressRequest,
  type CompressResult,
  type PlanReply,
  type PlanRequest,
  type WorkerCapabilities,
  type WorkerStatus,
  type WorkerVersion,
} from '../shared/protocol.ts'
import { TOO_LARGE_LINE_ERROR } from './process.ts'

/** A running worker, however it was started: lines in, lines out. */
export interface WorkerProcess {
  /** Write one line (the newline is added by the caller). */
  send(line: string): void
  onLine(listener: (line: string) => void): void
  /** Called once when the process is gone, for any reason. */
  onExit(listener: () => void): void
  kill(): void
}

export type Spawn = () => Promise<WorkerProcess> | WorkerProcess

export interface EngineClientOptions {
  /** How long one request may take before it counts as a failure. */
  timeoutMs?: number
  /** This many failures within `windowMs` turns the worker off until `reset()`. */
  maxFailures?: number
  windowMs?: number
  /** Extra time the first request to a newly started worker gets (interpreter start and engine import). */
  startupMs?: number
  /** How long the engine rests after it was turned off by repeated failures before it is tried again. */
  cooldownMs?: number
  /** Host steps while disabled after which the worker is retried, whichever of this or `cooldownMs` comes first. */
  recoverySteps?: number
  /** Maximum number of requests allowed to wait in the serial queue before new callers fail open immediately. */
  maxQueue?: number
  now?: () => number
}

interface Pending {
  resolve: (reply: Record<string, unknown> | undefined) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Talks to one long-lived worker. It fails open: every method resolves, and a request that cannot be answered resolves to
 * `undefined`, which the caller reads as "leave the original as it is". No promise here ever rejects.
 */
export class EngineClient {
  private readonly timeoutMs: number
  private readonly maxFailures: number
  private readonly windowMs: number
  private readonly now: () => number
  private worker: WorkerProcess | undefined
  private starting: Promise<WorkerProcess | undefined> | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private failures: number[] = []
  private disabled = false
  private disposed = false
  private lastError: string | undefined
  private version: WorkerVersion | undefined
  private caps: WorkerCapabilities | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private disabledAt = 0
  private readonly startupMs: number
  private readonly cooldownMs: number
  private readonly recoverySteps: number
  private readonly maxQueue: number
  private queued = 0
  private disabledSteps = 0

  private readonly spawn: Spawn

  constructor(spawn: Spawn, options: EngineClientOptions = {}) {
    this.spawn = spawn
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.maxFailures = options.maxFailures ?? 3
    this.windowMs = options.windowMs ?? 60_000
    this.now = options.now ?? Date.now
    this.startupMs = options.startupMs ?? 15_000
    this.cooldownMs = options.cooldownMs ?? 60_000
    this.recoverySteps = options.recoverySteps ?? 20
    this.maxQueue = options.maxQueue ?? 64
  }

  status(): WorkerStatus {
    return {
      state: this.disabled || this.disposed ? 'disabled' : this.worker ? 'running' : 'idle',
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.version ? { version: this.version } : {}),
    }
  }

  /** One host step went by: counts toward the end of a rest while the engine is disabled. */
  noteStep(): void {
    if (this.disabled) this.disabledSteps++
  }

  /** Start answering requests again after the worker was turned off by repeated failures. */
  reset(): void {
    this.disabled = false
    this.disabledSteps = 0
    this.failures = []
    this.lastError = undefined
    this.caps = undefined
  }

  /**
   * True when the worker speaks protocol 2 (engine 1.10.0 and later). Asks until the worker has answered once, and answers false
   * when it cannot say.
   */
  async speaksV2(maxMs?: number): Promise<boolean> {
    return this.speaksProtocol(2, maxMs)
  }

  /** True when the worker speaks protocol 3 (selector queries and `plan` requests). */
  async speaksV3(maxMs?: number): Promise<boolean> {
    return this.speaksProtocol(3, maxMs)
  }

  /** True when the worker speaks protocol 4 (capability negotiation). */
  async speaksV4(): Promise<boolean> {
    return this.speaksProtocol(4)
  }

  /**
   * The worker's `tameru.capabilities/1` reply, cached after the first successful read.
   * `undefined` on a v3-or-older worker (the `capabilities` op is never sent, so no failure is
   * possible) or on any malformed reply: capability negotiation fails open like everything else here.
   */
  async capabilities(): Promise<WorkerCapabilities | undefined> {
    if (!(await this.speaksV4())) return undefined
    if (this.caps !== undefined) return this.caps
    const reply = await this.call(id => capabilitiesToWire(id))
    const result = reply?.ok === true ? (reply.result as Record<string, unknown> | undefined) : undefined
    if (reply && reply.ok !== true) this.note(typeof reply.error === 'string' ? reply.error : 'error_reply', false)
    const caps = result ? fromWireCapabilities(result) : undefined
    if (caps !== undefined) this.caps = caps
    return caps
  }

  private async speaksProtocol(version: number, maxMs?: number): Promise<boolean> {
    if (maxMs !== undefined && maxMs <= 0) return (this.version?.protocol ?? OLDEST_PROTOCOL) >= version
    // No attempt limit here: a worker that will not start or answer is rested by `callNow`, and only a call that gets there can end
    // that rest.
    if (this.version === undefined) await this.probe(maxMs)
    return (this.version?.protocol ?? OLDEST_PROTOCOL) >= version
  }

  /**
   * Version 2 fields (preset, anchorErrors, redactSecrets, queryParts, policy) go out only when the worker reported protocol 2; to
   * a worker that reported 1 they are left out and the request is a version 1 request. A request for redaction is not sent at all
   * while the protocol is unknown: leaving the field out would drop the redaction silently. The caller reads `result.decision`
   * to know whether the engine decided.
   */
  async compress(request: CompressRequest, maxMs?: number): Promise<CompressResult | undefined> {
    const wantsV2 = request.preset !== undefined || request.anchorErrors !== undefined || request.redactSecrets !== undefined || request.queryParts !== undefined || request.policy !== undefined || request.deriveSelectorQuery !== undefined
    // a caller may cap the WHOLE call (`maxMs`, the pass's remaining budget), protocol probe and worker startup included
    if (maxMs !== undefined && maxMs <= 0) return undefined
    const started = Date.now()
    const left = (): number | undefined => maxMs === undefined ? undefined : Math.max(0, maxMs - (Date.now() - started))
    const protocol = request.deriveSelectorQuery !== undefined && (await this.speaksV3(left())) ? PROTOCOL_VERSION
      : wantsV2 && (await this.speaksV2(left())) ? 2 : OLDEST_PROTOCOL
    if (request.redactSecrets && this.version === undefined) return undefined
    const remaining = left()
    if (remaining !== undefined && remaining <= 0) return undefined
    // a big text takes longer to read: the deadline grows with it, so a healthy worker is not killed for a large result
    const extraMs = Math.ceil(request.text.length / 50)
    const reply = await this.call(id => toWire(id, request, protocol), extraMs, remaining)
    const result = reply?.ok === true ? (reply.result as Record<string, unknown> | undefined) : undefined
    if (reply && reply.ok !== true) this.note(typeof reply.error === 'string' ? reply.error : 'error_reply', false)
    return result ? fromWireResult(result) : undefined
  }

  /**
   * A `plan` request (protocol 3): the pure planner over the items the host describes. `undefined` when the worker
   * cannot answer — the caller treats that like every other engine miss (leave everything as it is).
   */
  async plan(request: PlanRequest, maxMs?: number): Promise<PlanReply | undefined> {
    // a caller may cap the WHOLE call (`maxMs`, the pass's remaining budget), protocol probe and worker startup included
    if (maxMs !== undefined && maxMs <= 0) return undefined
    const started = Date.now()
    const left = (): number | undefined => maxMs === undefined ? undefined : Math.max(0, maxMs - (Date.now() - started))
    if (!(await this.speaksV3(left()))) {
      const remaining = left()
      if (remaining !== undefined && remaining <= 0) return undefined
      if (this.version !== undefined || maxMs === undefined) this.note('no_protocol_3', false)
      return undefined
    }
    const remaining = left()
    if (remaining !== undefined && remaining <= 0) return undefined
    const reply = await this.call(id => planToWire(id, request), 0, remaining)
    const result = reply?.ok === true ? (reply.result as Record<string, unknown> | undefined) : undefined
    if (reply && reply.ok !== true) this.note(typeof reply.error === 'string' ? reply.error : 'error_reply', false)
    return result ? fromWirePlan(result) : undefined
  }

  async probe(maxMs?: number): Promise<WorkerVersion | undefined> {
    const reply = await this.call(id => ({ id, op: 'version' }), 0, maxMs)
    const result = reply?.ok === true ? (reply.result as Record<string, unknown> | undefined) : undefined
    const version = result ? fromWireVersion(result) : undefined
    if (version) {
      if (version.protocol < OLDEST_PROTOCOL || version.protocol > MAX_PROTOCOL_VERSION) {
        this.note('protocol_mismatch', true)
        return undefined
      }
      this.version = version
    }
    return version
  }

  /** Ask the worker to end, then make sure it is gone. Safe to call twice. */
  async dispose(): Promise<void> {
    this.disposed = true
    const worker = this.worker
    this.worker = undefined
    this.starting = undefined
    this.settleAll()
    if (worker) {
      try {
        worker.send(JSON.stringify({ id: 0, op: 'shutdown' }))
      } catch {
        // the process may already be gone
      }
      try {
        worker.kill()
      } catch {
        // already gone
      }
    }
  }

  /**
   * Requests go to the worker one at a time: it answers one at a time anyway, and this way each request's deadline covers only its own
   * work, so one slow request cannot fail the ones queued behind it.
   */
  private call(build: (id: number) => Record<string, unknown>, extraMs = 0, capMs?: number): Promise<Record<string, unknown> | undefined> {
    if (this.disposed) return Promise.resolve(undefined)
    if (this.queued >= this.maxQueue) {
      this.note('queue_full', false)
      return Promise.resolve(undefined)
    }
    this.queued++
    // Requests are serial. Make the cap a deadline NOW so time spent queued behind another call counts against it too.
    const deadlineMs = capMs === undefined ? undefined : Date.now() + capMs
    const run = this.tail.then(() => this.callNow(build, extraMs, deadlineMs)).finally(() => {
      this.queued--
    })
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async callNow(build: (id: number) => Record<string, unknown>, extraMs = 0, deadlineMs?: number): Promise<Record<string, unknown> | undefined> {
    const capMs = deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - Date.now())
    if (this.disposed || (capMs !== undefined && capMs <= 0)) return undefined
    // after repeated failures the engine rests, then is tried again: a bad minute must not switch it off until the
    // Harness restarts. The rest ends after `recoverySteps` host steps or `cooldownMs`, whichever comes first — a
    // disable lasting the whole session after transient contention is too harsh. Steps come from the host's
    // `noteStep()`, not engine calls: one step can make many calls, and counting calls could end the rest inside
    // the step that caused it.
    if (this.disabled) {
      if (this.disabledSteps < this.recoverySteps && this.now() - this.disabledAt < this.cooldownMs) return undefined
      this.reset()
      // a single trial: one more failure rests the engine again at once
      this.failures = Array.from({ length: Math.max(0, this.maxFailures - 1) }, () => this.now())
    }
    const fresh = this.worker === undefined
    const worker = await this.ensureWorker()
    if (!worker) return undefined
    const id = this.nextId++
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.note('timeout', true)
        this.drop(worker)
        resolve(undefined)
      }, Math.min(this.timeoutMs + extraMs + (fresh ? this.startupMs : 0), capMs ?? Number.POSITIVE_INFINITY))
      this.pending.set(id, { resolve, timer })
      try {
        worker.send(JSON.stringify(build(id)))
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        this.note('write_failed', true)
        this.drop(worker)
        resolve(undefined)
      }
    })
  }

  private ensureWorker(): Promise<WorkerProcess | undefined> {
    if (this.worker) return Promise.resolve(this.worker)
    this.starting ??= (async () => {
      try {
        const worker = await this.spawn()
        if (this.disposed) {
          worker.kill()
          return undefined
        }
        worker.onLine(line => {
          if (this.worker === worker) this.onLine(line)
        })
        worker.onExit(() => this.onExit(worker))
        this.worker = worker
        return worker
      } catch {
        this.note('spawn_failed', true)
        return undefined
      } finally {
        this.starting = undefined
      }
    })()
    return this.starting
  }

  private onLine(line: string): void {
    let reply: unknown
    try {
      reply = JSON.parse(line)
    } catch {
      this.note('bad_reply', true)
      return
    }
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) return
    const record = reply as Record<string, unknown>
    // the host's own line splitter reports a reply it would not hold: the worker is misbehaving, so it counts and is replaced
    if (record.id === null && record.error === TOO_LARGE_LINE_ERROR) {
      this.note(TOO_LARGE_LINE_ERROR, true)
      if (this.worker) this.drop(this.worker)
      return
    }
    // The worker answers a line it could not read (bad JSON, too large) with no id. Requests are serial, so that reply belongs to the
    // one request in flight: it fails alone and at once, instead of waiting out its deadline and taking the worker with it.
    const id = typeof record.id === 'number' ? record.id : record.id === null && record.ok === false && this.pending.size === 1 ? [...this.pending.keys()][0] : undefined
    const pending = id === undefined ? undefined : this.pending.get(id)
    if (!pending || id === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve(record)
  }

  private onExit(worker: WorkerProcess): void {
    if (this.worker !== worker) return
    this.worker = undefined
    if (!this.disposed) this.note('worker_exited', true)
    this.settleAll()
  }

  private drop(worker: WorkerProcess): void {
    if (this.worker === worker) this.worker = undefined
    try {
      worker.kill()
    } catch {
      // already gone
    }
    this.settleAll()
  }

  private settleAll(): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.resolve(undefined)
    }
    this.pending.clear()
  }

  private note(code: string, countsAsFailure: boolean): void {
    this.lastError = code
    if (!countsAsFailure) return
    const at = this.now()
    this.failures = [...this.failures.filter(time => at - time < this.windowMs), at]
    if (this.failures.length >= this.maxFailures && !this.disabled) {
      this.disabled = true
      this.disabledAt = at
      if (this.worker) this.drop(this.worker)
    }
  }
}
