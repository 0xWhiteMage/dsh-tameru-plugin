import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STRENGTHS, compactChars, emptyReasonKey, fill, gaugeOf, groupsOf, pinChars, pinsOf, problemBanners, readTab, settingsPatch, sizeCells, statusOf, strengthOf, strengthPatch, switchChannel, writeTab } from '../src/client/model.ts'
import { resolveEffective } from '../src/host/settings.ts'

const state = (extra: Record<string, unknown> = {}) => ({
  live: true,
  python: '/usr/bin/python',
  engine: { state: 'running' },
  chat: { pending: 0 },
  settings: { values: { shorten: true, minConfidence: 0.7 } },
  effective: { channel: 'stable', policy: 'every-step', shorten: true, strength: 'normal', minConfidence: 0.7, activation: 0.75 },
  items: [],
  gauge: { tokens: 50_000, contextWindow: 128_000, stockTrigger: 100_000, startsAt: 75_000 },
  ...extra,
})

test('pin input limits count astral characters whole', () => {
  assert.equal(pinChars('😀'.repeat(300)), 300)
  assert.equal(pinChars('ab😀c'), 4)
})

test('sizes are whole K: under a thousand is <1K, a thousand to 999,999 is whole K, then whole M', () => {
  assert.equal(compactChars(0), '<1K')
  assert.equal(compactChars(999), '<1K')
  assert.equal(compactChars(1_000), '1K')
  assert.equal(compactChars(1_499), '1K')
  assert.equal(compactChars(1_500), '2K')
  assert.equal(compactChars(20_000), '20K')
  assert.equal(compactChars(52_300), '52K')
  assert.equal(compactChars(999_499), '999K')
  assert.equal(compactChars(999_600), '1M', 'rounding never produces 1000K')
  assert.equal(compactChars(2_500_000), '3M')
  assert.equal(compactChars(NaN), '<1K')
  assert.ok(compactChars(999_499).length <= 4, 'the widest figure fits the 40 px cell')
})

test('a row\'s size cells show before and after, and a held row shows only what the AI sees now', () => {
  assert.deepEqual(sizeCells({ state: 'shortened', originalChars: 52_300, shownChars: 2_100 }), { from: '52K', to: '2K', held: false })
  assert.deepEqual(sizeCells({ state: 'kept', originalChars: 14_800, shownChars: 14_900 }), { from: '', to: '15K', held: true })
  assert.equal(sizeCells({ state: 'restored', originalChars: 3_000, shownChars: 3_100 }).held, true)
  assert.deepEqual(sizeCells({ state: 'kept', originalChars: 999, shownChars: 1_100 }), { from: '', to: '1K', held: true })
})

test('Off, Less, Normal and More map to the settings and back; anything else is custom; Off is just shortening off; nothing is guessed', () => {
  assert.deepEqual(STRENGTHS.map(s => s.id), ['off', 'less', 'normal', 'more'])
  assert.deepEqual(strengthPatch('off'), { shorten: false })
  assert.deepEqual(strengthPatch('less'), { shorten: true, policy: 'every-step', minConfidence: 0.85 })
  assert.deepEqual(strengthPatch('normal'), { shorten: true, policy: 'every-step', minConfidence: 0.7 })
  assert.deepEqual(strengthPatch('more'), { shorten: true, policy: 'every-step', minConfidence: 0.55 })
  const eff = (over: Record<string, unknown>) => ({ channel: 'stable', policy: 'every-step', shorten: true, minConfidence: 0.7, ...over })
  for (const id of ['less', 'normal', 'more'] as const) assert.equal(strengthOf(eff(strengthPatch(id))), id)
  assert.equal(strengthOf(eff({ shorten: false, minConfidence: 0.55 })), 'off', 'off wins over the gate')
  assert.equal(strengthOf(eff({ minConfidence: 0.42 })), 'custom')
  assert.equal(strengthOf(eff({ policy: 'at-trigger', minConfidence: 0.7 })), 'custom', 'a strength is a gate under every-step only')
  assert.equal(strengthOf(undefined), null, 'no effective object: no label')
  assert.equal(strengthOf({ shorten: true }), null, 'a missing gate is not read as Normal')
  assert.equal(strengthOf(eff({ policy: 'sometimes' })), null)
  assert.ok(0.55 < 0.7 && 0.7 < 0.85, 'more shortening means a lower gate')
})

