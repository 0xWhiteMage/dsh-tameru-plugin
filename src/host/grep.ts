import { createContext, Script } from 'node:vm'
import { textOnly } from './messages.ts'
import { codePointPrefix, listItems } from './originals.ts'
import type { SessionLike } from './shorten.ts'

export const MAX_GREP_MATCHES = 200
export const DEFAULT_GREP_MATCHES = 50
const GREP_PATTERN_CHARS = 120
const GREP_LINE_SCAN = 600
const GREP_LINE_SHOW = 300
const GREP_BUDGET_MS = 1500
// Run the scan itself with a hard deadline: `RegExp.test` cannot otherwise be interrupted once it starts.
const BRACE_QUANTIFIER = /^\{(\d+)(?:,(\d*))?\}/
// A `{n,m}` atom is optional when `n` is 0 and variable-length when `m - n` is large: enough of either
// partitions a run of matching characters inside one `test` the deadline cannot interrupt.
const VARIABLE_BRACE_WIDTH = 10
// Even a narrow `{n,m}` atom is a variable-length slot. The cap is conservative because enough adjacent slots can turn one
// uninterruptible `test` into seconds of backtracking on a 600-character line.
const VARIABLE_BRACE_LIMIT = 6
// Independent alternation groups multiply the ways one scan line can be partitioned; beyond this product one
// uninterruptible `test` can outlast the search deadline even without a repeated group.
const ALTERNATION_CHOICE_LIMIT = 1024

/**
 * True for a regular expression the search will not run: one that can backtrack catastrophically (a back-reference, a
 * look-around, a repeated group that holds a repeat other than a fixed count on one atom, or an alternation), that has more than
 * two unbounded repeats, that has more than three optional parts (`a?a?a?a?b` partitions a run of `a`s polynomially in the line's
 * length), that multiplies enough independent alternation groups together (`(x|)(x|)…` partitions one line exponentially), or
 * that adds another variable-width slot between two unbounded repeats (`a*a{0,10}a*b` measured seconds on one full scan line).
 * The deadline cannot interrupt one `test`. The pattern comes from the model and the search runs inside the Harness, so the check
 * is conservative; a refused pattern can be written as a literal.
 */
/** True when `pattern[at]` is escaped — an odd run of backslashes in front of it. */
function escaped(pattern: string, at: number): boolean {
  let backslashes = 0
  for (let j = at - 1; j >= 0 && pattern[j] === '\\'; j--) backslashes++
  return backslashes % 2 === 1
}

/** True when `pattern[at]` is an unescaped `(`. */
function opensGroup(pattern: string, at: number): boolean {
  return pattern[at] === '(' && !escaped(pattern, at)
}

/** True when `pattern[at]` is an unescaped `)`. */
function closesGroup(pattern: string, at: number): boolean {
  return pattern[at] === ')' && !escaped(pattern, at)
}

/** A brace quantifier that can match a group more than once: `{n,m}` repeats when `m` is open or `> 1`, `{n}` when `n > 1`. `{0,1}` and `{1}` are single-use, like `?`. */
function repeatsByBrace(pattern: string, i: number): boolean {
  const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i))
  if (!match) return false
  const min = Number(match[1])
  return match[2] === undefined ? min > 1 : match[2] === '' || Number(match[2]) > 1
}

export function riskyPattern(pattern: string): boolean {
  if (/\\[1-9k]/.test(pattern)) return true
  const stack: Array<{ repeated: boolean; alternation: boolean; branches: number }> = []
  let cur = { repeated: false, alternation: false, branches: 1 }
  let unbounded = 0
  let optionals = 0
  let variableBraces = 0
  let alternationChoices = 1
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === '(') {
      if (pattern[i + 1] === '?') {
        const after = pattern[i + 2]
        if (after === '=' || after === '!' || (after === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!'))) return true
      }
      stack.push(cur)
      cur = { repeated: false, alternation: false, branches: 1 }
    } else if (ch === ')') {
      const inner = cur
      cur = stack.pop() ?? { repeated: false, alternation: false, branches: 1 }
      const next = pattern[i + 1]
      const repeats = next === '+' || next === '*' || (next === '{' && repeatsByBrace(pattern, i + 1))
      if (repeats && (inner.repeated || inner.alternation)) return true
      if (repeats || inner.repeated) cur.repeated = true
      if (inner.alternation) {
        cur.alternation = true
        alternationChoices *= inner.branches
      }
    } else if (ch === '|') {
      cur.alternation = true
      cur.branches++
    } else if (ch === '+' || ch === '*') {
      cur.repeated = true
      unbounded++
    } else if (ch === '?') {
      // `?` straight after an unescaped `(` is group syntax (`(?:`, `(?<name>`), not a quantifier, and a `?` straight
      // after another quantifier is a lazy modifier (`a??`, `x+?`, `a{0,1}?`), not a second optional part — but only
      // a real quantifier takes the modifier: `\??`, `\+?` and `a}?` are a `?` on an escaped or literal character
      const prev = pattern[i - 1]!
      if (opensGroup(pattern, i - 1)) continue
      if ((prev === '?' || prev === '+' || prev === '*') && !escaped(pattern, i - 1)) continue
      if (prev === '}' && !escaped(pattern, i - 1)) {
        // `}` closes a `{n,m}` quantifier only when the matching `{` is unescaped — `a{0,1}?` is lazy,
        // `a\{0,1}?` is a `?` on a literal `}`
        const brace = /\{\d+(?:,\d*)?\}$/.exec(pattern.slice(0, i))
        if (brace && !escaped(pattern, brace.index)) continue
      }
      // an optional part makes a group's iterations variable-length too (`(a?b?)+` partitions one string
      // exponentially many ways), and a run of them stalls one match even without a group (`a?a?a?a?b`)
      cur.repeated = true
      optionals++
    } else if (ch === '{') {
      const brace = BRACE_QUANTIFIER.exec(pattern.slice(i))
      if (brace) {
        const min = Number(brace[1])
        const max = brace[2] === undefined ? min : brace[2] === '' ? Number.POSITIVE_INFINITY : Number(brace[2])
        // A fixed count on one atom (`\d{2}`) has a single way to match, so repeating its group stays unambiguous. A fixed count on a
        // group still counts: nested counted groups make every step of an outer repeat slow enough to outlast the deadline.
        if (max !== min || closesGroup(pattern, i - 1)) cur.repeated = true
        if (min === 0 && max === 1) optionals++
        else if (max - min > VARIABLE_BRACE_WIDTH) unbounded++
        else if (max !== min) variableBraces++
      }
    }
  }
  // Two open slots already split one matching run; a third variable-width slot between or beside them multiplies the split count
  // inside a single `test`, while one open slot beside narrow ranges stays measurably cheap enough for the line budget.
  const mixedOpenRun = unbounded >= 2 && optionals + variableBraces > 0
  return unbounded > 2 || optionals > 3 || variableBraces > VARIABLE_BRACE_LIMIT || mixedOpenRun || alternationChoices > ALTERNATION_CHOICE_LIMIT
}

