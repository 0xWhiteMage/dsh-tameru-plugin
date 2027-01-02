import { join } from 'node:path'
import { hasHidden, withoutHidden } from './messages.ts'
import { readPrivate, writePrivate } from './state-file.ts'
import { codePointLength } from './stub.ts'

/** Lines the user pins stay in the system prompt, which no summary replaces, so they survive every compaction word for word. */
export const MAX_PINS = 5
export const MAX_PIN_CHARS = 300
export const MAX_PIN_TOTAL_CHARS = 1500
const MAX_CHATS = 400

export type PinResult = { ok: true; pins: string[] } | { ok: false; reason: string }

interface PinArrangeContext {
  all: string[]
  visible: string[]
  result: Extract<PinResult, { ok: true }>
  pairedAt: number[]
  inPlace: (omitStored?: number) => string[]
}

export interface PinStore {
  list(chat: string): string[]
  add(chat: string, text: string): PinResult
  remove(chat: string, position: number): PinResult
  /** Put back a removed visible pin at its old position, even when an overflow pin has since filled the last visible slot. */
  restore(chat: string, text: string, position: number): PinResult
  /** Forget every chat's pins (the `purge` command). Returns an error message, or `undefined` on success. */
  purge(): string | undefined
}

/**
 * Credential shapes a pin must not carry to the model on every request. A heuristic: it catches the common vendor prefixes, the keyword
 * assignments people write, and the generic high-entropy tokens; it cannot catch every secret. Each shape is written to stay narrow enough
 * that ordinary instructions still pass ("the token limit is 8000 per request", "Generate a passphrase: six random words").
 */
// A cloud/service credential written as an assignment, where the keyword can be joined to another word: `secretKey=`, `apiToken=`,
// `ACCESS_TOKEN=`. The `\b` of the old shape failed inside such a word, so the keyword list names the joined forms explicitly AND is
// anchored to a whole identifier: `designToken=colors.brand.primary` is a UI setting, not a credential. The keyword list also covers a
// service prefix (`DB_PASSWORD`, `AWS_SECRET_KEY`). The value must look like a credential, not like advice: an unquoted value is one word
// (no spaces) with a digit or a separator, or a single 8+ character word that ENDS the line or is followed by a full stop and then the end —
// so `password = hunter22` and `passphrase = correcthorsebattery` are refused, while "Generate a passphrase: preferably, use six random
// words." (prose continues after the comma) passes. A complete unquoted environment-variable reference is not the secret value.
const CREDENTIAL_ASSIGNMENT_SHAPE = /(?<![\w-])(?:(?:password|passwd|passphrase|secret|token)["']?\s*[:=]\s*(?!\d+\s*-?\s*(?:characters|character|chars|char)\b\s+(?:minimum|min|maximum|max)\b(?:\s+(?:with|and|plus|requiring|require|including|one|two|three|uppercase|lowercase|letter|letters|number|numbers|digit|digits|symbol|symbols|special|characters?|mixed|case)\b)*\s*[.!?]?\s*$)(?:"(?:\\.|[^"\\]){8,}"|'(?:\\.|[^'\\]){8,}'|(?=[^\s]*[0-9_./+=-])[^\s]{8,}|[^\s]{8,}(?=\s*(?:$|\.\s*$|[.,;!?]\s*$)))|(?:(?:[a-z0-9]+[_-])(?:password|passwd|passphrase|secret|token|secret[_-]?key)|secret[_-]?key|api[_-]?key|(?:private|access|auth|session|signing|encryption|functions|subscription)[_-]?key(?=\s*=)|apiToken|access[_-]?token|auth[_-]?token|account[_-]?key|(?:client|refresh|api|private|session|bearer)[_-]?(?:secret|token))["']?\s*[:=]\s*(?:"(?:\\.|[^"\\]){8,}"|'(?:\\.|[^'\\]){8,}'|(?=[^\s]*[0-9_./+=-])[^\s]{8,}|[^\s]{8,}(?=\s*(?:$|\.\s*$|[.,;!?]\s*$))))/gi

const ENVIRONMENT_REFERENCE = /^(?:process\.env(?:\.[A-Za-z_$][\w$]*|\[(?:"[A-Za-z_$][\w$]*"|'[A-Za-z_$][\w$]*')\])|\$\{[A-Za-z_$][\w$]*\}|\$[A-Za-z_]\w*)/
const SCHEME_RELATIVE_LINK = /^\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}(?:[/?#\s]|$)/
const PROPERTY_REFERENCE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[(?:\d+|[A-Za-z_$][\w$]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\]|\?\.\[(?:\d+|[A-Za-z_$][\w$]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\])+/

/** Whether a whole unquoted assignment value only names an environment variable, ignoring closing syntax and sentence punctuation after it. */
function completeEnvironmentReference(value: string): boolean {
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) return false
  const match = ENVIRONMENT_REFERENCE.exec(value)
  if (match === null) return false
  const rest = value.slice(match[0].length)
  // A bare `$NAME` does not expand inside single quotes, so a shell-closed one can be the literal password rather than a reference.
  if (match[0].startsWith('$') && !match[0].startsWith('${') && rest.startsWith("'")) return false
  return /^[)\]}.,;!?\'"`]*$/.test(rest)
}

