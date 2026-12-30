// tameru_read_original gains `grep`: matching lines of the original with line numbers, bounded, and safe against hostile patterns.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { EngineClient } from '../src/host/engine-client.ts'
import { nodeWorkerSpawn } from '../src/host/process.ts'
import { DEFAULT_SHORTEN, shortenPass, type ShortenOptions } from '../src/host/shorten.ts'
import { grepOriginal, riskyPattern } from '../src/host/grep.ts'
import { listItems } from '../src/host/originals.ts'
import { readOriginalTool } from '../src/host/tool.ts'
import { SHORTENED_PREFIX, textOnly } from '../src/host/messages.ts'
import { bigOutput, root, skip, world } from './helpers/harness.ts'

const python = process.env.TAMERU_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const options: ShortenOptions = { ...DEFAULT_SHORTEN, protectRecent: 2, minResultChars: 6000 }

async function shortenedChat() {
  const w = await world('Find why checkout fails.')
  for (let i = 0; i < 8; i++) w.step({ name: 'bash', args: { command: `step ${i}` } }, bigOutput(`s${i}`))
  w.pendingCall({ name: 'bash', args: { command: 'npm test' } }, bigOutput('pending'))
  const client = new EngineClient(nodeWorkerSpawn(python, join(root, 'vendor', 'run_worker.py'), root), { timeoutMs: 30_000 })
  const outcome = await shortenPass({ session: w.session, meter: w.meter, client, header: undefined, activationTokens: 0, options })
  assert.equal(outcome.kind, 'applied')
  await client.dispose()
  return { w, ref: listItems(w.session)[0]!.ref }
}

const original = (w: any, ref: number): string => textOnly(w.session.eventAt(ref).data.message)!

const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
const makeSession = (line: string) => {
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message(line) } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  return { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
}

test('riskyPattern refuses a repeated group with an optional part and allows fixed-length repeats', () => {
  // `(a?b?)+` partitions one string exponentially many ways: a catastrophic-backtracking pattern the guard used to miss
  for (const risky of ['(a?b?)+x', '(a?)+x', '(colou?r)+', '(a\\d?)*y', '(a\\(?)*x', '((a?b?){0,1})*x']) assert.equal(riskyPattern(risky), true, risky)
  // `?` straight after `(` is group syntax, not a quantifier; fixed-length groups, a few top-level optionals and
  // single-use groups (`{0,1}`, `{1}` can match at most once) stay allowed
  for (const fine of ['(?:abc)+def', 'https?://', 'a?b?c', '(foo|bar)', '(a?b?){0,1}', '(a+){1}x', 'a??b{0,1}?c']) assert.equal(riskyPattern(fine), false, fine)
})

test('riskyPattern allows a fixed count on one atom inside a repeated group', () => {
  for (const fine of ['(\\d{2}:){2}\\d{2}', '[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}', '([0-9a-f]{2}:){5}[0-9a-f]{2}',
    '(?:\\d{3},)+', '(a{2,2}b)*c', '(\\){2}x)+', '(a{2}?b)+']) assert.equal(riskyPattern(fine), false, fine)
  // any variable length inside the repeated group stays refused, also beside a fixed count
  for (const risky of ['(a{1,2})+b', '(a{2,})+b', '(a{2,3}){4}b', '(a+)+b', '(a*){5}b', '(a?){5}b', '(a{2}b+)+c', '(a{2}b?)+c', '(a{2}|a{3})+b',
    // measured about 20 s in one `test` on a 600-character line when nested counted groups were allowed
    '((((((((a{1}){1}){1}){1}){1}){1}){1}){1})*'.repeat(2) + 'b', '((a{2}){2})+b', '((a){1})+b']) assert.equal(riskyPattern(risky), true, risky)
})

test('grep finds fixed-width timestamps, UUIDs and MAC addresses in an original', () => {
  const session = makeSession(['at 12:34:56 start', 'id 123e4567-e89b-12d3-a456-426614174000', 'mac 0a:1b:2c:3d:4e:5f', 'nothing here'].join('\n'))
  for (const [pattern, line] of [
    ['(\\d{2}:){2}\\d{2}', '1: at 12:34:56 start'],
    ['[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}', '2: id 123e4567-e89b-12d3-a456-426614174000'],
    ['([0-9a-f]{2}:){5}[0-9a-f]{2}', '3: mac 0a:1b:2c:3d:4e:5f'],
  ] as const) {
    const found = grepOriginal(session, 0, pattern)
    assert.ok(found.ok, pattern)
    assert.equal(found.matches, 1)
    assert.equal(found.text.split('\n')[0], line)
  }
})

