/**
 * The Harness's own automatic compaction trigger, read the way its backend computes it, so Tameru can act before it.
 *
 * `dsh-compaction-basic` triggers at `floor(min(window * thresholdRatio, window - output - headroom))` tokens, with documented defaults
 * 0.8 and 65,536. This mirrors that arithmetic only; the backend's own code stays untouched and is the authority.
 */

export const STOCK_THRESHOLD_RATIO = 0.8
export const STOCK_HEADROOM_TOKENS = 65_536

/** The stock tool-result pruner's defaults (`dsh-compaction-tool-result-pruner`): above 8,192 characters keep 4,096, a marker and 1,024. */
export const STOCK_PRUNE_THRESHOLD_CHARS = 8192
export const STOCK_PRUNE_CUT_CHARS = 4096 + 1024 + '\n\n[... tool result middle pruned ...]\n\n'.length

export interface StockInput {
  contextWindow: number
  /** Output tokens one request reserves (the request's own cap, else the model's default, else 0). */
  reservedCompletionTokens: number
  thresholdRatio?: number
  headroomTokens?: number
}

/** The token count at which the stock backend would start compacting, or `undefined` when its own arithmetic would reject the setup. */
export function stockThreshold(input: StockInput): number | undefined {
  const { contextWindow, reservedCompletionTokens } = input
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return undefined
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) return undefined
  const ratio = input.thresholdRatio ?? STOCK_THRESHOLD_RATIO
  const headroom = input.headroomTokens ?? STOCK_HEADROOM_TOKENS
  // A backend-configured number that is not finite (NaN, Infinity) would poison the arithmetic below
  // with NaN, and every comparison against the result silently fails — the same rejection as a bad window.
  if (!Number.isFinite(ratio) || !Number.isFinite(headroom)) return undefined
  const pressureBudget = contextWindow - reservedCompletionTokens - headroom
  if (pressureBudget <= 0) return undefined
  return Math.floor(Math.min(contextWindow * ratio, pressureBudget))
}

/** What a backend exposes of its configuration; any of it may be absent. */
export interface BackendLike {
  config?: {
    auto?: boolean
    thresholdRatio?: number
    headroomTokens?: number
    modelPolicies?: Array<{ provider: string; model: string; thresholdRatio?: number; headroomTokens?: number }>
  }
  [key: string]: unknown
}

/** The ratio and headroom the backend would use for one routed model: its per-model override, else its own setting, else the default. */
export function policyFor(backend: BackendLike | undefined, provider: string, model: string): { thresholdRatio?: number; headroomTokens?: number } {
  const config = backend?.config
  if (!config) return {}
  // `modelPolicies` reaches this as untyped config: a non-array or a non-object entry would throw, not fall back.
  const policies = Array.isArray(config.modelPolicies) ? config.modelPolicies : []
  const override = policies.find(policy => policy !== null && typeof policy === 'object' && policy.provider === provider && policy.model === model)
  const thresholdRatio = override?.thresholdRatio ?? config.thresholdRatio
  const headroomTokens = override?.headroomTokens ?? config.headroomTokens
  return {
    ...(typeof thresholdRatio === 'number' ? { thresholdRatio } : {}),
    ...(typeof headroomTokens === 'number' ? { headroomTokens } : {}),
  }
}

/**
 * True when something other than the backend itself has taken over its automatic compaction for this agent. DS Bot does this for its
 * Bots: it assigns its own functions to the engine object, shadowing the backend's. Tameru then does nothing for that agent, because
 * the other plugin is managing the context and our changes would shift the counts it relies on.
 *
 * `config.auto === false` is NOT "managed elsewhere": it means the backend's own automatic compaction is switched off, and nobody else
 * has taken it over. Standing down for it left Tameru inert in every chat of a deployment that simply turned stock compaction off, which
 * is the opposite of what it should do (it is the only thing shortening results there).
 */
export function compactionIsManagedElsewhere(backend: BackendLike | undefined): boolean {
  if (!backend) return false
  for (const method of ['compactIfNeeded', 'compactNow', 'compactRegion', 'summarize'] as const) {
    if (Object.hasOwn(backend, method)) return true
  }
  return false
}

/**
 * True when the backend's own automatic compaction (and so its tool-result pruner) will run, which is what the `at-trigger` and `hybrid`
 * policies schedule their pass against. `config.auto === false` turns it off: the threshold still marks when the backend WOULD have
 * compacted, but no cut follows, so a policy must not decline an extract for being longer than a cut that never happens. An absent config
 * is the stock default (`auto: true`).
 */
export function stockPruningEnabled(backend: BackendLike | undefined): boolean {
  return backend?.config?.auto !== false
}