export type GrepResult = { ok: true; text: string; matches: number; shown: number } | { ok: false; reason: string }

const escapeLiteral = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The lines of a result's original that match `pattern`, with their line numbers. A literal is matched as plain text, otherwise the
 * pattern is a regular expression (refused when `riskyPattern`). Lines are matched up to 600 characters and shown up to 300; at most
 * `max` lines come back (200 at most), and the search stops after 1.5 seconds. Only results Tameru shortened can be searched.
 */
export function grepOriginal(session: SessionLike, ref: number, pattern: string, options: { literal?: boolean; ignoreCase?: boolean; max?: number; budgetMs?: number } = {}): GrepResult {
  if (!Number.isInteger(ref) || ref < 0) return { ok: false, reason: 'the reference must be a whole number' }
  if (typeof pattern !== 'string' || pattern === '' || codePointPrefix(pattern, GREP_PATTERN_CHARS + 1).count > GREP_PATTERN_CHARS) return { ok: false, reason: `the pattern must be 1 to ${GREP_PATTERN_CHARS} characters` }
  const item = listItems(session).find(candidate => candidate.ref === ref)
  if (!item) return { ok: false, reason: `no result shortened by Tameru has reference ${ref} in this chat` }
  const flags = options.ignoreCase === true ? 'i' : ''
  let matcher: RegExp
  if (options.literal === true) matcher = new RegExp(escapeLiteral(pattern), flags)
  else {
    if (riskyPattern(pattern)) return { ok: false, reason: 'that pattern can run very long: search for a literal (literal: true) or write a simpler pattern' }
    try {
      matcher = new RegExp(pattern, flags)
    } catch {
      return { ok: false, reason: 'the pattern is not a valid regular expression' }
    }
  }
  const cap = Math.max(1, Math.min(Number.isInteger(options.max) ? options.max! : DEFAULT_GREP_MATCHES, MAX_GREP_MATCHES))
  const lines = textOnly(session.eventAt(ref)!.data.message!)!.split('\n')
  const budgetMs = Math.max(1, Math.floor(options.budgetMs ?? GREP_BUDGET_MS))
  const started = Date.now()
  const matchedIndexes: number[] = []
  const counter = { count: 0 }
  const testScan = new Script('for (position = 0; position < lines.length; position++) { const line = lines[position]; if (matcher.test(cprefix(line, scanLimit).text)) { counter.count++; if (results.length < cap) results.push(position) } }')
  const matcherContext = createContext({ matcher, lines, results: matchedIndexes, counter, cap, position: 0, scanLimit: GREP_LINE_SCAN, cprefix: codePointPrefix })
  let stopped = false
  try {
    testScan.runInContext(matcherContext, { timeout: Math.max(1, budgetMs - (Date.now() - started)) })
  } catch {
    stopped = true
  }
  const matches = counter.count
  const out: string[] = []
  for (const index of matchedIndexes) {
    const line = lines[index]!
    const shown = codePointPrefix(line, GREP_LINE_SHOW)
    if (out.length < cap) out.push(`${index + 1}: ${shown.truncated ? `${shown.text}…` : shown.text}`)
  }
  const note = `[${matches} matching line${matches === 1 ? '' : 's'}${stopped ? ` so far (the search stopped after ${budgetMs} ms)` : ''} of ${lines.length}${matches > out.length ? `; the first ${out.length} are shown, narrow the pattern or read a window with offset` : ''}]`
  return { ok: true, text: out.length ? `${out.join('\n')}\n\n${note}` : note, matches, shown: out.length }
}
