// The bar's decisions, with no React and no DOM, so they can be tested directly. The rules are docs/PLUGIN-UI.md in the engine repository.

import { BETA_DEFAULT, INCUMBENT, POLICIES, STRENGTHS, strengthFor, type Policy, type StrengthId, type StrengthLabel } from '../shared/settings-table.ts'

export type Json = Record<string, any>

/** Unicode code points, the same unit the host's pin limits use. Keep semantically identical to `codePointLength` in `src/host/stub.ts`; iterative because pasted pin text can be large. */
export const pinChars = (text: string): number => {
  let count = 0
  let index = 0
  while (index < text.length) {
    const lead = text.charCodeAt(index)
    const trail = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
    index += (lead & 0xfc00) === 0xd800 && (trail & 0xfc00) === 0xdc00 ? 2 : 1
    count++
  }
  return count
}

/** `<1K` below a thousand characters, whole K up to 999,999, whole M above. Always short enough for a 40 px column. */
export function compactChars(chars: number): string {
  if (!Number.isFinite(chars) || chars < 0) return '<1K'
  if (chars < 1000) return '<1K'
  const thousands = Math.round(chars / 1000)
  if (thousands < 1000) return `${thousands}K`
  return `${Math.round(chars / 1_000_000)}M`
}

export { STRENGTHS }
export type { StrengthId, StrengthLabel }

/**
 * The strength label, from the host's resolved `effective` object only (state.effective). Nothing is guessed: an object without the keys
 * the label needs gives `null`, and the bar then shows no strength rather than a default it cannot vouch for.
 */
export function strengthOf(effective: Json | null | undefined): StrengthLabel | null {
  if (!effective || typeof effective !== 'object') return null
  const { shorten, policy, minConfidence } = effective
  if (typeof shorten !== 'boolean' || !(POLICIES as readonly unknown[]).includes(policy) || typeof minConfidence !== 'number') return null
  return strengthFor(shorten, policy as Policy, minConfidence)
}

/** True when the host says the beta channel is in force. */
export const isBeta = (effective: Json | null | undefined): boolean => effective?.channel === 'beta'

/** The settings change that puts a strength in force. Any strength but Off also switches shortening back on and forces `every-step`:
 *  without the policy a beta trigger policy would leave the picked strength resolving as Custom. */
export function strengthPatch(id: StrengthId): Json {
  const strength = STRENGTHS.find(candidate => candidate.id === id)
  return strength && 'minConfidence' in strength ? { shorten: true, policy: 'every-step', minConfidence: strength.minConfidence } : { shorten: false }
}

export type StrengthSettings = { shorten: boolean; channel: string; policy: string; gate: number }

/**
 * Switching to `stable` resets beta-only policies to `every-step` (matching the disabled policy buttons), and restores the
 * stored/stable confidence gate when the displayed gate was only the unset beta `at-trigger` default (`0`).
 */
export function switchChannel(
  current: StrengthSettings,
  nextChannel: string,
  base: StrengthSettings,
  storedGate?: number,
): StrengthSettings {
  if (nextChannel === current.channel) return current
  if (nextChannel === 'stable') {
    const stableGate = typeof storedGate === 'number' ? storedGate : INCUMBENT.minConfidence
    const wasUnsetBetaGate =
      base.channel === 'beta' &&
      base.policy === BETA_DEFAULT.policy &&
      Math.abs(base.gate - BETA_DEFAULT.triggerMinConfidence) <= 1e-9 &&
      Math.abs(current.gate - base.gate) <= 1e-9 &&
      Math.abs(stableGate - base.gate) > 1e-9
    return { ...current, channel: 'stable', policy: INCUMBENT.policy, gate: wasUnsetBetaGate ? stableGate : current.gate }
  }
  return { ...current, channel: nextChannel }
}

/** A channel switch rewrites every displayed control: beta/stable supply different defaults for unset policy and gate, so a sparse patch would not apply the configuration the user saw. A policy switch also writes `minConfidence` because beta `at-trigger` defaults an unset gate to 0 while other policies default to 0.7. Otherwise write only the control that changed. */
export function settingsPatch(base: StrengthSettings, next: StrengthSettings): Json {
  const policy = next.channel === 'stable' ? INCUMBENT.policy : next.policy
  if (next.channel !== base.channel) return { shorten: next.shorten, channel: next.channel, policy, minConfidence: next.gate }
  const patch: Json = {}
  if (next.shorten !== base.shorten) patch.shorten = next.shorten
  if (policy !== base.policy) {
    patch.policy = policy
    patch.minConfidence = next.gate
  }
  if (Math.abs(next.gate - base.gate) > 1e-9) patch.minConfidence = next.gate
  return patch
}

export type Tone = 'idle' | 'working' | 'off' | 'problem'
export type Status = {
  key: 'loading' | 'notConnected' | 'notRunning' | 'notRunningRetrying' | 'problem' | 'waiting' | 'off' | 'shortened' | 'keptOnly' | 'idleUntil' | 'idle'
  tone: Tone
  n?: number
  percent?: number
}

/** The outputs the AI sees right now. A summary that replaced a result takes it out of every count and list. */
export const liveItems = (state: Json): Json[] => (Array.isArray(state.items) ? state.items.filter((item: Json) => item?.onSurface) : [])

/** The chat's pinned lines, with the same tolerance as `liveItems`: an answer that holds no list of strings reads as empty. Each entry keeps its server position so removing it still names the right pin. */
export const pinsOf = (state: Json | null | undefined): Array<{ text: string; position: number }> =>
  (Array.isArray(state?.pins) ? state.pins : []).flatMap((pin: unknown, i: number) => (typeof pin === 'string' ? [{ text: pin, position: i + 1 }] : []))

