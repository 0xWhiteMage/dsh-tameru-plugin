/**
 * `policy: 'plan'` (beta): at the moment the Harness's own pruner is about to cut, the engine's `plan()` covers every result
 * stock would cut — `extract` when the candidate passes the hard vetoes and the EV rule and fits the stock cut, `stub` (the
 * stock head/marker/tail cut itself, byte-identical, see stub.ts) otherwise. The act covers the whole cut set at once, so
 * nothing stock would cut is left behind when the prompt drops under the trigger. The host-specific numbers live only here:
 * the stock pruner's config, the trigger, `n_eff` from the session's own growth, the DSH hard vetoes.
 */
import type { EngineClient } from './engine-client.ts'
import {
  ANCHOR_ERRORS,
  ENGINE_PRESET,
  PASS_BUDGET_MS,
  PRECOMPUTE_MAX,
  rememberExtract,
  REDACT_SECRETS,
  SCREENED_WITHHELD,
  TOO_LARGE_CHARS,
  appendPricedReplacement,
  compactionOpen,
  itemKey,
  overWireCap,
  readSurface,
  shortenedText,
  tooLargeText,
  type Applied,
  type MeterLike,
  type PassEvent,
  type PassOutcome,
  type SessionLike,
} from './shorten.ts'
import { codePointLength, measureContent, pruneContent, stockKeptChars, type StockPruneConfig } from './stub.ts'
import { RESTORE_REPLIES, isStockCut, isTameruReplacement, rootOf } from './originals.ts'
import {
  KEPT_PREFIX,
  READ_TOOL,
  RESTORED_PREFIX,
  SHORTENED_PREFIX,
  buildQuery,
  contentBlocks,
  hasSpillNotice,
  queryPartsFor,
  textOnly,
  type Message,
  type SessionEvent,
} from './messages.ts'
import type { CompressRequest, CompressResult, PlanCandidate, PlanItem, PlanReply, PlanRequest } from '../shared/protocol.ts'

/** What a plan pass needs of the engine client: `compress` for candidates, `plan` (protocol 3) for the moment itself. */
export type PlanClient = Pick<EngineClient, 'compress'> & Partial<Pick<EngineClient, 'speaksV2' | 'speaksV3' | 'plan'>>

export interface PlanPassContext {
  session: SessionLike
  meter: MeterLike
  client: PlanClient
  header: unknown
  /** Tokens at which this pass acts: the Harness's own trigger. */
  activationTokens: number
  /** The stock pruner's config (the Harness's defaults unless told otherwise). */
  stockPruner: StockPruneConfig
  /** The EV rule's inputs: which price profile and which strength. */
  ev: { priceProfile: string; strength: 'less' | 'normal' | 'more' }
  /** Steps since the last plan act (the hysteresis input `K` compares it to). */
  stepsSinceLastAct?: number
  /** Mean tokens the session's prompt grew per step; absent or non-positive when unknown (`n_eff` takes the full horizon). */
  meanStepTokens?: number
  declined?: Set<string>
  reasons?: Record<string, number>
  observe?: (event: PassEvent) => void
  signal?: AbortSignal
  /** A second worker for precomputed extracts (see `PassContext.bgClient`). */
  bgClient?: PlanClient
  /** Extract results by item key; consulted before the inline call. Shared with `shortenPass`. */
  extractCache?: Map<string, Promise<CompressResult | undefined>>
}

const PLAN_K = 3
const N_EFF_MAX = 200
/** The wire's risk vocabulary; an answer outside it is carried as `high` (fail-safe, never a host decision). */
const RISK_LEVELS = new Set(['low', 'medium', 'high'])
/** The engine's own ceiling for a plan count (`protocol.MAX_PLAN_TOKENS`); a candidate above it rejects the whole request. */
const MAX_PLAN_TOKENS = 1_000_000_000