test('a state answer without a usable pins list reads as empty, and kept pins hold their server position', () => {
  assert.deepEqual(pinsOf(state({ pins: ['a', 'b'] }) as any), [{ text: 'a', position: 1 }, { text: 'b', position: 2 }])
  assert.deepEqual(pinsOf(state({}) as any), [])
  assert.deepEqual(pinsOf(state({ pins: 'oops' }) as any), [])
  assert.deepEqual(pinsOf(state({ pins: { 0: 'a' } }) as any), [])
  assert.deepEqual(pinsOf(state({ pins: ['a', 5, null, 'b'] }) as any), [{ text: 'a', position: 1 }, { text: 'b', position: 4 }],
    'a dropped non-string entry does not shift the position unpin sends')
  assert.deepEqual(pinsOf(null), [])
  assert.deepEqual(pinsOf(undefined), [])
})

test('one count behind everything: shortened and held in full are separate, and a replaced result is in neither', () => {
  const items = [
    { ref: 1, state: 'shortened', onSurface: true },
    { ref: 2, state: 'shortened', onSurface: true, queued: true },
    { ref: 3, state: 'kept', onSurface: true },
    { ref: 4, state: 'restored', onSurface: true },
    { ref: 5, state: 'shortened', onSurface: false },
  ]
  const groups = groupsOf(state({ items }) as any)
  assert.deepEqual(groups.shortened.map(i => i.ref), [1, 2], 'a waiting change counts by its current state')
  assert.deepEqual(groups.kept.map(i => i.ref), [3, 4])
  assert.deepEqual(groupsOf(null), { shortened: [], kept: [] })
  assert.deepEqual(groupsOf({ live: false, items }), { shortened: [], kept: [] })
})

test('the one phrase: the most important true thing wins; none claims a saving; raw errors never become the phrase', () => {
  assert.deepEqual(statusOf(null, false, false), { key: 'loading', tone: 'idle' })
  assert.deepEqual(statusOf(null, true, false), { key: 'notConnected', tone: 'problem' })
  assert.deepEqual(statusOf(state(), true, false), { key: 'notConnected', tone: 'problem' }, 'a dropped connection outranks stale cached state')
  assert.deepEqual(statusOf(state({ items: [{ ref: 3, state: 'shortened', onSurface: true }] }), true, false), { key: 'notConnected', tone: 'problem' }, 'a dropped connection outranks stale shortened counts')
  assert.deepEqual(statusOf(state({ python: null, failure: 'boom' }), true, true), { key: 'notConnected', tone: 'problem' }, 'Not connected outranks every other status phrase')
  assert.deepEqual(statusOf({ live: false }, true, false), { key: 'notConnected', tone: 'problem' }, 'Not connected outranks a stale non-live state')
  assert.equal(statusOf({ live: false }, false, false).key, 'idle')
  assert.deepEqual(statusOf(state({ python: null }), false, false), { key: 'notRunning', tone: 'problem' })
  assert.deepEqual(statusOf(state({ engine: { state: 'disabled' } }), false, false), { key: 'notRunningRetrying', tone: 'problem' })
  assert.equal(statusOf(state({ failure: 'reference 4 was summarised away', chat: { pending: 2 } }), false, false).key, 'problem', 'a problem outranks waiting changes')
  assert.equal(statusOf(state(), false, true).key, 'problem', 'a problem the bar itself recorded')
  assert.deepEqual(statusOf(state({ chat: { pending: 2 } }), false, false), { key: 'waiting', tone: 'working', n: 2 })
  assert.deepEqual(statusOf(state({ effective: { channel: 'stable', policy: 'every-step', shorten: false, minConfidence: 0.7 } }), false, false), { key: 'off', tone: 'off' })
  const items = [{ ref: 3, state: 'shortened', onSurface: true }, { ref: 9, state: 'shortened', onSurface: true }, { ref: 5, state: 'shortened', onSurface: false }, { ref: 7, state: 'kept', onSurface: true }]
  assert.deepEqual(statusOf(state({ items }), false, false), { key: 'shortened', tone: 'idle', n: 2 }, 'a summarised-away result and a kept one are not counted')
  assert.deepEqual(statusOf(state({ items: [items[3]] }), false, false), { key: 'keptOnly', tone: 'idle', n: 1 })
  assert.deepEqual(statusOf(state(), false, false), { key: 'idleUntil', tone: 'idle', percent: 59 })
  assert.deepEqual(statusOf(state({ gauge: { tokens: 90_000, contextWindow: 128_000, stockTrigger: 100_000, startsAt: 75_000 } }), false, false), { key: 'idle', tone: 'idle' }, 'past the start there is nothing to wait for')
  assert.deepEqual(statusOf(state({ gauge: null }), false, false), { key: 'idle', tone: 'idle' })
})

