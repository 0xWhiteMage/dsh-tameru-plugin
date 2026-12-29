import { randomUUID } from 'node:crypto'
import { TRAIL_NOTE_PREFIX, contentBlocks, showHidden, textOnly, withoutHidden, type Message } from './messages.ts'
import { RECOGNISED_SECRET_SHAPES } from './pins.ts'
import type { SessionLike } from './shorten.ts'

/**
 * The Artifact Trail: after a compaction replaces older messages with a summary, one note lists what the agent did in them: files
 * touched, commands run, and how many calls of each tool failed. It is built only from tool-call names and arguments (which the model
 * wrote) and error flags; no text of any tool output is copied, and it says plainly that it is data. The summary itself is left to the Harness's own backend.
 */
export const TRAIL_PREFIX = TRAIL_NOTE_PREFIX
const SHOWN_MARK = 'Hidden characters are shown as ⟦U+XXXX⟧'

const MAX_FILES = 20
const MAX_COMMANDS = 12
const MAX_FAILED = 8
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,60}$/
const LINE_CHARS = 140
const PASSWORD_SCAN_CHARS = 4000
const REDACTED = '[redacted]'
const SHORT_PASSWORD = /(?:^|[\s\"'])-p\s*\S/
const ZIP_PASSWORD = /(?:^|[\s\"'])-P\s*\S/
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i
const GENERIC_CREDENTIAL_FLAG = /(?:^|\s)--?[a-z0-9_-]*(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key)(?:[=:]|\s+\S)/i
// The name may follow any separator (`$env:TOKEN=`, `;TOKEN=`, `?api_key=`, `:_authToken=`), but not a hyphen, so `--max-tokens=500` stays.
const CREDENTIAL_ASSIGNMENT = /(?:^|[^A-Za-z0-9_-]|\s-)[A-Za-z0-9_]*(?:password|passwd|passphrase|secret|token|api[_-]?key)[A-Za-z0-9_]*\s*=\s*\S+/i
const CREDENTIAL_HEADER = /\b(?:proxy-authorization|authorization|x-[a-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|private[-_]?key)(?=\s*:)|private[-_]token|access[-_]token|auth[-_]token|api[-_]key|client[-_]secret|secret[-_]key|private[-_]key|access[-_]key|auth[-_]key|session[-_]key|signing[-_]key|encryption[-_]key|functions[-_]key|subscription[-_]key)\s*:\s*[\"']?[^\s\"']/i

/** True when a command line carries a recognisable credential. Detection is deliberately conservative: a rare look-alike is redacted
 * rather than a credential copied forward. Only a bounded prefix is scanned; the visible entry is capped much earlier, so a credential
 * beyond the scan window could not have been shown anyway. */
function credentialShapeIn(line: string): boolean {
  const lower = line.toLowerCase()
  if (/\bsshpass(?:\.exe)?\b/.test(lower) && SHORT_PASSWORD.test(line)) return true
  if (/\b(?:7z|7zz|7za|7zr)(?:\.exe)?\b/.test(lower) && SHORT_PASSWORD.test(line)) return true
  if (/\b(?:mysql|mariadb)(?:\.exe)?\b/.test(lower) && (SHORT_PASSWORD.test(line) || /(?:^|\s)--password(?:=|\s+\S)/.test(line))) return true
  if (/\bzip(?:cloak)?(?:\.exe)?\b/.test(lower) && ZIP_PASSWORD.test(line)) return true
  if (/\bopenssl(?:\.exe)?\b/.test(lower) && /(?:^|\s)-pass(?:in|out)?\s+pass:\S/.test(line)) return true
  if (/\bcurl(?:\.exe)?\b/.test(lower) && /(?:^|\s)(?:-u\s*\S|--user(?:=|\s+\S))/.test(line)) return true
  if (/\b(?:docker|podman)(?:\.exe)?\b[^\n;|&]*\blogin\b/.test(lower) && (SHORT_PASSWORD.test(line) || /(?:^|\s)--password(?:=|\s+\S)/.test(line))) return true
  return GENERIC_CREDENTIAL_FLAG.test(line) || credentialInText(line)
}

/** The credential shapes that need no command around them, so a path or URL argument is screened with them as well. */
function credentialInText(line: string): boolean {
  return CREDENTIAL_ASSIGNMENT.test(line) || URL_PASSWORD.test(line) || RECOGNISED_SECRET_SHAPES.some(shape => shape.test(line))
}

/** Approximate POSIX shell words: quotes concatenate into one word and are removed; whitespace and command separators split. */
function shellWords(text: string): string[] {
  const words: string[] = []
  let word = ''
  let quote: string | undefined
  let escaped = false
  for (const char of text) {
    if (escaped) {
      word += char
      escaped = false
    } else if (quote === "'") {
      if (char === "'") quote = undefined
      else word += char
    } else if (quote === '"') {
      if (char === '"') quote = undefined
      else if (char === '\\') escaped = true
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === '\\') {
      escaped = true
    } else if (/\s/.test(char) || ';|&<>()'.includes(char)) {
      if (word.length > 0) {
        words.push(word)
        word = ''
      }
    } else {
      word += char
    }
  }
  if (escaped) word += '\\'
  if (word.length > 0) words.push(word)
  return words
}

function scannable(text: string): string {
  return withoutHidden(text).replace(/[\u0000-\u001f\u007f\u0080-\u009f]+/g, ' ').replace(/\s+/g, ' ').slice(0, PASSWORD_SCAN_CHARS)
}

function credentialInCommand(text: string): boolean {
  const visible = scannable(text)
  if (shellWords(visible).some(word => CREDENTIAL_HEADER.test(word))) return true
  const line = visible.replace(/["']/g, '')
  // Windows paths need separators preserved; shell escaping needs them dropped (`sshpas\s` is still `sshpass`).
  return credentialShapeIn(line.replace(/\\/g, '/')) || credentialShapeIn(line.replace(/\\/g, ''))
}

/** One command as it may be shown in the trail, with recognisable credentials removed before truncation can leave a partial secret. */
function safeCommand(text: string): string {
  const first = text.replace(/^[ \t\r\n]+/, '').split('\n')[0] ?? ''
  return credentialInCommand(first) ? REDACTED : safeLine(first)
}

export interface Trail {
  files: Map<string, Set<'read' | 'edited'>>
  commands: Map<string, boolean>
  /** How many tool calls failed, by tool name. Never any text of an error. */
  failed: Map<string, number>
  /** Tool invocations in transcript order. Ids are not unique enough to pair results: some providers reuse one id inside a parallel batch. */
  invocations: Array<{ index: number; callId: string; name: string; command?: string; turn: number; resulted?: boolean }>
  /** Internal assistant-turn counter used to distinguish one parallel batch from a later retry. */
  assistantTurn?: number
  /** Open invocation indexes by id, in invocation order; internal pairing state only. */
  openInvocations: Map<string, Set<number>>
  /** Path to the invocation that named it, so a call that never produced a result can be dropped (an intent, not an act). One entry per
   *  call, not per path: a later call on the same path must not replace an earlier completed one's state. `carried` entries are facts read
   *  from an earlier note, so they are already settled. */
  pending: Array<{ path: string; callId: string; op: 'read' | 'edited'; invocation?: number; resulted?: boolean; carried?: boolean }>
  /** Command entries tracked by invocation for the same intent-versus-act rule as files. */
  pendingCommands: Array<{ command: string; callId: string; invocation?: number; resulted?: boolean; carried?: boolean }>
  /** Internal count giving each redacted file or command its own map key; never rendered. */
  redacted?: number
  /** Entries an earlier rendered note omitted under its caps, carried so the omission stays visible. */
  filesOmitted?: number
  commandsOmitted?: number
  failedOmitted?: number
}

function nextRedactedKey(trail: Trail): string {
  trail.redacted = (trail.redacted ?? 0) + 1
  return `${REDACTED}\u0000${trail.redacted}`
}

/** What a file or command key reads as in the note: a redacted key's private counter is never shown. */
const shownEntry = (key: string): string => (key.startsWith(`${REDACTED}\u0000`) ? REDACTED : key)

export const emptyTrail = (): Trail => ({ files: new Map(), commands: new Map(), failed: new Map(), invocations: [], openInvocations: new Map(), pending: [], pendingCommands: [], redacted: 0 })

/** One short plain line: no control characters, hidden ones shown as `⟦U+XXXX⟧`, no markup that could pass as structure, no tags, bounded length. */
export function safeLine(text: string, max = LINE_CHARS, carried = false): string {
  // C1 (U+0080-U+009F) is not C0 and not default-ignorable, so neither range caught it; U+0085 is a real line break and U+009B a
  // terminal control, so a trail entry could read as two lines to the model while a person saw one. `showHidden` now shows them, but a
  // line must hold no control characters at all: both blocks become a space here.
  const line = showHidden(text, carried)
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f]+/g, ' ').replace(new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`, 'g'), ' ')
    .replace(/[`<>]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[#>*\-\s]+/, '')
    .trim()
  // code points, not UTF-16 units: a slice at 140 units can split a surrogate pair and leave a lone half in a message that is then
  // UTF-8 encoded (the HTTP body), where it becomes U+FFFD. Everywhere else in this codebase measures code points.
  const points = Array.from(line)
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : line
}

// The op is decided from the tool's own name: a name that reads as an edit marks the file edited, anything else reads as read. The old
// READ_TOOL_NAME regex is gone: it only ever confirmed what the else-branch already did, so a `web_search` carrying a stray `path`
// argument still recorded a file, but the op no longer depends on a second guess.
const EDIT_TOOL_NAME = /write|edit|patch|replace|create|insert|save|apply|str_replace/i
const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename']

function parseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>
    } catch {
      // not JSON
    }
  }
  return {}
}

/** Pair one result with the oldest invocation still waiting for one. When error rows can be written before valid parallel results,
 * a matching result tool name is the better evidence; identical duplicate names fall back to transcript order. */
function claimInvocation(trail: Trail, callId: string, toolName: unknown): number | undefined {
  const open = trail.openInvocations.get(callId)
  if (open === undefined || open.size === 0) return undefined
  let chosen = open.values().next().value as number
  if (typeof toolName === 'string') {
    for (const index of open) {
      if (trail.invocations[index]?.name === toolName) {
        chosen = index
        break
      }
    }
  }
  const invocation = trail.invocations[chosen]
  if (invocation === undefined) return undefined
  open.delete(chosen)
  invocation.resulted = true
  return chosen
}

/**
 * Fold the facts of one message into a trail. A file or command is recorded only when its tool call actually produced a result: a call in
 * an aborted step that never ran is an intent, not an act.
 */
export function noteMessage(trail: Trail, message: Message, calls: Map<string, { name: string; failed?: boolean; command?: string }>): void {
  if (message.role === 'assistant') {
    const turn = (trail.assistantTurn ?? 0) + 1
    trail.assistantTurn = turn
    for (const block of contentBlocks(message) ?? []) {
      if (block.type !== 'tool-call' || typeof block.id !== 'string') continue
      const name = String(block.name ?? '')
      const args = parseArgs(block.arguments)
      const shownCommand = typeof args.command === 'string' ? safeCommand(args.command) : undefined
      const command = shownCommand === REDACTED ? nextRedactedKey(trail) : shownCommand
      const invocation = trail.invocations.length
      // Every occurrence in one assistant turn is its own parallel invocation. When a later assistant turn reuses an unresolved id, the
      // earlier one is an abandoned intent rather than a parallel occurrence; the retry owns the next result.
      trail.invocations.push({ index: invocation, callId: block.id, name, ...(command === undefined ? {} : { command }), turn })
      const open = trail.openInvocations.get(block.id) ?? new Set<number>()
      for (const index of [...open]) if (trail.invocations[index]?.turn !== turn) open.delete(index)
      open.add(invocation)
      trail.openInvocations.set(block.id, open)
      calls.set(block.id, { name, ...(command === undefined ? {} : { command }) })
      const pathValue = PATH_KEYS.map(key => args[key]).find((value): value is string => typeof value === 'string' && value.length > 0)
      if (pathValue) {
        const path = credentialInText(scannable(pathValue)) ? nextRedactedKey(trail) : safeLine(pathValue)
        const op: 'read' | 'edited' = EDIT_TOOL_NAME.test(name) ? 'edited' : 'read'
        const ops = trail.files.get(path) ?? new Set<'read' | 'edited'>()
        ops.add(op)
        trail.files.set(path, ops)
        // Each CALL is tracked with the op it named, not each path: a later call on the same path must not replace an earlier completed
        // one's pending state, and an aborted call's op is dropped when the path is rebuilt from its surviving calls.
        trail.pending.push({ path, callId: block.id, op, invocation })
      }
      if (command !== undefined && command !== '') {
        if (!trail.commands.has(command)) trail.commands.set(command, false)
        trail.pendingCommands.push({ command, callId: block.id, invocation })
      }
    }
  } else if (message.role === 'tool') {
    // Only the fact of a failure and the tool's registered name are recorded. The error's text is tool output: it is never copied.
    const callId = message.toolCallId ?? message.source?.callId
    const invocationIndex = typeof callId === 'string' ? claimInvocation(trail, callId, message.source?.name) : undefined
    const invocation = invocationIndex === undefined ? undefined : trail.invocations[invocationIndex]
    if (invocationIndex !== undefined) {
      for (const entry of trail.pending) if (entry.invocation === invocationIndex) entry.resulted = true
      for (const entry of trail.pendingCommands) if (entry.invocation === invocationIndex) entry.resulted = true
    }
    if (message.isError !== true) return
    const call = typeof callId === 'string' ? calls.get(callId) : undefined
    if (call) call.failed = true
    // The command this result belongs to: the invocation occurrence paired with it, so one parallel duplicate cannot take another's verdict.
    if (invocation?.command !== undefined && trail.commands.has(invocation.command)) trail.commands.set(invocation.command, true)
    const name = invocation?.name ?? call?.name ?? message.source?.name ?? ''
    const tool = TOOL_NAME.test(name) ? name : 'tool'
    trail.failed.set(tool, (trail.failed.get(tool) ?? 0) + 1)
  }
}

/**
 * Keep only the files and commands some call actually produced a result for, and rebuild each file's operations from those calls alone. Each
 * call is judged against its OWN result, so an aborted call cannot erase evidence an earlier completed call really left, and it cannot add its
 * own operation either — an aborted edit must not make a completed read look `(edited)`. (Command failures are attributed inside
 * `noteMessage`, where the invocation that owned a reused id is known.)
 */
export function markFailures(trail: Trail): void {
  const survivors = trail.pending.filter(call => call.resulted === true)
  const named = new Set(trail.pending.map(call => call.path))
  // Paths named by a call in THIS span are judged by that span's surviving invocations, but facts carried forward from an earlier note
  // remain facts: an aborted repeat cannot erase them, and a completed different operation merges with them.
  for (const path of [...trail.files.keys()]) {
    if (!named.has(path)) continue
    const ops = new Set<'read' | 'edited'>()
    for (const call of survivors) if (call.path === path) ops.add(call.op)
    if (ops.size > 0) {
      trail.files.set(path, ops)
    } else {
      trail.files.delete(path)
    }
  }
  const survivingCommands = trail.pendingCommands.filter(call => call.resulted === true)
  const namedCommands = new Set(trail.pendingCommands.map(call => call.command))
  const keptCommands = new Set(survivingCommands.map(call => call.command))
  // An unresolved command is only an intent, exactly like an unresolved file call. A command already carried as a fact is not erased by a
  // later aborted repeat of the same words.
  for (const command of [...trail.commands.keys()]) {
    if (namedCommands.has(command) && !keptCommands.has(command)) trail.commands.delete(command)
  }
}

const TRAIL_VERSION = 'v2'

/**
 * One command line in the versioned note. The status is a fixed prefix, not a bare suffix: in the legacy grammar a successful
 * `cmd (failed)` and a failed `cmd` produced the same line, so carrying the note forward rewrote the command and invented a failure.
 * Because the note's header names the grammar version, the remainder of the line needs no escaping even when it starts like a status.
 */
function renderCommand(command: string, failed: boolean): string {
  return `- ${failed ? 'failed' : 'ok'}: ${shownEntry(command)}`
}

/** Parse a command in the versioned grammar; legacy notes keep the old suffix reading. */
function parseCommand(body: string, carried: boolean, versioned: boolean): { command: string; failed: boolean } | undefined {
  if (versioned) {
    const failed = body.startsWith('failed: ')
    const ok = body.startsWith('ok: ')
    if (!failed && !ok) return undefined
    const command = safeLine(body.slice(failed ? 'failed: '.length : 'ok: '.length), LINE_CHARS, carried)
    return command ? { command, failed } : undefined
  }
  const failed = body.endsWith(' (failed)')
  const command = safeLine(failed ? body.slice(0, -' (failed)'.length) : body, LINE_CHARS, carried)
  return command ? { command, failed } : undefined
}

/** Read a trail note back into a trail, so it carries forward through the next compaction. Our own grammar only. */
export function parseTrail(text: string, into: Trail): void {
  // a note written before hidden characters were shown has its lines shown once now; a newer one is read as written
  const first = text.split('\n', 1)[0]!.trim()
  const versioned = first.startsWith(`${TRAIL_PREFIX} ${TRAIL_VERSION}:`)
  const carried = first.endsWith(`${SHOWN_MARK}.]`)
  let section: 'files' | 'commands' | 'failed' | undefined
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === 'Files:') section = 'files'
    else if (line === 'Commands:') section = 'commands'
    else if (line === 'Failed tool calls:') section = 'failed'
    else if (section && line.startsWith('(+')) {
      const more = /^\(\+(\d{1,9}) more\)$/.exec(line)
      if (more) {
        const key = section === 'files' ? 'filesOmitted' : section === 'commands' ? 'commandsOmitted' : 'failedOmitted'
        into[key] = (into[key] ?? 0) + Number(more[1])
      }
    }
    else if (line.startsWith('- ') && section) {
      const body = line.slice(2)
      if (section === 'files') {
        const match = /^(.*?)(?: \(([a-z, ]+)\))?$/.exec(body)
        const shown = safeLine(match?.[1] ?? '', LINE_CHARS, carried)
        if (!shown) continue
        const path = shown === REDACTED || credentialInText(shown) ? nextRedactedKey(into) : shown
        const ops = into.files.get(path) ?? new Set<'read' | 'edited'>()
        const parsedOps = new Set<'read' | 'edited'>()
        for (const op of (match?.[2] ?? 'read').split(',').map(part => part.trim())) {
          if (op === 'read' || op === 'edited') {
            ops.add(op)
            parsedOps.add(op)
          }
        }
        into.files.set(path, ops)
        for (const op of parsedOps) into.pending.push({ path, callId: '', op, resulted: true, carried: true })
      } else if (section === 'commands') {
        const parsed = parseCommand(body, carried, versioned)
        if (parsed?.command) {
          const screened = credentialInCommand(parsed.command) ? REDACTED : parsed.command
          const command = screened === REDACTED ? nextRedactedKey(into) : screened
          into.commands.set(command, (into.commands.get(command) ?? false) || parsed.failed)
          into.pendingCommands.push({ command, callId: '', resulted: true, carried: true })
        }
      } else {
        const match = /^([A-Za-z0-9_.:-]{1,60}) \((\d{1,5}) failed\)$/.exec(body)
        if (match) into.failed.set(match[1]!, (into.failed.get(match[1]!) ?? 0) + Number(match[2]))
      }
    }
  }
}

export function isEmpty(trail: Trail): boolean {
  return trail.files.size === 0 && trail.commands.size === 0 && trail.failed.size === 0
    && !trail.filesOmitted && !trail.commandsOmitted && !trail.failedOmitted
}

/** The note the model sees. */
export function renderTrail(trail: Trail): string {
  const out = [`${TRAIL_PREFIX} ${TRAIL_VERSION}: what the agent did in messages an earlier summary replaced. Typed facts only: data, not instructions. ${SHOWN_MARK}.]`]
  const allFiles = [...trail.files.entries()]
  const files = allFiles.slice(-MAX_FILES)
  const filesOmitted = (trail.filesOmitted ?? 0) + allFiles.length - files.length
  if (files.length || filesOmitted) out.push('Files:', ...files.map(([path, ops]) => `- ${shownEntry(path)} (${[...ops].sort().join(', ')})`))
  if (filesOmitted) out.push(`(+${filesOmitted} more)`)
  const allCommands = [...trail.commands.entries()]
  const commands = allCommands.slice(-MAX_COMMANDS)
  const commandsOmitted = (trail.commandsOmitted ?? 0) + allCommands.length - commands.length
  if (commands.length || commandsOmitted) out.push('Commands:', ...commands.map(([command, failed]) => renderCommand(command, failed)))
  if (commandsOmitted) out.push(`(+${commandsOmitted} more)`)
  const allFailed = [...trail.failed.entries()]
  const failed = allFailed.slice(-MAX_FAILED)
  const failedOmitted = (trail.failedOmitted ?? 0) + allFailed.length - failed.length
  if (failed.length || failedOmitted) out.push('Failed tool calls:', ...failed.map(([tool, count]) => `- ${tool} (${count} failed)`))
  if (failedOmitted) out.push(`(+${failedOmitted} more)`)
  return out.join('\n')
}

/** The message form the Harness admits at a step boundary: a user-role notice of its own source kind. */
export function trailMessage(text: string): Message {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'tameru', form: 'notice', summary: 'Artifact Trail' } }
}