interface PlannedItem {
  seq: number
  index: number
  event: SessionEvent
  message: Message
  /** The seq of the original result: own seq, unless it is a restored result being shortened again (as findCandidates). */
  origin: number
  /** The text a candidate would be extracted from; `undefined` when no text is extractable at all. */
  text: string | undefined
  chars: number
  /** What stock does to this result: `cut` when it is over the pruner's threshold, `keep` otherwise. */
  stockAction: 'cut' | 'keep'
  stubContent?: unknown[]
  stubTokens?: number
  /** Set when the engine answered for this item. */
  extract?: {
    newText: string
    replacement: Message
    beforeTokens: number
    afterTokens: number
    confidence: number | null
    failOpen: boolean
    risk: 'low' | 'medium' | 'high'
    factLinesDropped: number
    screened: boolean
  }
  /** What the ask came to: `answered` the engine gave a result, else why there is no candidate. */
  ask?: 'answered' | 'sanitized' | 'not_enough_tokens' | 'too_large'
}

/** One pass at the trigger. Never throws: a problem here must never cost the user a turn. */
export async function planPass(pass: PlanPassContext): Promise<PassOutcome> {
  const { session, meter, client, stockPruner: config } = pass
  if (pass.signal?.aborted) return { kind: 'skipped', reason: 'aborted' }
  const started = Date.now()
  const remaining = () => Math.max(0, PASS_BUDGET_MS - (Date.now() - started))
  if ((await client.speaksV3?.(remaining())) !== true) return { kind: 'skipped', reason: 'engine_unavailable' }
  const measurement = meter.measure(session, pass.header)
  if (measurement.totalTokens < pass.activationTokens) return { kind: 'skipped', reason: 'below_activation' }
  if (compactionOpen(session)) return { kind: 'skipped', reason: 'compaction_open' }
  const entries = readSurface(session)
  const tokensOf = new Map(measurement.nodes.map(node => [node.seq, node.heuristicTokens]))
  const keptChars = stockKeptChars(config)
  // `reason` can come from the worker's own reply text (`stub:${action.reason}`), so it is bounded here: an unbounded key made the
  // `/tameru` status line thousands of characters long (12 keys of 505 characters gave a 6,058-character line). Distinct keys are capped
  // too, so a hostile worker cannot grow the record without limit.
  const MAX_REASON_CHARS = 60
  const MAX_REASON_KEYS = 40
  const note = (reason: string): void => {
    if (!pass.reasons) return
    let end = 0
    let count = 0
    let truncated = false
    for (const char of reason) {
      if (count >= MAX_REASON_CHARS) {
        truncated = true
        break
      }
      end += char.length
      count++
    }
    const key = truncated ? `${reason.slice(0, end)}…` : reason
    if (pass.reasons[key] === undefined && Object.keys(pass.reasons).length >= MAX_REASON_KEYS) {
      pass.reasons['other'] = (pass.reasons['other'] ?? 0) + 1
      return
    }
    pass.reasons[key] = (pass.reasons[key] ?? 0) + 1
  }

  // every tool result is an item; stock's cut set is its own measure (text code points over the threshold), nothing protected
  const items: PlannedItem[] = []
  const cuts: PlannedItem[] = []
  // The candidate lookup the query parts are built from, needed here so the early wire-size check sees the same request shape the later
  // guard does. It is the same array the compress requests use.
  const lookup = entries.map(({ seq, message }) => ({ seq, message }))
  for (const [index, entry] of entries.entries()) {
    if (entry.event.type !== 'tool/result') continue
    const { message } = entry
    const blocks = contentBlocks(message)
    if (blocks === undefined) continue // malformed runtime state is left exactly as it is
    const chars = measureContent(blocks)
    const item: PlannedItem = { seq: entry.seq, index, event: entry.event, message, origin: entry.seq, text: textOnly(message), chars, stockAction: chars > config.thresholdChars ? 'cut' : 'keep' }
    items.push(item)
    if (item.stockAction !== 'cut') continue
    // A result the engine cannot analyse plans to the header with its read-original reference, not a stub. Two limits apply: past 8M
    // code points the engine fails open `too_large`, and past the worker's 16 MiB line cap the request is never answered at all. The
    // second is a BYTE limit measured on the FULL request — a result of 4-byte characters under the 8M code-point ceiling can still exceed
    // it, and query parts alone can push a request over it when the text does not. Building the same shape the request will have here
    // (instead of an empty query) is what makes the early choice match the later guard.
    const text = item.text ?? ''
    const callId = item.message.toolCallId ?? item.message.source?.callId ?? ''
    const wireProbe = { text, query: '', preset: ENGINE_PRESET, anchorErrors: ANCHOR_ERRORS, redactSecrets: REDACT_SECRETS, queryParts: queryPartsFor(lookup, index, callId) }
    const overCap = chars > TOO_LARGE_CHARS || overWireCap(wireProbe)
    // The header advertises a reference `tameru_read_original` will accept, which is the ROOT of the replacement chain (the original tool
    // result), not this node. A restored result is its own event, so a header naming `entry.seq` would send the model to a reference the
    // tool rejects while the original one still worked. `readOriginal`'s own resolver is used, so the two agree by construction.
    const headerRef = rootOf(session, entry.seq)
    const stubContent = overCap
      ? [{ type: 'text', text: tooLargeText(text, headerRef) }]
      : pruneContent(blocks, config)
    if (stubContent === null) continue // chars > threshold makes a stub exist, but a missed one would leave the cut uncovered
    item.stubContent = stubContent
    item.stubTokens = meter.estimateMessage({ ...message, content: stubContent as Message['content'] })
    cuts.push(item)
  }
  if (cuts.length === 0) return { kind: 'skipped', reason: 'no_candidates' }

  // candidates: an extract per cut item, longest first within the step's time budget; the rest stay `no_candidate` stubs
  const generation = session.surface.replaceGeneration
  const callId = (item: PlannedItem): string => item.message.toolCallId ?? item.message.source?.callId ?? ''
  const sortedCuts = [...cuts].sort((a, b) => b.chars - a.chars)
  type PreparedExtract =
    | { kind: 'skip' }
    | { kind: 'too_large' }
    | { kind: 'ready'; key: string; sourceText: string; origin: number; request: CompressRequest }
  const preparedByItem = new Map<PlannedItem, PreparedExtract>()
  const prepareExtract = (item: PlannedItem): PreparedExtract => {
    const existing = preparedByItem.get(item)
    if (existing !== undefined) return existing
    const finish = (value: PreparedExtract): PreparedExtract => {
      preparedByItem.set(item, value)
      return value
    }
    const key = itemKey(item.seq, item.chars)
    const text = item.text
    if (text === undefined || hasSpillNotice(text)) return finish({ kind: 'skip' })
    const ours = isTameruReplacement(session, item.seq)
    if ((ours && (text.startsWith(KEPT_PREFIX) || text.startsWith(SHORTENED_PREFIX))) || isStockCut(session, item.seq)) return finish({ kind: 'skip' })
    let sourceText = text
    let origin = item.seq
    if (ours && text.startsWith(RESTORED_PREFIX)) {
      const sources = (item.event as unknown as { sourceEventSeqs?: number[] }).sourceEventSeqs
      const cited = sources?.[0] === undefined ? undefined : session.eventAt(sources[0])
      const citedText = cited?.type === 'tool/result' && cited.data.message ? textOnly(cited.data.message as Message) : undefined
      const replies = entries.filter(later => later.message.role === 'assistant' && later.seq > item.seq).length
      if (replies < RESTORE_REPLIES || citedText === undefined) return finish({ kind: 'skip' })
      sourceText = citedText
      origin = sources![0]!
    }
    // The header above already carries it: no engine call is sent for a result past either limit.
    if (codePointLength(sourceText) > TOO_LARGE_CHARS || overWireCap({ text: sourceText, query: '', preset: ENGINE_PRESET, anchorErrors: ANCHOR_ERRORS, redactSecrets: REDACT_SECRETS })) {
      return finish({ kind: 'too_large' })
    }
    if (item.message.isError === true || item.message.source?.name === READ_TOOL) return finish({ kind: 'skip' })
    if (pass.declined?.has(key)) return finish({ kind: 'skip' })
    const request: CompressRequest = {
      text: sourceText,
      query: buildQuery(lookup, item.index, callId(item)),
      preset: ENGINE_PRESET,
      anchorErrors: ANCHOR_ERRORS,
      redactSecrets: REDACT_SECRETS,
      queryParts: queryPartsFor(lookup, item.index, callId(item)),
      deriveSelectorQuery: true,
    }
    // The pass budget is enforced inside the call too: the remaining milliseconds cap the in-flight deadline. A request the worker
    // cannot hold (over its 16 MiB line cap) is never answered — the ordinary pass detects that and writes the read-original header
    // instead of a miss; without the same check here, the plan wrote a stock stub with no `ref=`, so the model lost its only way back
    // to the original. The cap is measured in BYTES on the FULL request (query parts included): a result under the 8M code-point limit
    // can still be over 16 MiB of UTF-8, and query parts alone can push a request over the cap when the text does not.
    if (overWireCap(request)) return finish({ kind: 'too_large' })
    return finish({ kind: 'ready', key, sourceText, origin, request })
  }
  // background extracts: the same candidates on the second worker (largest first); the fetch loop prefers what finished
  if (pass.bgClient && pass.extractCache) {
    const bg = pass.bgClient
    let fired = 0
    for (const item of sortedCuts) {
      if (fired >= PRECOMPUTE_MAX) break
      const prepared = prepareExtract(item)
      if (prepared.kind !== 'ready' || pass.extractCache.has(prepared.key)) continue
      rememberExtract(pass.extractCache, prepared.key, bg.compress(prepared.request))
      fired++
    }
  }
  for (const item of sortedCuts) {
    if (remaining() <= 0 || pass.signal?.aborted) break
    await (async () => {
      const prepared = prepareExtract(item)
      if (prepared.kind === 'too_large') {
        item.ask = 'too_large'
        return
      }
      if (prepared.kind !== 'ready') return
      const { key, sourceText, origin, request } = prepared
      item.origin = origin
      const cached = pass.extractCache?.get(key)
      let result = cached !== undefined ? await Promise.race([cached, new Promise<undefined>(done => setTimeout(done, remaining()))]) : undefined
      result ??= await client.compress(request, remaining())
      if (result === undefined) return // an engine miss is not a decline; the stub covers the item
      const screened = result.screened === true
      if (result.sanitized && !screened) {
        item.ask = 'sanitized'
        return
      }
      // Both sides are priced the same way: `tokensOf` holds the meter's per-node heuristic tokens, which are computed for the node's
      // own content, so comparing that to `estimateMessage(replacement)` compared two different scales and let a reply far longer than
      // the original pass the check. Estimating both messages here keeps the comparison honest; the node figure stays the fallback.
      const beforeTokens = meter.estimateMessage(item.message)
      // A screened result is already inside the trust boundary: if its extract cannot shrink or fit the stock cut, fall back to bounded
      // withholding (`SCREENED_WITHHELD`) rather than letting an unscreened stock stub leak flagged content back into the prompt.
      const extracts = screened ? [result.text, SCREENED_WITHHELD] : [result.text]
      let chosen: { newText: string; replacement: Message; afterTokens: number } | undefined
      for (const extract of extracts) {
        const newText = shortenedText(sourceText, extract, item.origin, result.dropped)
        if (screened && extract !== SCREENED_WITHHELD && codePointLength(newText) > keptChars) continue
        const replacement: Message = { ...item.message, content: [{ type: 'text', text: newText }] }
        const afterTokens = meter.estimateMessage(replacement)
        // A longer text is never a shortening, fail-open or not. `fail_open` means "the engine could not analyse this", not "accept
        // whatever it hands back"; the ordinary pass has no exemption here (shorten.ts:541), and exempting fail-open let a reply grow the
        // session while reporting negative freedTokens. (A `too_large` item never reaches this point: it returns above with the header.)
        if (afterTokens >= beforeTokens) continue
        chosen = { newText, replacement, afterTokens }
        break
      }
      if (!chosen) {
        item.ask = 'not_enough_tokens'
        return
      }
      item.ask = 'answered'
      item.extract = {
        newText: chosen.newText,
        replacement: chosen.replacement,
        beforeTokens,
        afterTokens: chosen.afterTokens,
        confidence: result.confidence,
        failOpen: result.failOpen,
        risk: RISK_LEVELS.has(result.risk as 'low') ? (result.risk as 'low' | 'medium' | 'high') : 'high',
        factLinesDropped: result.factLinesDropped ?? 0,
        screened,
      }
    })()
  }
  if (pass.signal?.aborted) return { kind: 'skipped', reason: 'aborted' }

  // n_eff: the steps of headroom the act buys ((trigger - prompt after all stubs) / mean growth), clamped to the input range
  const projected = measurement.totalTokens - cuts.reduce((sum, item) => sum + ((tokensOf.get(item.seq) ?? meter.estimateMessage(item.message)) - item.stubTokens!), 0)
  const headroom = pass.activationTokens - projected
  const mean = pass.meanStepTokens ?? 0
  const nEff = headroom <= 0 ? 0 : mean > 0 ? Math.min(N_EFF_MAX, headroom / mean) : N_EFF_MAX

  const candidate = (item: PlannedItem): PlanCandidate | null =>
    item.extract === undefined
      ? null
      : {
          compressedChars: codePointLength(item.extract.newText),
          tokensSaved: Math.max(0, item.extract.beforeTokens - item.extract.afterTokens),
          // The engine validates every candidate and rejects the WHOLE request on one bad field (`bad_candidate`), which silently
          // disabled the pass. These bounds are the ranges `protocol.py` accepts (`MAX_PLAN_TOKENS`, one billion), applied here so a
          // hostile reply cannot poison it: a count above the engine's own ceiling was clamped only to JavaScript's safe integer and
          // still rejected the plan.
          confidence: item.extract.confidence === null ? null : Math.min(1, Math.max(0, item.extract.confidence)),
          failOpen: item.extract.failOpen,
          risk: item.extract.risk,
          fingerprintsOk: true,
          factLinesDropped: Math.min(MAX_PLAN_TOKENS, Math.max(0, Math.floor(item.extract.factLinesDropped))),
        }
  const request: PlanRequest = {
    event: 'trigger',
    hostMode: 'prune',
    promptTokens: measurement.totalTokens,
    triggerTokens: pass.activationTokens,
    items: items.map((item): PlanItem => ({
      id: itemKey(item.seq, item.chars),
      position: item.index,
      tokens: tokensOf.get(item.seq) ?? meter.estimateMessage(item.message),
      chars: item.chars,
      ageSteps: entries.length - 1 - item.index,
      stockAction: item.stockAction,
      ...(item.stockAction === 'cut' ? { stockKeptChars: keptChars, candidate: candidate(item) } : {}),
      stratum: 'deepseek',
    })),
    cache: { warm: false, nEff },
    policy: {
      maxRisk: 'high',
      allowSanitized: false,
      minSavedRatio: 0,
      minTokensSaved: 1,
      ev: { priceProfile: pass.ev.priceProfile, lossProfile: 'replay-2026-11-21', strength: pass.ev.strength },
    },
    stepsSinceLastAct: pass.stepsSinceLastAct ?? null,
    K: PLAN_K,
    H: 0,
  }
  const planBudget = remaining()
  if (planBudget <= 0) return { kind: 'skipped', reason: 'over_budget' }
  const reply: PlanReply | undefined = await client.plan?.(request, planBudget)
  if (reply === undefined) return { kind: 'skipped', reason: remaining() <= 0 ? 'over_budget' : 'engine_unavailable' }
  if (!reply.acted) {
    note(`gate:${reply.gate}`)
    return { kind: 'skipped', reason: 'no_candidates' }
  }

  // the engine took time; write only if nothing was replaced or compacted meanwhile (the ordinary pass's re-check)
  if (session.surface.replaceGeneration !== generation || compactionOpen(session)) return { kind: 'skipped', reason: 'surface_changed' }
  const onSurface = new Set(session.surface.nodes)
  const byId = new Map(items.map(item => [itemKey(item.seq, item.chars), item]))
  const applied: Applied[] = []
  for (const action of [...reply.actions].sort((a, b) => (byId.get(a.id)?.index ?? 0) - (byId.get(b.id)?.index ?? 0))) {
    const item = byId.get(action.id)
    if (!item) continue
    const key = action.id
    if (item.stockAction === 'keep') {
      if (action.action !== 'keep') note('out_of_contract') // the plan must not touch what stock would not cut
      continue
    }
    const forcedScreened = item.extract?.screened === true
    const isExtract = forcedScreened || (action.action === 'extract' && item.extract !== undefined)
    if ((action.action !== 'extract' && action.action !== 'stub') || item.stubContent === undefined) {
      // a cut item must never be left uncovered; any other action on one is a coverage violation
      pass.observe?.({ kind: 'decline', key, reason: 'uncovered', event: 'trigger' })
      note('uncovered')
      continue
    }
    const stubText = (item.stubContent as Array<{ type: string; text?: string }>).map(b => b.text ?? '').join('')
    // the plan's verdict, recorded like the engine's own decisions; a stub's "extract" is the stub text it keeps
    const decisionReason = forcedScreened ? 'screened' : isExtract ? 'ok' : action.reason
    if (item.ask === 'answered') {
      pass.observe?.({ kind: 'decision', key, accept: isExtract, reason: decisionReason, original: item.text ?? stubText, extract: isExtract ? item.extract!.newText : stubText, event: 'trigger' })
    } else {
      pass.observe?.({ kind: 'decline', key, reason: item.ask ?? action.reason, event: 'trigger' })
    }
    note(forcedScreened ? 'screened' : isExtract ? 'ok' : `stub:${action.reason}`)
    if (!onSurface.has(item.seq)) {
      pass.observe?.({ kind: 'decline', key, reason: 'surface_changed', event: 'trigger' })
      continue
    }
    const replacement: Message = isExtract ? item.extract!.replacement : { ...item.message, content: item.stubContent as Message['content'] }
    const beforeTokens = item.extract?.beforeTokens ?? tokensOf.get(item.seq) ?? meter.estimateMessage(item.message)
    const afterTokens = isExtract ? item.extract!.afterTokens : item.stubTokens!
    try {
      // The price event and the replacement it pays for are one commit: no observer, abort or failure can land between
      // the two, and the meter subtracts the price from the replaced node.
      const written = appendPricedReplacement(
        session,
        {
          shadowedRange: { start: item.seq, end: item.seq },
          shadowedSeqs: [item.seq],
          shadowedTokenCount: meter.estimateMessage(item.message),
        },
        { ...(item.event as { data: unknown }).data, message: replacement },
        { surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq }, sourceEventSeqs: isExtract ? (item.origin === item.seq ? [item.seq] : [item.origin, item.seq]) : [item.seq] },
      )
      pass.observe?.({ kind: 'applied', key, origin: item.origin, event: 'trigger' })
      applied.push({ originalSeq: item.seq, replacementSeq: written.seq, toolName: item.message.source?.name ?? '', beforeTokens, afterTokens })
    } catch {
      break // what was written is a complete pair; stop before anything half-written
    }
  }
  if (applied.length === 0) return { kind: 'skipped', reason: 'surface_changed' }
  // Coverage is total by construction (the contract at the top of this file), so a cut item the reply never named is a violation, not a
  // quiet omission: it stays in full with nothing recorded. Count it like the uncovered case above.
  const named = new Set(reply.actions.map(action => action.id))
  for (const cut of cuts) {
    const id = itemKey(cut.seq, cut.chars)
    if (!named.has(id)) {
      note('uncovered')
      pass.observe?.({ kind: 'decline', key: id, reason: 'uncovered', event: 'trigger' })
    }
  }
  return { kind: 'applied', applied, freedTokens: applied.reduce((sum, a) => sum + (a.beforeTokens - a.afterTokens), 0), candidates: cuts.length }
}