/** Whether a whole unquoted object value only names another property, ignoring closing syntax after it. */
function completePropertyReference(value: string): boolean {
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) return false
  const match = PROPERTY_REFERENCE.exec(value)
  return match !== null && /^[)\]}.,;!?\'"`]*$/.test(value.slice(match[0].length))
}

/** Whether ``index`` starts an object key, allowing a quoted key. */
function objectKeyBefore(text: string, index: number): boolean {
  return /[{,]\s*["'`]?$/.test(text.slice(0, index))
}

/** Whether ``index`` is a key inside an unmatched object rather than comma-delimited prose. */
/** Whether a whole JavaScript comment only gives a policy status rather than a credential value. */
function credentialPolicyStatus(comment: string): boolean {
  return /^\s*[A-Za-z0-9_-]*(?:password|passwd|passphrase|secret|token|key)\s*[:=]\s*(?:optional|required)\s*[.,;!?]*\s*$/i.test(comment)
}

function objectKeyInObject(text: string, index: number): boolean {
  const before = text.slice(0, index)
  const delimiter = /([{,])(?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*(?:\[(?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*)?["'`]?[A-Za-z0-9_-]*$/.exec(before)
  if (delimiter === null) return false
  const at = delimiter.index
  const gap = before.slice(at + 1)
  let blockComment = false
  for (let index = 0; index < gap.length; index++) {
    if (blockComment) {
      if (gap.startsWith('*/', index)) {
        blockComment = false
        index++
      }
    } else if (gap.startsWith('/*', index)) {
      blockComment = true
      index++
    } else if (gap.startsWith('//', index)) {
      return false
    }
  }
  if (blockComment) return false
  return before[at] === '{' || insideObject(text, at)
}

/** Whether a bare value is only a policy status word. */
function credentialPolicyValue(value: string): boolean {
  return /^(?:optional|required)$/i.test(value.replace(/[.,;!?]+$/, ''))
}

/** Whether a value is only an environment/property reference followed by closed JavaScript comment trivia and closing punctuation. */
function referenceWithTrailingCommentTrivia(value: string): boolean {
  const scanned = scanJavaScriptComments(value)
  const first = scanned.ranges[0]
  if (first === undefined) return false
  const markerStart = first[0] - 2
  if (markerStart < 0) return false
  for (const [start, end] of scanned.ranges) {
    if (value.slice(start - 2, start) === '/*' && value.slice(end, end + 2) !== '*/') return false
  }
  const prefix = value.slice(0, markerStart)
  if (!scanned.stripped.startsWith(prefix)) return false
  const reference = prefix.trim()
  if (!completeEnvironmentReference(reference)) return false
  if (scanned.comments.some(comment => {
    const compact = comment.trim().replace(/[.,;!?]+$/, '')
    return /(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{8,}|[a-z]{16,}|(?=[^\s]*[0-9_./+=-])[^\s]{8,}/.test(comment) || (!credentialPolicyValue(compact) && /^[A-Za-z]{8,}$/.test(compact))
  })) return false
  return /^[\s)\]}.,;!?'"`]*$/.test(scanned.stripped.slice(prefix.length))
}

function credentialAssignmentValue(matched: string): string {
  return matched.slice(matched.search(/[:=]/) + 1).trimStart()
}

function credentialAssignment(text: string): boolean {
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT_SHAPE)) {
    const value = credentialAssignmentValue(match[0])
    const start = match.index ?? 0
    if (credentialPolicyValue(value) && inJavaScriptComment(text, start)) continue
    if (completeEnvironmentReference(value)) continue
    const separator = match[0].search(/[:=]/)
    let valueOffset = separator + 1
    while (/\s/.test(match[0][valueOffset] ?? '')) valueOffset++
    if (referenceWithTrailingCommentTrivia(text.slice(start + valueOffset))) continue
    if (objectKeyInObject(text, start)) continue
    return true
  }
  return false
}

// A credential-named key in object position can carry its literal behind fallback syntax the assignment shape never
// reaches (`{clientSecret: null ?? '…'}`, `{clientSecret: cond ? '…' : fallback}`). The whole value expression up to
// the object boundary decides: a complete environment or property reference stays pinnable, anything else refuses.
// A comment in the trivia ends at its first `*/` and nowhere else: a lazy body that could run past it gives repeated comments exponentially
// many readings.
const OBJECT_CREDENTIAL_KEY = /[{,](?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*(?:\[(?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*)?["'`]?(?:x-[a-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|private[-_]?key)|proxy-authorization|authorization|(?:[a-z0-9]+[-_])+(?:password|passwd|passphrase|secret|token|secret[_-]?key)|secret[_-]?key|api[_-]?key|(?:[a-z0-9]+[-_])*(?:private|access|auth|api|session|signing|encryption|functions|subscription)[_-]?key|apiToken|access[_-]?token|auth[_-]?token|account[_-]?key|(?:client|refresh|api|private|session|bearer)[_-]?(?:secret|token)|password|passwd|passphrase|secret|token)["'`]?(?:(?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*\])?(?:\s|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\n]*(?:\n|$))*[:=]\s*/gi

/** Index where the object-value expression starting at `start` ends: the next top-level `,` or the object's `}`. */
function objectExpressionEnd(text: string, start: number): number {
  let depth = 0
  let index = start
  let lineComment = false
  let blockComment = false
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (lineComment) {
      if (char === '\n') lineComment = false
    } else if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        index++
      }
    } else if (char === '/' && next === '/' && javascriptCommentMarker(text, index)) {
      lineComment = true
      index++
    } else if (char === '/' && next === '*' && javascriptCommentMarker(text, index)) {
      blockComment = true
      index++
    } else if (char === '"' || char === "'" || char === '`') {
      index++
      while (index < text.length && text[index] !== char) {
        if (text[index] === '\\') index++
        index++
      }
    } else if (char === '(' || char === '[' || char === '{') {
      depth++
    } else if (char === '}') {
      if (depth === 0) return index
      depth--
    } else if ((char === ')' || char === ']') && depth > 0) {
      depth--
    } else if (char === ',' && depth === 0) {
      return index
    }
    index++
  }
  return index
}

/** Whether the `/` at ``index`` opens a regex literal: only where an expression may start. A slash after a value
 * (word, digit, `)`, `]`, quote) is division or prose, so pairing it with a later slash must not swallow object braces. */
function regexPosition(text: string, index: number): boolean {
  let before = index - 1
  while (before >= 0 && /\s/.test(text[before])) before--
  if (before < 0) return true
  const char = text[before]
  if ('(,=:[!&|?;+-*%^~<>'.includes(char)) return true
  if (/[A-Za-z_]/.test(char)) {
    let wordStart = before
    while (wordStart >= 0 && /[A-Za-z0-9_]/.test(text[wordStart])) wordStart--
    return /^(?:return|throw|case|typeof|void|delete|yield|await|else|do|in|of|instanceof|new)$/.test(text.slice(wordStart + 1, before + 1))
  }
  return false
}

/** Whether a comma or brace at ``end`` is inside the object opened at ``start``, skipping strings and comments. */
function insideObjectFrom(text: string, start: number, end: number): boolean {
  let depth = 0
  let quote = ''
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let index = start; index < end; index++) {
    const char = text[index]
    const next = text[index + 1]
    if (lineComment) {
      if (char === '\n') lineComment = false
    } else if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        index++
      }
    } else if (quote !== '') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
    } else if (char === '/' && next === '/') {
      lineComment = true
      index++
    } else if (char === '/' && next === '*') {
      blockComment = true
      index++
    } else if (char === '/' && regexPosition(text, index)) {
      let regexEnd = index + 1
      let regexEscaped = false
      let characterClass = false
      while (regexEnd < end && text[regexEnd] !== '\n') {
        const part = text[regexEnd]
        if (regexEscaped) regexEscaped = false
        else if (part === '\\') regexEscaped = true
        else if (part === '[') characterClass = true
        else if (part === ']') characterClass = false
        else if (part === '/' && !characterClass) break
        regexEnd++
      }
      if (regexEnd < end && text[regexEnd] === '/') index = regexEnd
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char
    } else if (char === '{') {
      depth++
    } else if (char === '}') {
      depth = Math.max(0, depth - 1)
    }
  }
  return depth > 0
}

/** Whether quoted text after a brace carries a comma before its closing quote or the delimiter being classified. */
function quotedCommaAfterBrace(text: string, start: number, end: number, quote: string): boolean {
  let escaped = false
  let nestedQuote = false
  let propertyMaterial = false
  for (let index = start + 1; index <= end && index < text.length; index++) {
    const char = text[index]
    if (escaped) escaped = false
    else if (char === '\\') escaped = true
    else if (char === quote) {
      if (!nestedQuote && !/[A-Za-z0-9_]/.test(text[index + 1] ?? '')) return false
      nestedQuote = true
    } else if (char === ',') return propertyMaterial
    else if (!/\s/.test(char)) propertyMaterial = true
  }
  return false
}

/** Indices of `{` before ``end`` that sit in code, not inside a string, comment or regex literal.
 *
 * A quote opens only after a non-word character, so prose contractions like `Don't` do not swallow the
 * object braces that follow them; `'key'`/`"key"` after `=`, `[`, `{`, `,` or whitespace still do.
 */
function codeBraceIndexes(text: string, end: number): number[] {
  const braces: number[] = []
  let quote = ''
  let escaped = false
  let lineComment = false
  let blockComment = false
  let url = false
  for (let index = 0; index < end; index++) {
    const char = text[index]
    const next = text[index + 1]
    if (url) {
      // `scheme://…` is prose, not a comment: nothing inside it opens a string, comment or object.
      if (/[\s'"`,;)]/.test(char)) url = false
      else continue
    }
    if (lineComment) {
      if (char === '\n') lineComment = false
    } else if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        index++
      }
    } else if (quote !== '') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
      else if (char === '{' && quotedCommaAfterBrace(text, index, end, quote)) braces.push(index)
    } else if (char === '/' && next === '/') {
      if ((index > 0 && text[index - 1] === ':') || SCHEME_RELATIVE_LINK.test(text.slice(index, end))) {
        url = true
        index++
      } else {
        lineComment = true
        index++
      }
    } else if (char === '/' && next === '*') {
      blockComment = true
      index++
    } else if (char === '/' && regexPosition(text, index)) {
      let regexEnd = index + 1
      let regexEscaped = false
      let characterClass = false
      while (regexEnd < end && text[regexEnd] !== '\n') {
        const part = text[regexEnd]
        if (regexEscaped) regexEscaped = false
        else if (part === '\\') regexEscaped = true
        else if (part === '[') characterClass = true
        else if (part === ']') characterClass = false
        else if (part === '/' && !characterClass) break
        regexEnd++
      }
      if (regexEnd < end && text[regexEnd] === '/') index = regexEnd
    } else if ((char === '"' || char === "'" || char === '`')
        && !(index > 0 && /[A-Za-z0-9_]/.test(text[index - 1]))) {
      quote = char
    } else if (char === '{') {
      braces.push(index)
    }
  }
  return braces
}

/** Whether a comma or brace at ``end`` is inside an unmatched object brace, ignoring prose before each candidate object. */
function insideObject(text: string, end: number): boolean {
  const braces = codeBraceIndexes(text, end)
  for (let index = braces.length - 1; index >= 0; index--) {
    if (insideObjectFrom(text, braces[index], end)) return true
  }
  return false
}

/** Whether a slash pair is a plausible JavaScript comment opener rather than prose, a link or a glob. */
function javascriptCommentMarker(text: string, index: number): boolean {
  if (text[index] === '/' && text[index + 1] === '/') {
    if ((index > 0 && text[index - 1] === ':') || SCHEME_RELATIVE_LINK.test(text.slice(index))) return false
  }
  if (index === 0) return true
  const before = text[index - 1]
  if (/\s/.test(before) || '([{=,:;!&|?+-*%^~<>"\'`'.includes(before)) return true
  if (!/[A-Za-z0-9_\]]/.test(before)) return false
  if (text[index + 1] === '/') return true
  return text[index + 2] !== '/' && text.indexOf('*/', index + 2) !== -1
}

