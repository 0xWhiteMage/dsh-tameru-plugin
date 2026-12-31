import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, win32 } from 'node:path'

/** Upper bound on a private state file (pins or saved settings) so a corrupted or oversized file cannot exhaust host memory. */
export const MAX_PRIVATE_FILE_BYTES = 4 * 1024 * 1024

// Modes and owners are POSIX only: on Windows the folder keeps the access list it inherits from the user's profile, and only the link and
// plain-file checks apply.
const posix = process.platform !== 'win32'

const refused = (path: string, why: string): Error => new Error(`${path} ${why}, so Tameru leaves it alone`)

/** Folders whose Windows access list this process has tightened AND verified, so neither `icacls` call repeats on the prompt path. */
const aclDone = new Set<string>()

/** The well-known SIDs, which do not change with the display language: SYSTEM and Administrators. */
const SID_SYSTEM = 'S-1-5-18'
const SID_ADMINISTRATORS = 'S-1-5-32-544'

/**
 * This user's exact Windows identity: token SID plus qualified account name.
 */
export interface WindowsUserIdentity {
  sid?: string
  name?: string
}

/** The configured-account fallback: `USERDOMAIN\USERNAME` when the domain is known, else the bare username. */
function configuredUserIdentity(): WindowsUserIdentity {
  const user = process.env.USERNAME?.trim()
  if (!user) return {}
  const domain = process.env.USERDOMAIN?.trim()
  return { name: domain ? `${domain}\\${user}` : user }
}

/**
 * This user's exact identity, from the process token when possible. `icacls` accepts `*S-1-5-…`, so the grant is named the same
 * way on every display language; `whoami /user` also gives the exact qualified account name verification must use. Environment
 * variables are only a fallback: a missing or stale `USERDOMAIN` must not make verification reject the signed-in account.
 */
function currentUserIdentity(tool: string): WindowsUserIdentity {
  const fallback = configuredUserIdentity()
  const whoami = join(dirname(tool), 'whoami.exe')
  if (!existsSync(whoami)) return fallback
  try {
    const output = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = /^"((?:[^"]|"")+)","(S-1-5-[0-9-]+)"\s*$/.exec(output.trim())
    if (!match) return fallback
    return { name: match[1]!.replace(/""/g, '"'), sid: match[2]! }
  } catch {
    return fallback
  }
}

const DRIVE_ROOT_RE = /^[A-Za-z]:\\/

/**
 * Resolve `icacls.exe` from a Windows `SystemRoot` value. Only a local drive-rooted absolute path without traversal segments is accepted:
 * a relative value would resolve against `process.cwd()` (an attacker-controlled workspace), and a UNC path (`\\host\share`) would execute
 * a remote binary.
 */
export function resolveWindowsAclTool(systemRoot: string | undefined, exists: (path: string) => boolean = existsSync): string | undefined {
  const root = systemRoot?.trim()
  if (!root || root.includes('\0') || !DRIVE_ROOT_RE.test(root)) return undefined
  if (root.split(/[\\/]+/).includes('..')) return undefined
  const tool = win32.join(root, 'System32', 'icacls.exe')
  return exists(tool) ? tool : undefined
}

/**
 * The Windows ACL helper, by absolute path. `execFileSync('icacls', …)` resolves the name on the child PATH, and on Windows the current
 * working directory is searched before PATH, so a Harness started in an attacker-controlled workspace could run a planted `icacls.exe`.
 * The system copy lives under `%SystemRoot%\System32`; if it is not there, hardening is skipped rather than guessed.
 */
function windowsAclTool(): string | undefined {
  return resolveWindowsAclTool(process.env.SystemRoot)
}

/**
 * On Windows, give the folder an access list naming only this user, SYSTEM and Administrators — by SID, so a localized Windows reports
 * `BUILTIN\Administrateurs` or `NT-AUTORITÄT\SYSTEM` and still matches.
 *
 * It is applied in ONE `icacls` invocation. `/reset` cannot combine with `/grant:r`, so the foreign entries are named explicitly with
 * `/remove:g` alongside `/inheritance:r` and the three grants. That is what makes it atomic: a `/reset` followed by a separate grant would
 * re-expose the folder to inherited readers for a moment, and a user whose permission to change the list comes from an explicit grant would
 * lose it before the replacement ran. The foreign principals are read from the folder's current list first, so only those actually present
 * are named.
 *
 * Returns true when applied and verified; a failure is not remembered, so the next access retries rather than leaving the folder unwatched
 * for the session.
 */
