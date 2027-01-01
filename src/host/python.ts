import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve } from 'node:path'

const WINDOWS_LOCAL_ROOT = /^[A-Za-z]:[\\/]/

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (value.includes('\0')) return false
  if (value.split(/[\\/]+/).includes('..')) return false
  return platform === 'win32' ? WINDOWS_LOCAL_ROOT.test(value) : posix.isAbsolute(value)
}

export interface PythonLookup {
  /** An explicit setting wins. */
  configured?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  home?: () => string
}

export interface PythonChoice {
  path: string
  source: 'setting' | 'harness-runtime' | 'system'
}

/** `$DSH_HOME` when it is an absolute path, falling back to `~/.dsh` so a relative value never resolves into the process cwd. */
export function dshHome(lookup: PythonLookup = {}): string {
  const env = lookup.env ?? process.env
  const platform = lookup.platform ?? process.platform
  const configured = env.DSH_HOME?.trim()
  if (configured && isAbsoluteForPlatform(configured, platform)) return configured
  return join((lookup.home ?? homedir)(), '.dsh')
}

/** The bundled interpreter's path, made absolute from the validated Harness home. */
export function bundledPythonPath(lookup: PythonLookup = {}): string {
  const platform = lookup.platform ?? process.platform
  const home = dshHome(lookup)
  const relative = platform === 'win32'
    ? join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
    : join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3')
  return resolve(relative)
}

/**
 * Where to find a Python for the worker, in order: the setting; the interpreter bundled with the Harness; on Linux and macOS
 * only, `python3` on the PATH. On Windows there is no bare `python` fallback: that name can resolve to the Microsoft Store alias.
 * Returns `undefined` when none applies, and the plugin then leaves everything as stock and says why.
 *
 * A configured value that is a bare command name (no separator) is accepted on Linux and macOS, where the subprocess service resolves
 * it on the PATH, but NOT on Windows: there the Harness resolves it on the child PATH, so a planted `python.cmd`/`python.EXE` earlier on
 * the PATH wins. A Windows setting must be a filesystem path that exists.
 */
export function findPython(lookup: PythonLookup = {}): PythonChoice | undefined {
  const exists = lookup.exists ?? existsSync
  const platform = lookup.platform ?? process.platform
  const configured = lookup.configured?.trim()
  // A bare command name is resolved on PATH by the subprocess service; `existsSync` only understands filesystem paths.
  // Any path containing a separator must be absolute so a relative `pythonPath` never resolves into an untrusted workspace cwd.
  if (configured) {
    if (configured.includes('\0')) return undefined
    const bareCommand = !configured.includes('/') && !configured.includes('\\')
    if (bareCommand) {
      if (platform === 'win32' || configured === '.' || configured === '..') return undefined
      return { path: configured, source: 'setting' }
    }
    if (!isAbsoluteForPlatform(configured, platform)) return undefined
    return exists(configured) ? { path: configured, source: 'setting' } : undefined
  }
  const bundled = bundledPythonPath(lookup)
  if (exists(bundled)) return { path: bundled, source: 'harness-runtime' }
  if (platform !== 'win32') return { path: 'python3', source: 'system' }
  return undefined
}