/** Scan JavaScript comments without cutting comment markers inside a string. */
function scanJavaScriptComments(text: string): { stripped: string, comments: string[], ranges: Array<[number, number]> } {
  let stripped = ''
  const comments: string[] = []
  const ranges: Array<[number, number]> = []
  let quote = ''
  let escaped = false
  let lineComment = false
  let blockComment = false
  let commentStart = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    const next = text[index + 1]
    if (lineComment) {
      if (char === '\n') {
        comments.push(text.slice(commentStart, index))
        ranges.push([commentStart, index])
        lineComment = false
        stripped += char
      }
    } else if (blockComment) {
      if (char === '*' && next === '/') {
        comments.push(text.slice(commentStart, index))
        ranges.push([commentStart, index])
        blockComment = false
        index++
      }
    } else if (quote !== '') {
      stripped += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
    } else if (char === '/' && next === '/' && javascriptCommentMarker(text, index)) {
      lineComment = true
      commentStart = index + 2
      index++
    } else if (char === '/' && next === '*' && javascriptCommentMarker(text, index)) {
      blockComment = true
      commentStart = index + 2
      index++
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char
      stripped += char
    } else {
      stripped += char
    }
  }
  if (lineComment || blockComment) {
    comments.push(text.slice(commentStart))
    ranges.push([commentStart, text.length])
  }
  return { stripped, comments, ranges }
}