/**
 * Is this principal one of the three we keep — this user, SYSTEM, or the BUILT-IN Administrators group?
 *
 * Matching is EXACT for the two groups and for the user. A domain's own `Administrators` group, or another domain's account with the
 * same username, is not this user and must not keep access to private state. A localized Windows prints translated group names, so the
 * groups are matched by SID when one is printed; exact names remain the fallback for the forms `icacls` prints.
 */
/** True when `principal` is a raw Windows SID (`S-1-…`), e.g. `S-1-5-…` or `S-1-1-0`. */
const RAW_SID_RE = /^s-1-\d+(?:-\d+)*$/i

export function isKeptPrincipal(principal: string, user: WindowsUserIdentity, groupSids: Set<string>): boolean {
  const lower = principal.toLowerCase()
  // A principal printed as a raw SID (`S-1-…`): keep only this user's exact token SID or one of the two groups' SIDs.
  if (RAW_SID_RE.test(lower)) return groupSids.has(lower) || user.sid?.toLowerCase() === lower
  if (lower === 'nt authority\\system' || lower === 'system') return true
  if (lower === 'builtin\\administrators' || lower === 'administrators') return true
  return user.name !== undefined && lower === user.name.toLowerCase()
}

/**
 * The SIDs the folder's entries resolve to, when `icacls` can print them (`/sid`? no: a second listing with `/q` still prints names). The
 * group names are matched by name here, and a raw SID entry by the two well-known SIDs; this is the set `isKeptPrincipal` consults.
 */
const SYSTEM_SIDS = new Set([SID_SYSTEM.toLowerCase(), SID_ADMINISTRATORS.toLowerCase()])

/**
 * On Windows, give the folder an access list naming only this user, SYSTEM and Administrators — by SID, so a localized Windows reports
 * `BUILTIN\Administrateurs` or `NT-AUTORITÄT\SYSTEM` and still matches.
 *
 * Applied in ONE `icacls` invocation: `/reset` cannot combine with `/grant:r`, so the foreign entries are named explicitly with `/remove`
 * (which removes a DENY as well as an ALLOW — `/remove:g` left an explicit deny in place, and the verify then rejected the folder) alongside
 * `/inheritance:r` and the three grants. That is what makes it atomic: a `/reset` followed by a separate grant would re-expose the folder to
 * inherited readers for a moment, and a user whose permission to change the list came from an explicit grant would lose it before the
 * replacement ran. A principal the listing prints as a raw SID gets the `*` prefix `icacls` requires for a numeric argument.
 */