test('the gauge uses the host meter when it has one and the plugin\'s numbers otherwise; ticks are fractions of the window', () => {
  assert.deepEqual(gaugeOf({ projectedTokens: 64_000, contextWindow: 128_000 }, state() as any), { percent: 50, starts: 75_000 / 128_000, compacts: 100_000 / 128_000 })
  assert.equal(gaugeOf(undefined, state() as any)!.percent, 39)
  assert.equal(gaugeOf({ projectedTokens: 999_999, contextWindow: 1000 }, null)!.percent, 100, 'never above 100')
  assert.equal(gaugeOf(undefined, null), undefined)
  assert.equal(gaugeOf({ contextWindow: 0, pressureTokens: 5 }, null), undefined)
})

test('shared strings take their placeholders, and the empty-list reason follows the host\'s own reason', () => {
  assert.equal(fill('{n} outputs shortened', { n: 3 }), '3 outputs shortened')
  assert.equal(fill('Idle until {percent}% full', { percent: 59 }), 'Idle until 59% full')
  assert.equal(fill('{unknown} stays', {}), '{unknown} stays')
  assert.equal(emptyReasonKey('below_activation', false), 'belowStart')
  assert.equal(emptyReasonKey('no_candidates', true), 'noCandidates')
  assert.equal(emptyReasonKey('not_confident', false), 'notConfident')
  assert.equal(emptyReasonKey('not_worth_it', false), 'tooSmall')
  assert.equal(emptyReasonKey('engine_unavailable', false), 'engineSilent')
  assert.equal(emptyReasonKey('over_budget', false), 'engineSilent')
  assert.equal(emptyReasonKey('aborted', false), 'cancelled')
  assert.equal(emptyReasonKey('off', false), 'off')
  assert.equal(emptyReasonKey(null, true), 'belowStart')
  assert.equal(emptyReasonKey(undefined, false), 'noCandidates')
})

test('the chosen tab is remembered, optional, and survives a broken store; whether the card is open is never stored', () => {
  const memory = new Map<string, string>()
  const store = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => void memory.set(key, value) }
  assert.equal(readTab(store), 'results', 'results by default')
  writeTab('pins', store)
  assert.equal(readTab(store), 'pins')
  writeTab('settings', store)
  assert.equal(readTab(store), 'settings')
  assert.deepEqual([...memory.keys()], ['dsh-tameru.v1.tab'])
  memory.set('dsh-tameru.v1.tab', 'bogus')
  assert.equal(readTab(store), 'results', 'a tab that no longer exists falls back')
  const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
  assert.equal(readTab(broken), 'results')
  assert.doesNotThrow(() => writeTab('results', broken))
})

test('a channel switch writes every displayed strength setting, while other edits stay sparse', () => {
  const stable = { shorten: true, channel: 'stable', policy: 'every-step', gate: 0.7 }
  assert.deepEqual(settingsPatch(stable, { ...stable, channel: 'beta' }), { shorten: true, channel: 'beta', policy: 'every-step', minConfidence: 0.7 }, 'the applied beta configuration is the one the controls displayed')
  assert.deepEqual(settingsPatch(stable, { ...stable, gate: 0.62 }), { minConfidence: 0.62 })
  assert.deepEqual(settingsPatch(stable, { ...stable, shorten: false }), { shorten: false })
  assert.deepEqual(settingsPatch(stable, stable), {})
  const beta = { shorten: true, channel: 'beta', policy: 'plan', gate: 0.55 }
  assert.deepEqual(settingsPatch(beta, { ...beta, channel: 'stable' }), { shorten: true, channel: 'stable', policy: 'every-step', minConfidence: 0.55 }, 'switching to stable never persists a beta-only policy')
})

test('switching channel to stable resets beta-only policies and restores an unset beta gate without clobbering stored or edited gates', () => {
  const betaDefault = { shorten: true, channel: 'beta', policy: 'at-trigger', gate: 0 }
  assert.deepEqual(
    switchChannel(betaDefault, 'stable', betaDefault, 0.7),
    { shorten: true, channel: 'stable', policy: 'every-step', gate: 0.7 },
    'unset beta at-trigger default gate 0 restores to the stable/stored gate',
  )
  assert.deepEqual(
    switchChannel(betaDefault, 'stable', betaDefault, 0),
    { shorten: true, channel: 'stable', policy: 'every-step', gate: 0 },
    'an explicitly stored 0 gate is preserved on stable',
  )
  assert.deepEqual(
    switchChannel({ ...betaDefault, gate: 0.42 }, 'stable', betaDefault, 0.7),
    { shorten: true, channel: 'stable', policy: 'every-step', gate: 0.42 },
    'a manually edited gate is not overwritten on channel switch',
  )
  for (const policy of ['hybrid', 'plan']) {
    const beta = { shorten: true, channel: 'beta', policy, gate: 0.55 }
    assert.deepEqual(switchChannel(beta, 'stable', beta, 0.55), { shorten: true, channel: 'stable', policy: 'every-step', gate: 0.55 })
  }
  const stable = { shorten: true, channel: 'stable', policy: 'every-step', gate: 0.7 }
  assert.deepEqual(switchChannel(stable, 'beta', stable, 0.7), { shorten: true, channel: 'beta', policy: 'every-step', gate: 0.7 })
})

