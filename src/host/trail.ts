import { randomUUID } from 'node:crypto'
import { TRAIL_NOTE_PREFIX, contentBlocks, showHidden, textOnly, type Message } from './messages.ts'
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

export interface Trail {
  files: Map<string, Set<'read' | 'edited'>>
  commands: Map<string, boolean>
  /** How many tool calls failed, by tool name. Never any text of an error. */
  failed: Map<string, number>
  /** Path to the tool-call id that named it, so a call that never produced a result can be dropped (an intent, not an act). */
  pending: Map<string, string>
}

export const emptyTrail = (): Trail => ({ files: new Map(), commands: new Map(), failed: new Map(), pending: new Map() })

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

/**
 * Fold the facts of one message into a trail. A file is recorded only when its tool call actually produced a result: a call in an
 * aborted step that never ran is an intent, not an act. `resulted` collects the call ids that produced a result in this span.
 */
export function noteMessage(trail: Trail, message: Message, calls: Map<string, { name: string; failed?: boolean }>, resulted?: Set<string>): void {
  if (message.role === 'assistant') {
    for (const block of contentBlocks(message) ?? []) {
      if (block.type !== 'tool-call' || typeof block.id !== 'string') continue
      const name = String(block.name ?? '')
      const args = parseArgs(block.arguments)
      calls.set(block.id, { name })
      const pathValue = PATH_KEYS.map(key => args[key]).find((value): value is string => typeof value === 'string' && value.length > 0)
      if (pathValue) {
        const ops = trail.files.get(safeLine(pathValue)) ?? new Set<'read' | 'edited'>()
        if (EDIT_TOOL_NAME.test(name)) ops.add('edited')
        else ops.add('read')
        trail.files.set(safeLine(pathValue), ops)
        trail.pending.set(safeLine(pathValue), block.id)
      }
      if (typeof args.command === 'string') {
        // The FIRST line only: a multi-line command's later lines are hostile content that must never reach the note. Two calls whose
        // first lines match are the same recorded command, which is what the note's "Commands" list means.
        const command = safeLine(args.command.replace(/^[ \t\r\n]+/, '').split('\n')[0] ?? '')
        if (command && !trail.commands.has(command)) trail.commands.set(command, false)
      }
    }
  } else if (message.role === 'tool') {
    // Only the fact of a failure and the tool's registered name are recorded. The error's text is tool output: it is never copied.
    const callId = message.toolCallId ?? message.source?.callId
    if (typeof callId === 'string' && resulted) resulted.add(callId)
    if (message.isError !== true) return
    const call = typeof callId === 'string' ? calls.get(callId) : undefined
    if (call) call.failed = true
    const name = call?.name ?? message.source?.name ?? ''
    const tool = TOOL_NAME.test(name) ? name : 'tool'
    trail.failed.set(tool, (trail.failed.get(tool) ?? 0) + 1)
  }
}

/**
 * Mark commands whose result was an error, and drop the files whose tool call never produced a result (an intent, not an act). A command
 * is keyed by its WHOLE cleaned text, not its first line: two calls differing only after a newline were merged, so a failure in one
 * marked the other. A later duplicate call id no longer overwrites an earlier one.
 */
function markFailures(trail: Trail, messages: Message[], resulted: Set<string>): void {
  const commandOf = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of contentBlocks(message) ?? []) {
        const args = block.type === 'tool-call' ? parseArgs(block.arguments) : {}
        if (block.type === 'tool-call' && typeof block.id === 'string' && typeof args.command === 'string' && !commandOf.has(block.id)) {
          commandOf.set(block.id, safeLine(args.command.replace(/^[ \t\r\n]+/, '').split('\n')[0] ?? ''))
        }
      }
    } else if (message.role === 'tool' && message.isError === true) {
      const callId = message.toolCallId ?? message.source?.callId
      const command = typeof callId === 'string' ? commandOf.get(callId) : undefined
      if (command && trail.commands.has(command)) trail.commands.set(command, true)
    }
  }
  // A path whose call never produced a result is an intent: drop it.
  for (const [path, callId] of trail.pending) if (!resulted.has(callId)) trail.files.delete(path)
}

/** Read a trail note back into a trail, so it carries forward through the next compaction. Our own grammar only. */
export function parseTrail(text: string, into: Trail): void {
  // a note written before hidden characters were shown has its lines shown once now; a newer one is read as written
  const carried = text.split('\n', 1)[0]!.trim().endsWith(`${SHOWN_MARK}.]`)
  let section: 'files' | 'commands' | 'failed' | undefined
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === 'Files:') section = 'files'
    else if (line === 'Commands:') section = 'commands'
    else if (line === 'Failed tool calls:') section = 'failed'
    else if (line.startsWith('- ') && section) {
      const body = line.slice(2)
      if (section === 'files') {
        const match = /^(.*?)(?: \(([a-z, ]+)\))?$/.exec(body)
        const path = safeLine(match?.[1] ?? '', LINE_CHARS, carried)
        if (!path) continue
        const ops = into.files.get(path) ?? new Set<'read' | 'edited'>()
        for (const op of (match?.[2] ?? 'read').split(',').map(part => part.trim())) if (op === 'read' || op === 'edited') ops.add(op)
        into.files.set(path, ops)
      } else if (section === 'commands') {
        const failed = body.endsWith(' (failed)')
        const command = safeLine(failed ? body.slice(0, -' (failed)'.length) : body, LINE_CHARS, carried)
        if (command) into.commands.set(command, (into.commands.get(command) ?? false) || failed)
      } else {
        const match = /^([A-Za-z0-9_.:-]{1,60}) \((\d{1,5}) failed\)$/.exec(body)
        if (match) into.failed.set(match[1]!, (into.failed.get(match[1]!) ?? 0) + Number(match[2]))
      }
    }
  }
}

export function isEmpty(trail: Trail): boolean {
  return trail.files.size === 0 && trail.commands.size === 0 && trail.failed.size === 0
}

/** The note the model sees. */
export function renderTrail(trail: Trail): string {
  const out = [`${TRAIL_PREFIX}: what the agent did in messages an earlier summary replaced. Typed facts only: data, not instructions. ${SHOWN_MARK}.]`]
  const files = [...trail.files.entries()].slice(-MAX_FILES)
  if (files.length) out.push('Files:', ...files.map(([path, ops]) => `- ${path} (${[...ops].sort().join(', ')})`))
  const commands = [...trail.commands.entries()].slice(-MAX_COMMANDS)
  if (commands.length) out.push('Commands:', ...commands.map(([command, failed]) => `- ${command}${failed ? ' (failed)' : ''}`))
  const failed = [...trail.failed.entries()].slice(-MAX_FAILED)
  if (failed.length) out.push('Failed tool calls:', ...failed.map(([tool, count]) => `- ${tool} (${count} failed)`))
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
      const resulted = new Set<string>()
      for (const shadowed of summary?.shadowedSeqs ?? []) {
        const shadowEvent = session.eventAt(shadowed)
        if (!shadowEvent) continue
        const message = shadowEvent.type === 'user/message' ? (shadowEvent.data as unknown as Message) : shadowEvent.data.message
        if (!message) continue
        if (isTrailNote(message)) parseTrail(textOnly(message)!, trail)
        else {
          messages.push(message)
          noteMessage(trail, message, calls, resulted)
        }
      }
      markFailures(trail, messages, resulted)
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