function tightenWindowsAcl(directory: string, key: string = directory): boolean {
  if (posix) return true
  if (aclDone.has(key)) return true
  const tool = windowsAclTool()
  if (!tool) return false
  const identity = currentUserIdentity(tool)
  if (!identity.sid && !identity.name) return false
  // A SID is `*S-1-5-…`; without one, fall back to the exact account name, which icacls resolves in the current locale.
  const principal = identity.sid ? `*${identity.sid}` : identity.name!
  // The principals the folder names now that are NOT the three we want: those are removed in the same call.
  const foreign = (windowsAclEntries(directory) ?? [])
    .filter(name => !isKeptPrincipal(name, identity, SYSTEM_SIDS))
    // A raw SID needs the `*` prefix; a friendly name does not.
    .map(name => (RAW_SID_RE.test(name) ? `*${name}` : name))
  const args = [directory, '/inheritance:r']
  if (foreign.length > 0) args.push('/remove', ...foreign)
  args.push('/grant:r', `${principal}:(OI)(CI)F`, '/grant:r', `*${SID_SYSTEM}:(OI)(CI)F`, '/grant:r', `*${SID_ADMINISTRATORS}:(OI)(CI)F`)
  try {
    execFileSync(tool, args, { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return false
  }
  if (!verifyWindowsAcl(directory, identity)) return false
  aclDone.add(key)
  return true
}

/**
 * The folder's access list as `icacls` reports it, or `undefined` when it cannot be read.
 */
function windowsAclEntries(directory: string): string[] | undefined {
  const tool = windowsAclTool()
  if (!tool) return undefined
  try {
    const output = execFileSync(tool, [directory], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    // `icacls <folder>` prints "<path> <first principal>:<flags>" then one indented "<principal>:<flags>" per further entry. Cut at the
    // FIRST ":(" to drop the flags; then a principal that starts with the folder's own path has the path stripped off in front of it.
    const entries: string[] = []
    for (const raw of output.split(/\r?\n/)) {
      const line = raw.trim()
      const at = line.indexOf(':(')
      if (at < 0) continue
      let principal = line.slice(0, at).trim()
      if (principal.startsWith(directory)) principal = principal.slice(directory.length).trim()
      if (principal !== '') entries.push(principal)
    }
    return entries
  } catch {
    return undefined
  }
}

/**
 * Check a parsed Windows ACL entry list: fail closed when the list could not be read or is empty, and require every
 * entry to be this user, SYSTEM or the BUILT-IN Administrators group (exact group names, never a suffix).
 */
export function verifyWindowsAclEntries(entries: readonly string[] | undefined, identity: WindowsUserIdentity): boolean {
  if (!entries || entries.length === 0) return false
  return entries.every(principal => isKeptPrincipal(principal, identity, SYSTEM_SIDS))
}

/**
 * Check the applied list: every entry must be this user, SYSTEM or the BUILT-IN Administrators group, matched by the SAME rule the apply
 * step uses (exact group names, never a suffix), so a domain `Administrators` group cannot pass.
 */
function verifyWindowsAcl(directory: string, identity: WindowsUserIdentity): boolean {
  return verifyWindowsAclEntries(windowsAclEntries(directory), identity)
}

/**
 * Make and check our state folder (`<Harness home>/tameru`): a real folder, not a link, owned by this user and closed to everyone else.
 * Pins are the user's own standing instructions, so a folder that is not safe is refused (this throws) rather than used. Access for
 * group and others is removed; the owner's own bits are left as they are, so a folder made read-only stays read-only.
 *
 * On Windows there is no mode bit, so the access list is tightened instead and the result is checked: a failure to apply it, or an entry
 * naming a principal other than this user, SYSTEM or Administrators, means the pins are not private and the folder is refused.
 */
export function securePrivateDir(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) throw refused(directory, 'is not a folder')
  if (!posix) {
    // Applied and verified in one step. The memo is keyed by the folder's IDENTITY — device, inode AND creation time — so a folder deleted
    // and recreated under the same path is checked again: Windows reuses inode numbers quickly, and `birthtimeMs` changes when a folder is
    // recreated, so the pair distinguishes the two. A failure (no tool, no permission, a foreign principal left) refuses the folder.
    const key = `${directory}\u0000${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
    if (!tightenWindowsAcl(directory, key)) throw refused(directory, 'could not have its access list restricted to this user')
    return
  }
  if (stat.uid !== process.getuid?.()) throw refused(directory, 'belongs to another user')
  if ((stat.mode & 0o077) !== 0) chmodSync(directory, stat.mode & 0o700)
}

/**
 * One of our state files, or `undefined` when it does not exist. Throws when it cannot be trusted or read: in an unsafe folder, a link or
 * anything but a plain file, a file with other names (hard links), another user's file, or one that changed between the check and the
 * open. Checked by name first: Windows has no O_NOFOLLOW, and a FIFO must not be opened at all; O_NONBLOCK keeps one swapped in from
 * stalling the host.
 */
export function readPrivate(path: string): string | undefined {
  securePrivateDir(dirname(path))
  let before: ReturnType<typeof lstatSync>
  try {
    before = lstatSync(path)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined
    throw error
  }
  if (!before.isFile()) throw refused(path, 'is not a plain file')
  if (before.nlink > 1) throw refused(path, 'has other names (hard links)')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw refused(path, 'changed while it was being opened')
    if (stat.nlink > 1) throw refused(path, 'has other names (hard links)')
    if (stat.size > MAX_PRIVATE_FILE_BYTES) throw refused(path, 'is larger than the private state file limit')
    if (posix && stat.uid !== process.getuid?.()) throw refused(path, 'belongs to another user')
    // a file left readable by an older version is closed before it is read
    if (posix && (stat.mode & 0o077) !== 0) fchmodSync(fd, stat.mode & 0o700)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * Write one of our state files atomically, readable by its owner only. A file that is there but could not be read is never replaced, so
 * state that failed to load is not lost to the next save; a leftover temporary file is removed, never written through.
 */
export function writePrivate(path: string, text: string): void {
  readPrivate(path)
  const temporary = `${path}.${process.pid}.tmp`
  rmSync(temporary, { force: true })
  writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  renameSync(temporary, path)
}