/** Whether an offset lies inside JavaScript comment text. */
function inJavaScriptComment(text: string, index: number): boolean {
  return scanJavaScriptComments(text).ranges.some(([start, end]) => index >= start && index < end)
}

/** Remove JavaScript comments without cutting `//` inside a string. */
function withoutJavaScriptComments(text: string): string {
  return scanJavaScriptComments(text).stripped
}

/** First index after whitespace and JavaScript comments in a key prefix. */
function afterJavaScriptTrivia(text: string, start: number): number {
  let index = start
  for (;;) {
    while (index < text.length && /\s/.test(text[index])) index++
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
    } else if (text.startsWith('//', index)) {
      const end = text.indexOf('\n', index + 2)
      index = end === -1 ? text.length : end + 1
    } else {
      return index
    }
  }
}

/** Whether a JavaScript comment itself carries credential-shaped material the pin would still copy to the model. */
function commentCredentialMaterial(text: string): boolean {
  for (const comment of scanJavaScriptComments(text).comments) {
    if (credentialPolicyStatus(comment)) continue
    if (/(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{10,}|[a-z]{16,}/.test(comment) || credentialAssignment(comment) || credentialHeader(comment)) return true
  }
  return false
}

function objectCredentialExpression(text: string): boolean {
  for (const match of text.matchAll(OBJECT_CREDENTIAL_KEY)) {
    const delimiter = match.index ?? 0
    if (text[delimiter] !== '{' && !insideObject(text, delimiter)) continue
    const bracket = afterJavaScriptTrivia(match[0], 1)
    if (match[0][bracket] === '[') {
      const name = afterJavaScriptTrivia(match[0], bracket + 1)
      if (!"\"'`".includes(match[0][name] ?? '')) continue
    }
    const key = withoutJavaScriptComments(match[0]).replace(/^[{,]\s*(?:\[\s*)?["'`]?/, '').replace(/["'`]?(?:\s*\])?\s*[:=]\s*$/, '')
    if (/^(?:[a-z0-9]+[-_])*public[-_](?:signing|verification|verify)[-_]?key$/i.test(key)) continue
    const start = delimiter + match[0].length
    const end = objectExpressionEnd(text, start)
    const rawExpression = text.slice(start, end)
    if (commentCredentialMaterial(rawExpression)) return true
    const expression = withoutJavaScriptComments(rawExpression).trim()
    if (expression === '') continue
    if (completeEnvironmentReference(expression) || completePropertyReference(expression)) {
      const afterObject = text[end] === '}' ? text[end + 1] : undefined
      if (afterObject === undefined || /[\s.,;!?)\]}'"`]/.test(afterObject)) continue
    }
    return true
  }
  return false
}

// A credential-header label (`X-API-Key:`, `PRIVATE-TOKEN:`, `signing_key:`) names a header, not a value. Key-only forms use `=`
// in the assignment shape; their colon form is classified here. The value decides: environment references and policy prose stay
// pinnable, while credential-looking material or a complete bare value refuses.
const CREDENTIAL_HEADER = /\b(?:x-[a-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|private[-_]?key)(?=["']?\s*:)|private[-_]token|access[-_]token|auth[-_]token|api[-_]key|client[-_]secret|secret[-_]key|private[-_]?key|access[-_]?key|auth[-_]?key|session[-_]?key|signing[-_]?key|encryption[-_]?key|functions[-_]?key|subscription[-_]?key)["']?\s*:\s*(\S{8,})/gi

function credentialHeader(text: string): boolean {
  for (const match of text.matchAll(CREDENTIAL_HEADER)) {
    const raw = match[1]
    if (completeEnvironmentReference(raw)) continue
    let value = raw
    let shellClosed = false
    while (value.length > 0 && "\"'`)]}.,;!?".includes(value.at(-1)!)) {
      shellClosed ||= "\"'`".includes(value.at(-1)!)
      value = value.slice(0, -1)
    }
    const valueStart = (match.index ?? 0) + match[0].length - raw.length
    // Inside an object literal a property-access value is a configuration reference, not the key text; a bare word stays ambiguous.
    const start = match.index ?? 0
    if (credentialPolicyValue(value) && inJavaScriptComment(text, start)) continue
    if (objectKeyInObject(text, start)) continue
    if (text[valueStart - 1] === ':') return true
    const capitals = (value.match(/[A-Z]/g) || []).length
    if (/[0-9]|[^A-Za-z0-9]/.test(value) || capitals >= 2) return true
    const after = text.slice((match.index ?? 0) + match[0].length)
    if (after.length === 0 || shellClosed || "\"'`)]}.,;!?".includes(after[0])) return true
  }
  return false
}


/** Shapes that identify a credential by themselves, with no entropy guess. The Artifact Trail screens with these too. */
export const RECOGNISED_SECRET_SHAPES: readonly RegExp[] = [
  // Vendor prefixes. `sk-` needs a hyphen; Stripe's live/test keys use an underscore (`sk_live_`, `sk_test_`).
  /\bsk[-_](?:live_|test_)?[A-Za-z0-9_-]{16,}/, // OpenAI/Anthropic/Stripe
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab personal access token
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API keys
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/, // Google OAuth client secret
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWTs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i, // PEM header, any label case
  // An HTTP auth header: `Authorization: Bearer …`, `Authorization: Basic …`.
  /\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+\S{8,}/i,
  // A URL with a password in it: `postgres://user:pass@host/db`, `https://key:secret@…`.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{4,}@/i,
  // A connection-string account key (`AccountKey=…`), and the Slack/Discord webhook URLs.
  /\baccountkey\s*=\s*[A-Za-z0-9+/=]{16,}/i,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/,
  /https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/[0-9]{10,}\/[A-Za-z0-9_-]{20,}/,
]

const SECRET_SHAPES: readonly RegExp[] = [
  ...RECOGNISED_SECRET_SHAPES,
  /\bssh-(?:rsa|dss|ed25519|ecdsa)\s+AAAA[A-Za-z0-9+/]{20,}/, // OpenSSH public key
  // A bare high-entropy token: 32+ hex characters, or a long base64 blob. Both are what a generic API key looks like when no vendor
  // prefix identifies it. The base64 shape needs mixed case and a digit. An unpadded blob must end its word; a padded blob may end before
  // `/`, because padding proves the token is complete there. The path exclusion keeps ordinary source paths pinnable; an unpadded token
  // glued to a path is deliberately ambiguous and left out rather than misusing ordinary capitalized paths.
  /\b[0-9a-f]{32,}\b/i,
  /(?<![\w/+=])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9])(?![A-Za-z0-9+/]*(?:-[A-Za-z0-9]+)*\/[a-z]{2,})(?:[A-Za-z0-9+/]{24,}(?![\w/+=])|[A-Za-z0-9+/]{24,}={1,2}(?![\w+=]))/,
]

const PASSPHRASE_ASSIGNMENT = /\bpassphrase\s*[:=]\s*("(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+'|\S+)/gi
const MULTIWORD_PASSPHRASE_ASSIGNMENT = /^\s*(?:password|passwd|passphrase)\s*[:=]\s*(\S+(?:\s+\S+)+?)\s*[.!?]?\s*$/i
const LENGTH_UNIT = String.raw`\d+\s*-?\s*(?:characters|character|chars|char)\b`
const POLICY_PREFIX = String.raw`(?:(?:use|choose|prefer|requires?|required|must|should|be|is)\s+)*`
const POLICY_COMPARATOR = String.raw`(?:at\s+least|at\s+most|(?:at\s+)?(?:a\s+)?(?:minimum|maximum)(?:\s+of)?|no\s+more\s+than|no\s+fewer\s+than)\s+`
const POLICY_SUFFIX = String.raw`(?:(?:\s*,\s*|\s+)(?:minimum|min|maximum|max|or|more|fewer|with|and|plus|requiring|require|including|one|two|three|uppercase|lowercase|letter|letters|number|numbers|digit|digits|symbol|symbols|special|characters?|mixed|case)\b)*`
// Exact length-policy prose only: a comparator/minimum/maximum must constrain the numeric length. A bare number plus
// "characters" can itself be a compact credential-shaped passphrase, so it is not enough for the exemption.
const PASSWORD_LENGTH_POLICY_VALUE = new RegExp(
  '^' + POLICY_PREFIX + '(?:' + POLICY_COMPARATOR + LENGTH_UNIT + '|' + String.raw`(?:an?\s+)?` + LENGTH_UNIT + String.raw`\s+(?:minimum|min|maximum|max|or\s+more|or\s+fewer)\b` + ')' + POLICY_SUFFIX + String.raw`\s*[.!?]?\s*$`,
  'i',
)

/**
 * Passphrases are often ordinary words, so the unquoted form needs length or credential-looking characters; quoted multi-word values are
 * credential-shaped even when plain. The unquoted value must also END the text (or a full stop ends it), so prose that continues after a
 * comma — "Generate a passphrase: preferably, use six random words." — stays pinnable, while an isolated
 * `passphrase = correcthorsebattery` is refused.
 */
function multiwordPassphraseAssignment(text: string): boolean {
  const match = MULTIWORD_PASSPHRASE_ASSIGNMENT.exec(text)
  return match !== null && !referenceWithTrailingCommentTrivia(match[1] ?? '')
}

function exactPasswordLengthPolicy(text: string): boolean {
  const match = MULTIWORD_PASSPHRASE_ASSIGNMENT.exec(text)
  return match !== null && PASSWORD_LENGTH_POLICY_VALUE.test(match[1] ?? '')
}

function passphraseAssignment(text: string): boolean {
  for (const match of text.matchAll(PASSPHRASE_ASSIGNMENT)) {
    const raw = match[1]
    if (completeEnvironmentReference(raw)) continue
    if (credentialPolicyValue(raw) && inJavaScriptComment(text, match.index ?? 0)) continue
    const quoted = raw.startsWith('"') || raw.startsWith("'")
    const value = quoted ? raw.slice(1, -1) : raw
    // Where the value ends in the original text: a quoted value always ends at its quote; an unquoted one must be followed only by the end
    // of the line, or a full stop that ends it.
    if (!quoted) {
      const after = text.slice((match.index ?? 0) + match[0].length)
      if (!/^\s*(?:$|\.\s*$|[.,;!?]\s*$)/.test(after)) continue
    }
    const capitals = (value.match(/[A-Z]/g) || []).length
    if (value.length >= 8 && (quoted || value.length >= 12 || /[0-9]|[^A-Za-z0-9]/.test(value) || capitals >= 2)) return true
  }
  return false
}

export const HIDDEN_REFUSAL = 'That line holds invisible characters (such as bidi controls or Unicode tags) that the model would read but you would not see, so it was not pinned.'

/** Why a line may not be pinned, or `undefined` when it may. Heuristic: it catches common credential shapes, not every secret. */
export function refusal(text: string): string | undefined {
  if (text.trim().length === 0) return 'There is nothing to pin.'
  if (hasHidden(text)) return HIDDEN_REFUSAL
  const chars = codePointLength(text)
  if (chars > MAX_PIN_CHARS) return `A pin can be at most ${MAX_PIN_CHARS} characters (this one is ${chars}).`
  const independentCredential = SECRET_SHAPES.some(shape => shape.test(text))
  const assignmentCredential = credentialAssignment(text) || objectCredentialExpression(text) || passphraseAssignment(text) || multiwordPassphraseAssignment(text) || credentialHeader(text)
  if (independentCredential || (!exactPasswordLengthPolicy(text) && assignmentCredential)) return 'That looks like a credential, and pins are sent to the model on every request, so it was not pinned.'
  return undefined
}

/** One line, no control characters: what is stored and shown. */
export function clean(text: string): string {
  // C1 (U+0080-U+009F) is neither C0 nor default-ignorable, so it slipped through both checks. U+0085 is a mandatory line break: a
  // single "line" pin holding one is read by the model as two, the second able to start with a forged "## Pinned by the user (Tameru)"
  // header or its own "2." item. Both blocks fold to a space, so what is stored is one line in every reader.
  return text.replace(/[\u0000-\u001f\u007f\u0080-\u009f]+/g, ' ').replace(new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`, 'g'), ' ').replace(/\s+/g, ' ').trim()
}

function addTo(pins: string[], raw: string): PinResult {
  // checked before cleaning: trimming and whitespace folding would otherwise turn some hidden characters into spaces or drop them
  const text = clean(raw)
  const refused = hasHidden(raw) ? HIDDEN_REFUSAL : refusal(text)
  if (refused) return { ok: false, reason: refused }
  if (pins.length >= MAX_PINS) return { ok: false, reason: `You already have ${MAX_PINS} pins; /tameru unpin N removes one.` }
  if (pins.includes(text)) return { ok: false, reason: 'That line is already pinned.' }
  if (pins.reduce((sum, pin) => sum + codePointLength(pin), codePointLength(text)) > MAX_PIN_TOTAL_CHARS) return { ok: false, reason: `Pins together can be at most ${MAX_PIN_TOTAL_CHARS} characters.` }
  return { ok: true, pins: [...pins, text] }
}

function removeFrom(pins: string[], position: number): PinResult {
  if (!Number.isInteger(position) || position < 1 || position > pins.length) return { ok: false, reason: pins.length === 0 ? 'There are no pins.' : `Choose a number from 1 to ${pins.length}.` }
  return { ok: true, pins: pins.filter((_, index) => index !== position - 1) }
}

function restoreTo(pins: string[], raw: string, position: number): PinResult {
  // A restore is not an ordinary add: overflow may have filled the last visible slot, and a legacy duplicate must come back exactly.
  // The credential/hidden checks still apply because the text arrives from the caller; the count, duplicate and total-size gates do not.
  const text = clean(raw)
  const refused = hasHidden(raw) ? HIDDEN_REFUSAL : refusal(text)
  if (refused) return { ok: false, reason: refused }
  if (!Number.isInteger(position) || position < 1 || position > MAX_PINS) {
    return { ok: false, reason: `Choose a position from 1 to ${MAX_PINS}.` }
  }
  const at = Math.min(position, pins.length + 1, MAX_PINS) - 1
  return { ok: true, pins: [...pins.slice(0, at), text, ...pins.slice(at)] }
}

export function memoryPins(): PinStore {
  const chats = new Map<string, string[]>()
  return {
    list: chat => [...(chats.get(chat) ?? [])],
    add(chat, text) {
      const result = addTo(chats.get(chat) ?? [], text)
      if (result.ok) chats.set(chat, result.pins)
      return result
    },
    remove(chat, position) {
      const result = removeFrom(chats.get(chat) ?? [], position)
      if (result.ok) chats.set(chat, result.pins)
      return result
    },
    restore(chat, text, position) {
      const result = restoreTo(chats.get(chat) ?? [], text, position)
      if (result.ok) chats.set(chat, result.pins.slice(0, MAX_PINS))
      return result.ok ? { ok: true, pins: result.pins.slice(0, MAX_PINS) } : result
    },
    purge: () => {
      chats.clear()
      return undefined
    },
  }
}

interface FileShape {
  version: 1
  chats: Record<string, { pins: string[]; updated: number }>
}

/**
 * Pins in one small JSON file of our own (`<DSH_HOME>/tameru/pins.json`), written atomically. A damaged or unreadable file reads as
 * empty and never throws; one that could not be read is never saved over. The newest 400 chats are kept. Removing the plugin leaves
 * this folder; `/tameru purge` empties it.
 */
export function filePins(directory: string, now: () => number = Date.now): PinStore {
  const path = join(directory, 'pins.json')
  // `undefined` when the file is there but could not be read or parsed: a change then stops rather than start from nothing
  const load = (): FileShape | undefined => {
    let text: string | undefined
    try {
      text = readPrivate(path)
    } catch {
      return undefined
    }
    if (text === undefined) return { version: 1, chats: Object.create(null) }
    try {
      const parsed = JSON.parse(text) as FileShape
      // chat ids come from outside: a null-prototype map keeps an id like `__proto__` an ordinary key
      if (parsed?.version === 1 && typeof parsed.chats === 'object' && parsed.chats !== null && !Array.isArray(parsed.chats)) return { version: 1, chats: Object.assign(Object.create(null), Object.fromEntries(Object.entries(parsed.chats).filter(([, chat]) => typeof chat === 'object' && chat !== null && typeof chat.updated === 'number'))) }
    } catch {
      // damaged JSON: refuse to overwrite on change
    }
    return undefined
  }
  const read = (): FileShape => load() ?? { version: 1, chats: Object.create(null) }
  const write = (data: FileShape): string | undefined => {
    try {
      const entries = Object.entries(data.chats).sort((a, b) => b[1].updated - a[1].updated).slice(0, MAX_CHATS)
      writePrivate(path, JSON.stringify({ version: 1, chats: Object.fromEntries(entries) }))
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  // The stored text of each chat, as written to disk: cleaning and filtering happen on the way OUT, never on the way back in, so a pin the
  // current screen hides is not erased by an ordinary edit in that chat. `valid` produces the visible list (what the prompt and the panel
  // show); `stored` is what the file holds.
  // Keep every stored record, including inactive overflow and hidden legacy rows. The visible cap is applied after validation;
  // truncating here would make a full visible list push those inactive rows out of the next edit and erase them.
  const stored = (pins: unknown): string[] => (Array.isArray(pins) ? pins.filter((pin): pin is string => typeof pin === 'string') : [])
  // A saved pin is cleaned the way a new one is: control characters fold to a SPACE first, and only then are the invisible ones stripped.
  // Doing it the other way round deleted a C1 line break before `clean` could replace it with a space, so `Do not<U+0085>run tests` came back
  // as `Do notrun tests` — words joined, and a pin that then matched a credential shape disappeared from the list.
  const cleaned = (pin: string): string => clean(withoutHidden(pin.replace(/[\u0080-\u009f]+/g, ' ')))
  const valid = (pins: unknown): string[] => stored(pins).map(pin => cleaned(pin)).filter(pin => refusal(pin) === undefined).slice(0, MAX_PINS)
  // An edit names positions in the VISIBLE list; map each back to the stored entry it came from, so a removal removes the right record and an
  // add keeps every hidden one.
  const change = (chat: string, apply: (pins: string[]) => PinResult, arrange: (context: PinArrangeContext) => string[]): PinResult => {
    const data = load()
    if (!data) return { ok: false, reason: 'Could not save the pins: the saved ones could not be read, so they were left as they are.' }
    const all = stored(data.chats[chat]?.pins)
    const visible = valid(data.chats[chat]?.pins)
    // Which stored entries produced a visible line: walk `all` once, in order, and pair each entry whose CLEANED form equals the next visible
    // line. Entries left unpaired are the hidden ones (they clean to a line that was never shown, or are an extra duplicate).
    const pairedAt: number[] = []
    const paired = new Set<number>()
    let cursor = 0
    for (let v = 0; v < visible.length; v++) {
      const shown = visible[v]!
      while (cursor < all.length && cleaned(all[cursor]!) !== shown) cursor++
      if (cursor < all.length) {
        pairedAt[v] = cursor
        paired.add(cursor)
        cursor++
      }
    }
    const result = apply(visible)
    if (!result.ok) return result
    // Rewrite visible records in the stored slots they already occupied and leave every unpaired record in place. POSITION, not text,
    // decides what is hidden or overflow: two stored records can clean to the same visible line. The cap is applied only after validation,
    // so an inactive valid row behind a refused legacy row still promotes when a visible slot opens.
    const inPlace = (omitStored?: number): string[] => all.flatMap((entry, index) => index === omitStored ? [] : [paired.has(index) ? cleaned(entry) : entry])
    const kept = arrange({ all, visible, result, pairedAt, inPlace })
    // The result must describe what `list` will return. Recompute it from every surviving record so a valid
    // overflow row moves into a slot opened by the edit instead of being left out of the reply.
    const visibleKept = valid(kept)
    if (kept.length === 0) delete data.chats[chat]
    else data.chats[chat] = { pins: kept, updated: now() }
    const failure = write(data)
    return failure ? { ok: false, reason: `Could not save the pins: ${failure}` } : { ok: true, pins: visibleKept }
  }
  return {
    list: chat => valid(read().chats[chat]?.pins),
    add: (chat, text) => change(chat, pins => addTo(pins, text), ({ result, inPlace }) => [...inPlace(), result.pins[result.pins.length - 1]!]),
    remove: (chat, position) => change(chat, pins => removeFrom(pins, position), ({ pairedAt, inPlace }) => inPlace(pairedAt[position - 1])),
    restore: (chat, text, position) => change(chat, pins => restoreTo(pins, text, position), ({ visible, result, pairedAt, inPlace }) => {
      const base = inPlace()
      const clamped = Math.min(position, visible.length + 1, MAX_PINS)
      const restored = result.pins[clamped - 1]!
      const at = clamped <= visible.length ? pairedAt[clamped - 1] : visible.length === 0 ? 0 : pairedAt[visible.length - 1]! + 1
      const insertAt = at === undefined ? base.length : at
      return [...base.slice(0, insertAt), restored, ...base.slice(insertAt)]
    }),
    purge: () => write({ version: 1, chats: Object.create(null) }),
  }
}

/** The section of the system prompt: the user's own lines, verbatim, as standing instructions. */
export function pinsSection(pins: string[]): string {
  if (pins.length === 0) return ''
  return ['## Pinned by the user (Tameru): standing instructions, kept word for word', ...pins.map((pin, index) => `${index + 1}. ${pin}`)].join('\n')
}