test('riskyPattern refuses a long run of optional parts, which partitions a line polynomially in its length', () => {
  // each `?` or `{0,1}` doubles the ways a run of matching characters splits, and the deadline cannot interrupt one `test`
  for (const risky of ['a?a?a?a?b', 'a{0,1}a{0,1}a{0,1}a{0,1}b', '(a?a?a?a?){0,1}x', 'colou?r?s?x?',
    // `?` on an escaped or literal character is a real optional, not a lazy modifier: `(\}?\}?)+` partitions a run
    // of `}`s exponentially and `\??\??\??\??\??\??\??\??x` spreads one `?` run over eight optional slots
    '(\\}?\\}?)+x', '(\\??\\??)+x', '(a}?b}?)+x', '\\??\\??\\??\\??\\??\\??\\??\\??x',
    // an escaped `{` leaves `{0,1}` literal, so the `?` after its `}` is a real optional, not a lazy modifier
    'a\\{0,1}?b\\{0,1}?c\\{0,1}?d\\{0,1}?e', '(a\\{0,1}?b\\{0,1}?)+x']) assert.equal(riskyPattern(risky), true, risky)
  // a lazy `?` is a modifier, not another optional; three or fewer optional parts stay cheap
  for (const fine of ['a?a?a?b', 'a{0,1}bc{0,1}', 'https?://colou?r', 'a??b??c??d', 'a{0,1}?b']) assert.equal(riskyPattern(fine), false, fine)
})

test('riskyPattern refuses a run of wide bounded repeats, which partitions a line like open repeats', () => {
  // `a{1,50}` is `a*` bounded at 50: four of them split a 600-character run ~35 million ways inside one
  // `test` the deadline cannot interrupt (measured seconds); the guard only counted `{n,}` before
  for (const risky of ['a{1,50}a{1,50}a{1,50}a{1,50}b', 'a{0,50}'.repeat(4) + 'b', 'x{2,}{2,}y{3,99}{1,20}', 'a{0,}'.repeat(4),
    // three open repeats measured hundreds of milliseconds on one 600-character line, so they cannot be trusted inside the host
    'a*a*a*b', 'a{0,}'.repeat(3) + 'b',
    // eight narrow but variable-width slots are enough for one uninterruptible test to run for seconds on a full scan line
    'a{0,10}'.repeat(8) + 'b', 'a{0,2}'.repeat(7) + 'b', 'a{1,2}'.repeat(7) + 'b']) assert.equal(riskyPattern(risky), true, risky)
  // a few narrow ranges stay cheap: their split count is bounded by the width and slot count, not by the line's length
  for (const fine of ['a{0,10}a{0,10}a{0,10}a{0,10}b', 'a{1,3}b{2,4}c{0,5}d{1,11}', '\\d{1,2}/\\d{1,2}/\\d{4}', 'a{0,}b', 'a{0,10}'.repeat(6) + 'b']) assert.equal(riskyPattern(fine), false, fine)
})

test('riskyPattern refuses enough independent alternation groups to partition one line inside a single test', () => {
  // Fifteen independent binary groups measured about 1.2–1.5 seconds on one 600-character scan line;
  // ten ternary groups measured about 0.8 seconds. None uses a repeated group or optional atom.
  for (const risky of ['(x|)'.repeat(15) + 'y', '(x|xx)'.repeat(15) + 'y', '(x|x|x)'.repeat(10) + 'y']) assert.equal(riskyPattern(risky), true, risky)
  for (const fine of ['(foo|bar)', 'step (1|2)\\d* completed', '(foo|bar)(baz|qux)(one|two)(red|blue)']) assert.equal(riskyPattern(fine), false, fine)
})

test('riskyPattern refuses another variable-width slot beside two open repeats', () => {
  // Measured on one 600-character scan line on this host: `a*a{0,10}a*b` about 2.9 s, `a*a{0,2}a*b` about 0.8 s,
  // and `a*a?a*a?b` about 1.0 s. The clock is checked only between lines, so even one such line overshoots the search budget.
  for (const risky of ['a*a{0,10}a*b', 'a*a{0,2}a*b', 'a*a?a*a?b', 'a?a*a*b', 'a*a{1,10}a*b']) assert.equal(riskyPattern(risky), true, risky)
  // Two open repeats are a documented usability tradeoff (`.*needle.*`), and one open repeat beside a narrow range or an
  // optional stays allowed; optional-only runs keep their separate three-slot cap.
  for (const fine of ['a*a*b', '.*needle.*', 'a*a{0,10}b', 'a*a?b', 'a?a?a?b']) assert.equal(riskyPattern(fine), false, fine)
})

