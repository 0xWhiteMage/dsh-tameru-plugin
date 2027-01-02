import { join } from 'node:path'
import { normalizeSettings } from './settings.ts'
import { readPrivate, writePrivate } from './state-file.ts'
import type { TameruSettings } from './step.ts'

/**
 * Settings the user changed in the Tameru panel, in one small file of our own (`<Harness home>/tameru/settings.json`). They sit on top of
 * the values in the profile's patch file and survive a restart. A damaged file reads as empty; nothing here ever throws.
 */
export function readSaved(directory: string): TameruSettings {
  return loadSaved(directory) ?? {}
}

/** The saved settings, `{}` when no file exists yet, or `undefined` when the file is there but could not be read or parsed as version 2. */
export function loadSaved(directory: string): TameruSettings | undefined {
  let text: string | undefined
  try {
    text = readPrivate(join(directory, 'settings.json'))
  } catch {
    return undefined
  }
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as { version?: unknown; settings?: unknown }
    if (record.version !== 2) return undefined
    if (typeof record.settings !== 'object' || record.settings === null || Array.isArray(record.settings)) return undefined
    return normalizeSettings(record.settings)
  } catch {
    return undefined
  }
}

/** Write the saved settings atomically. Returns an error message, or `undefined` on success. */
export function writeSaved(directory: string, settings: TameruSettings): string | undefined {
  try {
    writePrivate(join(directory, 'settings.json'), JSON.stringify({ version: 2, settings }))
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