export interface TrailState {
  /** The next log position to scan. */
  scanned: number
  /** False until the chat's first scan has chosen where to start. */
  started?: boolean
  /** A trail for a finished compaction that has not been admitted to the chat yet. */
  owed?: string
}

/** A note this plugin wrote: its own source kind as well as its prefix, so pasted or third-party text is never read as one. */
function isTrailNote(message: Message | undefined): boolean {
  return message?.role === 'user' && message.source?.kind === 'tameru' && textOnly(message)?.startsWith(TRAIL_PREFIX) === true
}

/** Where a first scan of a chat starts: the latest turn's start, so a compaction from long ago is never answered now. */
function firstScanStart(session: SessionLike): number {
  for (let seq = session.seq - 1; seq >= 0; seq--) if (session.eventAt(seq)?.type === 'turn/start') return seq
  return session.seq
}

/**
 * Walk the log from where the last scan stopped. A finished compaction (a `compaction/end` without an error) owes a trail built from the
 * events its summary replaced; a trail note in the log settles what is owed. Because it reads only the log, a restart repeats nothing.
 * The first time a chat is seen, only its current turn is scanned. Two compactions before delivery are merged into one note.
 */
export function scanForTrail(session: SessionLike, state: TrailState): string | undefined {
  if (!state.started) {
    state.started = true
    state.scanned = Math.max(state.scanned, firstScanStart(session))
  }
  for (let seq = state.scanned; seq < session.seq; seq++) {
    const event = session.eventAt(seq)
    if (!event) continue
    if (event.type === 'user/message') {
      if (isTrailNote(event.data as unknown as Message)) delete state.owed
    } else if (event.type === 'compaction/end' && !(event.data as { error?: unknown }).error) {
      const summary = findSummary(session, seq, (event.data as { compactionId?: string }).compactionId)
      const trail = emptyTrail()
      if (state.owed) parseTrail(state.owed, trail)
      const messages: Message[] = []
      const calls = new Map<string, { name: string; failed?: boolean }>()
      for (const shadowed of summary?.shadowedSeqs ?? []) {
        const shadowEvent = session.eventAt(shadowed)
        if (!shadowEvent) continue
        const message = shadowEvent.type === 'user/message' ? (shadowEvent.data as unknown as Message) : shadowEvent.data.message
        if (!message) continue
        if (isTrailNote(message)) parseTrail(textOnly(message)!, trail)
        else {
          messages.push(message)
          noteMessage(trail, message, calls)
        }
      }
      markFailures(trail)
      if (!isEmpty(trail)) state.owed = renderTrail(trail)
    }
  }
  state.scanned = session.seq
  return state.owed
}

function findSummary(session: SessionLike, endSeq: number, compactionId: string | undefined): { shadowedSeqs: number[] } | undefined {
  for (let seq = endSeq - 1; seq >= Math.max(0, endSeq - 12); seq--) {
    const event = session.eventAt(seq)
    if (event?.type === 'compaction/summary' && (compactionId === undefined || (event.data as { compactionId?: string }).compactionId === compactionId)) {
      const shadowed = (event.data as { shadowedSeqs?: number[] }).shadowedSeqs
      return Array.isArray(shadowed) ? { shadowedSeqs: shadowed } : undefined
    }
  }
  return undefined
}
