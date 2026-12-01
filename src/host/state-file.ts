import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'

// Modes and owners are POSIX only: on Windows the folder keeps the access list it inherits from the user's profile, and only the link and
// plain-file checks apply.
const posix = process.platform !== 'win32'

const refused = (path: string, why: string): Error => new Error(`${path} ${why}, so Tameru leaves it alone`)

/** Folders whose Windows access list this process has tightened successfully, so `icacls` runs once per folder, not once per read. */
const aclDone = new Set<string>()

/**
 * The Windows ACL helper, by absolute path. `execFileSync('icacls', …)` resolves the name on the child PATH, and on Windows the current
 * working directory is searched before PATH, so a Harness started in an attacker-controlled workspace could run a planted `icacls.exe`.
 * The system copy lives under `%SystemRoot%\System32`; if it is not there, hardening is skipped rather than guessed.
 */
function windowsAclTool(): string | undefined {
  const root = process.env.SystemRoot?.trim()
  if (!root) return undefined
  const tool = join(root, 'System32', 'icacls.exe')
  return existsSync(tool) ? tool : undefined
}

/**
 * On Windows, replace the access list with one that names this user (plus SYSTEM and Administrators, which the OS needs) and nothing else.
 *
 * `inheritance:r` alone only stops *inherited* entries, so an explicit grant for another account already on the folder survived it. `/reset`
 * clears the folder's explicit entries and its inheritance first, then the three grants are added back. Returns true when it was applied;
 * a failure is not remembered, so the next access tries again instead of leaving the folder unwatched for the session.
 */
function tightenWindowsAcl(directory: string): boolean {
  if (posix) return true
  if (aclDone.has(directory)) return true
  const tool = windowsAclTool()
  const user = process.env.USERNAME?.trim()
  if (!tool || !user) return false
  const domain = process.env.USERDOMAIN?.trim()
  const principal = domain ? `${domain}\\${user}` : user
  try {
    execFileSync(tool, [directory, '/reset'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    execFileSync(tool, [directory, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`, '/grant:r', 'SYSTEM:(OI)(CI)F', '/grant:r', 'BUILTIN\\Administrators:(OI)(CI)F'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    aclDone.add(directory)
    return true
  } catch {
    return false
  }
}

/**
 * The folder's access list as `icacls` reports it, or `undefined` when it cannot be read. Used to check that the hardening took effect.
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
      // The first entry is prefixed by the folder path; drop everything up to the last space of that path.
      if (principal.startsWith(directory)) principal = principal.slice(directory.length).trim()
      if (principal !== '') entries.push(principal)
    }
    return entries
  } catch {
    return undefined
  }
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
    if (!tightenWindowsAcl(directory)) throw refused(directory, 'could not have its access list restricted to this user')
    const entries = windowsAclEntries(directory)
    // A readable list lets us check the result; an unreadable one (no tool, no permission) leaves the applied list as the evidence.
    if (entries !== undefined) {
      const user = process.env.USERNAME?.trim().toLowerCase()
      for (const principal of entries) {
        const name = principal.toLowerCase()
        // SYSTEM and Administrators are needed by the OS; this user is the owner. Anything else is another principal on the folder.
        const allowed = /^(?:nt authority\\)?system$/.test(name) || /^(?:builtin\\)?administrators$/.test(name) || (user !== undefined && name.endsWith(`\\${user}`))
        if (!allowed) throw refused(directory, `grants access to ${principal}`)
      }
    }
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