test('a beta policy switch includes the displayed confidence gate so unset defaults do not shift it silently', () => {
  for (const nextPolicy of ['hybrid', 'every-step', 'plan'] as const) {
    const stored = { channel: 'beta' as const }
    const before = resolveEffective(stored)
    assert.equal(before.policy, 'at-trigger')
    assert.equal(before.minConfidence, 0)
    const base = { shorten: before.shorten, channel: before.channel, policy: before.policy, gate: before.minConfidence }
    const patch = settingsPatch(base, { ...base, policy: nextPolicy })
    assert.deepEqual(patch, { policy: nextPolicy, minConfidence: 0 })
    const after = resolveEffective({ ...stored, ...patch })
    assert.equal(after.policy, nextPolicy)
    assert.equal(after.minConfidence, 0, `switching at-trigger -> ${nextPolicy} keeps displayed gate 0`)
  }

  for (const startPolicy of ['hybrid', 'every-step', 'plan'] as const) {
    const stored = { channel: 'beta' as const, policy: startPolicy }
    const before = resolveEffective(stored)
    assert.equal(before.minConfidence, 0.7)
    const base = { shorten: before.shorten, channel: before.channel, policy: before.policy, gate: before.minConfidence }
    const patch = settingsPatch(base, { ...base, policy: 'at-trigger' })
    assert.deepEqual(patch, { policy: 'at-trigger', minConfidence: 0.7 })
    const after = resolveEffective({ ...stored, ...patch })
    assert.equal(after.policy, 'at-trigger')
    assert.equal(after.minConfidence, 0.7, `switching ${startPolicy} -> at-trigger keeps displayed gate 0.7`)
  }

  const beta = { shorten: true, channel: 'beta', policy: 'at-trigger', gate: 0 }
  assert.deepEqual(settingsPatch(beta, { ...beta, policy: 'hybrid', gate: 0.55 }), { policy: 'hybrid', minConfidence: 0.55 })
  assert.deepEqual(settingsPatch(beta, { ...beta, shorten: false }), { shorten: false }, 'shorten-only edit stays sparse')
  assert.deepEqual(settingsPatch(beta, { ...beta, gate: 0.42 }), { minConfidence: 0.42 }, 'gate-only edit stays sparse')
})

test('problem banners show action or host errors alongside missing-Python or resting-engine notices', () => {
  const missingPython = state({ python: null })
  const disabledEngine = state({ engine: { state: 'disabled' } })
  assert.deepEqual(problemBanners(statusOf(null, false, false), null, null), [])
  assert.deepEqual(problemBanners(statusOf(null, true, false), null, null), [{ key: 'notConnected' }])
  assert.deepEqual(problemBanners(statusOf({ live: false }, false, true), { live: false, failure: 'ignored' }, { kind: 'pins', raw: 'ignored' }), [])
  assert.deepEqual(problemBanners(statusOf(missingPython, false, false), missingPython, null), [{ key: 'notRunning' }])
  assert.deepEqual(
    problemBanners(statusOf(missingPython, false, true), missingPython, { kind: 'settings', raw: 'invalid python path' }),
    [{ key: 'problem', detail: 'invalid python path' }, { key: 'notRunning' }],
  )
  assert.deepEqual(
    problemBanners(statusOf(disabledEngine, false, true), disabledEngine, { kind: 'pins', raw: 'disk full' }),
    [{ key: 'problem', detail: 'disk full' }, { key: 'notRunningRetrying' }],
  )
  assert.deepEqual(
    problemBanners(statusOf(missingPython, false, false), state({ python: null, failure: 'ref 4 gone' }), null),
    [{ key: 'problem', detail: 'ref 4 gone' }, { key: 'notRunning' }],
  )
  assert.deepEqual(
    problemBanners(statusOf(state(), false, true), state({ failure: 'older' }), { kind: 'hold', raw: 'newer' }),
    [{ key: 'problem', detail: 'newer' }],
  )
  assert.deepEqual(problemBanners(statusOf(state({ failure: '' }), false, false), state({ failure: '' }), null), [])
})