test('riskyPattern checks lookarounds with character-class and escape awareness', () => {
  // Real unescaped lookarounds outside character classes remain refused
  for (const risky of [
    '(?=a)a', '(?!a)a', '(?<=a)b', '(?<!a)b',
    '\\\\(?=a)a', '\\\\(?!a)a', '\\\\(?<=a)b', '\\\\(?<!a)b',
    '\\[(?=a)a', '[a](?=b)', '[a](?!b)', '[a](?<=b)c', '[a](?<!b)c',
    '[\\\\](?=b)', '((?=a)b)', '(?:a)(?=b)',
  ]) assert.equal(riskyPattern(risky), true, risky)
  // Lookaround-like sequences inside character classes or after an escaped `(` are literal, not lookarounds
  for (const fine of [
    '[(?=]', '[a(?!b]', '[(?<=]', '[(?<!]', '[^(?=]', '[\\](?=a]',
    '\\(?=foo', '\\(?!foo', '\\(?<=bar', '\\(?<!bar',
    '(?:foo)', '(?<name>foo)',
  ]) assert.equal(riskyPattern(fine), false, fine)
})

test('grep returns the matching lines of the original with their line numbers', { skip }, async () => {
  const { w, ref } = await shortenedChat()
  const lines = original(w, ref).split('\n')
  const errorLine = lines.findIndex(line => line.startsWith('ERROR'))
  const tool = readOriginalTool()
  const found = await tool.execute({ reference: ref, grep: 'assertion failed at module_' }, { agent: { session: w.session } })
  assert.ok(found.startsWith(`${errorLine + 1}: ERROR `), found)
  assert.match(found, /\[1 matching line of \d+\]$/)
  // case, literal text and the cap
  assert.match(await tool.execute({ reference: ref, grep: 'ASSERTION FAILED' }, { agent: { session: w.session } }), /\[0 matching lines of/)
  assert.match(await tool.execute({ reference: ref, grep: 'ASSERTION FAILED', ignore_case: true }, { agent: { session: w.session } }), /\[1 matching line of/)
  const literal = await tool.execute({ reference: ref, grep: 'module_s0.ts:', literal: true }, { agent: { session: w.session } })
  assert.match(literal, /^\d+: ERROR s0: /)
  const capped = await tool.execute({ reference: ref, grep: 'INFO', max_matches: 5 }, { agent: { session: w.session } })
  assert.equal(capped.split('\n\n')[0]!.split('\n').length, 5)
  assert.match(capped, /the first 5 are shown/)
  const regex = grepOriginal(w.session, ref, 'step (1|2)\\d* completed', {})
  assert.ok(regex.ok && regex.matches > 1 && regex.shown <= 50)
  // without grep the tool still reads windows
  assert.match(await tool.execute({ reference: ref, offset: 0, limit: 100 }, { agent: { session: w.session } }), /\[characters 0-100 of /)
})

test('grep reads only what Tameru shortened and refuses bad or dangerous patterns', { skip }, async () => {
  const { w, ref } = await shortenedChat()
  const tool = readOriginalTool()
  const exec = { agent: { session: w.session } }
  await assert.rejects(tool.execute({ reference: 0, grep: 'x' }, exec), /no result shortened by Tameru/)
  await assert.rejects(tool.execute({ reference: ref, grep: '' }, exec), /the pattern must be/)
  await assert.rejects(tool.execute({ reference: ref, grep: 'x'.repeat(121) }, exec), /the pattern must be/)
  await assert.rejects(tool.execute({ reference: ref, grep: '(' }, exec), /not a valid regular expression/)
  for (const risky of ['(a+)+$', '(.*a){20}', '(?:a|aa)+b', '(x)\\1', '(?=a)a', 'a*b*c*d*e*f', '(a?b?)+x', '(a?)+x', '(colou?r)+', 'a*a{0,10}a*b']) {
    await assert.rejects(tool.execute({ reference: ref, grep: risky }, exec), /can run very long/, risky)
    assert.equal(riskyPattern(risky), true)
  }
  for (const fine of ['ERROR', 'step \\d+ completed', '^INFO .* nothing', 'a|b', '(foo|bar)', '[a-z]+\\.ts:\\d+', '(?:abc)+def', 'https?://']) assert.equal(riskyPattern(fine), false, fine)
  // a literal is never a risk, whatever it looks like
  const literal = await tool.execute({ reference: ref, grep: '(a+)+$', literal: true }, exec)
  assert.match(literal, /\[0 matching lines/)
})

test('grep scan and display bounds count astral characters whole', () => {
  const atScanBoundary = grepOriginal(makeSession('a'.repeat(599) + '😀 needle'), 0, '😀')
  assert.ok(atScanBoundary.ok)
  assert.equal(atScanBoundary.ok ? atScanBoundary.matches : 0, 1)
  const shown = grepOriginal(makeSession('needle ' + 'a'.repeat(292) + '😀' + 'x'.repeat(20)), 0, 'needle')
  assert.ok(shown.ok)
  if (shown.ok) {
    assert.match(shown.text, /😀…/)
    assert.doesNotMatch(shown.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|[\uDC00-\uDFFF](?<![\uD800-\uDBFF].)/)
  }
})

test('the grep pattern cap counts astral characters whole', () => {
  const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message('ordinary output') } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  const session = { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
  assert.equal(grepOriginal(session, 0, '😀'.repeat(61)).ok, true)
  assert.equal(grepOriginal(session, 0, '😀'.repeat(121)).ok, false)
})

test('grep stops an accepted pattern when the scan crosses its hard deadline', () => {
  // The static guard accepts this mix, but one 600-character run of `a`s made one uninterruptible test take
  // hundreds of milliseconds. The VM deadline stops the scan while preserving matches already found.
  const pattern = 'a*a{0,10}a{0,10}b'
  assert.equal(riskyPattern(pattern), false)
  const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
  const lines = ['ab before the expensive line', ...Array.from({ length: 9 }, () => 'filler'), 'a'.repeat(600)]
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message(lines.join('\n')) } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  const session = { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
  const started = Date.now()
  const found = grepOriginal(session, 0, pattern, { budgetMs: 25 })
  assert.ok(Date.now() - started < 1000)
  assert.equal(found.ok, true)
  if (found.ok) {
    assert.equal(found.matches, 1)
    assert.match(found.text, /1: ab before the expensive line/)
    assert.match(found.text, /stopped after 25 ms/)
  }
})

test('grep still reaches matches late in long literal output', () => {
  // 20,000 short lines made per-line or small-batch watchdog implementations spend much of the search budget on
  // VM overhead alone. One bounded scan keeps the hard deadline without losing late literal matches.
  const lines = Array.from({ length: 20_000 }, () => 'filler')
  lines[19_999] = 'needle at the end'
  const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message(lines.join('\n')) } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  const session = { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
  const found = grepOriginal(session, 0, 'needle', { literal: true })
  assert.equal(found.ok, true)
  if (found.ok) {
    assert.equal(found.matches, 1)
    assert.match(found.text, /20000: needle at the end/)
    assert.doesNotMatch(found.text, /stopped/)
  }
})

test('grep counts dense matches while retaining only the displayed indexes', () => {
  const lines = Array.from({ length: 20_000 }, () => 'hit dense output')
  const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message(lines.join('\n')) } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  const session = { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
  const found = grepOriginal(session, 0, 'hit', { literal: true, max: 3 })
  assert.equal(found.ok, true)
  if (found.ok) {
    assert.equal(found.matches, 20_000)
    assert.equal(found.shown, 3)
    assert.match(found.text, /^1: hit dense output\n2: hit dense output\n3: hit dense output\n/)
    assert.match(found.text, /\[20000 matching lines of 20000; the first 3 are shown/)
    assert.doesNotMatch(found.text, /^4: /m)
  }
})

test('grep stops a long scan at the search deadline', () => {
  const lines = Array.from({ length: 20_000 }, () => 'filler')
  lines[19_999] = 'needle after the deadline'
  const message = (text: string) => ({ role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', name: 'bash' } })
  const events = [
    { seq: 0, type: 'tool/result', data: { message: message(lines.join('\n')) } },
    { seq: 1, type: 'tool/result', data: { message: message(`${SHORTENED_PREFIX}1 character]\nshort`) }, sourceEventSeqs: [0] },
  ]
  const session = { seq: 2, surface: { nodes: [1] }, eventAt: (seq: number) => events[seq] } as any
  const found = grepOriginal(session, 0, 'needle', { budgetMs: 1 })
  assert.equal(found.ok, true)
  if (found.ok) {
    assert.equal(found.matches, 0)
    assert.match(found.text, /stopped after 1 ms/)
  }
})

test('the tool description tells the agent to re-read when the dropped list may hold what it needs, and names ref= and grep', () => {
  const tool = readOriginalTool()
  assert.match(tool.description, /dropped/)
  assert.match(tool.description, /read the original again/)
  assert.match(tool.description, /ref=/)
  assert.match(tool.description, /grep/)
  const properties = (tool.parameters as { properties: Record<string, unknown>; required: string[] }).properties
  for (const name of ['reference', 'grep', 'literal', 'ignore_case', 'max_matches', 'offset', 'limit']) assert.ok(name in properties, name)
})