/** Shortened (including ones waiting for the next step) and held in full (kept, or restored for a few replies). The one definition behind every count. */
export function groupsOf(state: Json | null): { shortened: Json[]; kept: Json[] } {
  const items = state?.live ? liveItems(state) : []
  return { shortened: items.filter(item => item.state === 'shortened'), kept: items.filter(item => item.state === 'kept' || item.state === 'restored') }
}

/** The one phrase on the bar: the most important true thing wins. Never a claim about money or tokens saved, never raw error text. */
export function statusOf(state: Json | null, failed: boolean, problem: boolean): Status {
  if (failed) return { key: 'notConnected', tone: 'problem' }
  if (!state) return { key: 'loading', tone: 'idle' }
  if (state.live === false) return { key: 'idle', tone: 'idle' }
  if (!state.python) return { key: 'notRunning', tone: 'problem' }
  if (state.engine?.state === 'disabled') return { key: 'notRunningRetrying', tone: 'problem' }
  if (problem || (typeof state.failure === 'string' && state.failure)) return { key: 'problem', tone: 'problem' }
  if (state.chat?.pending > 0) return { key: 'waiting', tone: 'working', n: state.chat.pending }
  if (strengthOf(state.effective) === 'off') return { key: 'off', tone: 'off' }
  const { shortened, kept } = groupsOf(state)
  if (shortened.length > 0) return { key: 'shortened', tone: 'idle', n: shortened.length }
  if (kept.length > 0) return { key: 'keptOnly', tone: 'idle', n: kept.length }
  const gauge = state.gauge
  if (gauge && gauge.contextWindow > 0 && gauge.tokens < gauge.startsAt) return { key: 'idleUntil', tone: 'idle', percent: Math.round((gauge.startsAt / gauge.contextWindow) * 100) }
  return { key: 'idle', tone: 'idle' }
}

export type ProblemBanner =
  | { key: 'notConnected' | 'notRunning' | 'notRunningRetrying' }
  | { key: 'problem'; detail: string }

/** The problem banner(s) inside the card: an action or host error is never hidden by a missing Python or resting engine. */
export function problemBanners(
  status: Status,
  state: Json | null,
  problem: { kind: string; raw: string } | null,
): ProblemBanner[] {
  const banners: ProblemBanner[] = []
  const live = state?.live === true
  const detail = live ? (problem?.raw ?? (typeof state?.failure === 'string' && state.failure ? state.failure : undefined)) : undefined
  if (detail !== undefined) banners.push({ key: 'problem', detail })
  if (status.key === 'notConnected' || status.key === 'notRunning' || status.key === 'notRunningRetrying') {
    banners.push({ key: status.key })
  }
  return banners
}

/** The gauge's numbers as fractions of the context window. The host's own meter gives the fill when it has one; the ticks come from the plugin. */
export function gaugeOf(pressure: Json | undefined, state: Json | null): { percent: number; starts?: number; compacts?: number } | undefined {
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens ?? state?.gauge?.tokens
  const window = pressure?.contextWindow ?? state?.gauge?.contextWindow
  if (typeof used !== 'number' || typeof window !== 'number' || window <= 0) return undefined
  const fraction = (value: unknown): number | undefined => (typeof value === 'number' && value > 0 ? Math.min(1, value / window) : undefined)
  const starts = fraction(state?.gauge?.startsAt)
  const compacts = fraction(state?.gauge?.stockTrigger)
  return { percent: Math.min(100, Math.round((used / window) * 100)), ...(starts !== undefined ? { starts } : {}), ...(compacts !== undefined ? { compacts } : {}) }
}

/** The size cells of a row: what the AI saw before and what it sees now. A held row shows only what it sees now. */
export function sizeCells(item: Json): { from: string; to: string; held: boolean } {
  const held = item.state === 'kept' || item.state === 'restored'
  return { from: held ? '' : compactChars(item.originalChars), to: compactChars(item.shownChars), held }
}

/** `{n}` and `{percent}` and the like in a shared string. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole))
}

/** The vocabulary key for the host's own reason that a pass did nothing. */
export function emptyReasonKey(skip: string | null | undefined, belowStart: boolean): 'belowStart' | 'noCandidates' | 'notConfident' | 'tooSmall' | 'engineSilent' | 'cancelled' | 'off' {
  switch (skip) {
    case 'below_activation': return 'belowStart'
    case 'no_candidates': return 'noCandidates'
    case 'not_confident': return 'notConfident'
    case 'not_worth_it': return 'tooSmall'
    case 'would_leave_cuts': return 'tooSmall'
    case 'engine_unavailable':
    case 'over_budget': return 'engineSilent'
    case 'aborted': return 'cancelled'
    case 'off': return 'off'
    default: return belowStart ? 'belowStart' : 'noCandidates'
  }
}

const TAB_KEY = 'dsh-tameru.v1.tab'

type Store = Pick<Storage, 'getItem' | 'setItem'>
const storeOf = (): Store | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export type TabId = 'results' | 'pins' | 'settings'

/** The chosen tab is remembered; whether the card is open is not. Every read and write is guarded: the bar works without storage. */
export function readTab(store: Store | undefined = storeOf()): TabId {
  try {
    const tab = store?.getItem(TAB_KEY)
    return tab === 'pins' || tab === 'settings' ? tab : 'results'
  } catch {
    return 'results'
  }
}

export function writeTab(tab: TabId, store: Store | undefined = storeOf()): void {
  try {
    store?.setItem(TAB_KEY, tab)
  } catch {
    // the choice is a convenience
  }
}
