import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { filePins } from '../src/host/pins.ts'
import { loadSaved, readSaved, writeSaved } from '../src/host/saved-settings.ts'
import { MAX_PRIVATE_FILE_BYTES, isKeptPrincipal, readPrivate, resolveWindowsAclTool, securePrivateDir, verifyWindowsAclEntries } from '../src/host/state-file.ts'

const posix = process.platform !== 'win32'
// The absolute path the plugin itself uses, so a planted icacls on the child PATH cannot be what the test exercises.
const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
const mode = (path: string): number => statSync(path).mode & 0o777

test('a same-named account in another Windows domain is not this user', () => {
  const identity = { sid: 'S-1-5-21-1000', name: 'CORP\\alice' }
  assert.equal(isKeptPrincipal('CORP\\alice', identity, new Set()), true)
  assert.equal(isKeptPrincipal('S-1-5-21-1000', identity, new Set()), true)
  assert.equal(isKeptPrincipal('OTHER\\alice', identity, new Set()), false)
  assert.equal(isKeptPrincipal('alice', identity, new Set()), false)
  assert.equal(isKeptPrincipal('S-1-1-0', identity, new Set()), false)
  assert.equal(isKeptPrincipal('alice', { name: 'alice' }, new Set()), true)
})

test('Windows ACL verification fails closed when entries are unreadable, empty, or contain foreign principals', () => {
  const identity = { sid: 'S-1-5-21-1000', name: 'CORP\\alice' }
  assert.equal(verifyWindowsAclEntries(undefined, identity), false, 'unreadable ACL must fail closed')
  assert.equal(verifyWindowsAclEntries([], identity), false, 'empty ACL must fail closed')
  assert.equal(verifyWindowsAclEntries(['CORP\\alice', 'NT AUTHORITY\\SYSTEM', 'BUILTIN\\Administrators'], identity), true)
  assert.equal(verifyWindowsAclEntries(['S-1-5-21-1000', 'S-1-5-18', 'S-1-5-32-544'], identity), true)
  assert.equal(verifyWindowsAclEntries(['CORP\\alice', 'BUILTIN\\Users'], identity), false)
  assert.equal(verifyWindowsAclEntries(['CORP\\alice', 'S-1-1-0'], identity), false)
  assert.equal(verifyWindowsAclEntries(['CORP\\alice', 'OTHER\\alice'], identity), false)
})

test('pins and settings are written readable by their owner only, in a folder only the owner can open', { skip: !posix && 'POSIX modes only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { mode: 0o755 })
    writeFileSync(join(folder, 'pins.json'), JSON.stringify({ version: 1, chats: {} }), { mode: 0o644 })
    assert.deepEqual(filePins(folder).add('chat', 'keep the schema'), { ok: true, pins: ['keep the schema'] })
    assert.equal(writeSaved(folder, { share: 0.5 }), undefined)
    assert.equal(mode(folder), 0o700)
    assert.equal(mode(join(folder, 'pins.json')), 0o600)
    assert.equal(mode(join(folder, 'settings.json')), 0o600)
    assert.deepEqual(readSaved(folder), { share: 0.5 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// On Windows there is no mode bit to set: the folder inherits its access list from the user's profile. The plugin replaces that list with
// one that names this user (plus SYSTEM and Administrators, which the OS needs) and nothing else — by SID, so a localized Windows matches,
// in ONE icacls invocation so the folder is never briefly re-exposed. The result is verified, and verification is memoised.
test('on Windows the state folder loses its inherited access list and every explicit foreign grant, in one step', { skip: posix && 'Windows ACL only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-acl-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { recursive: true })
    // Two explicit grants for well-known accounts that are not the user, planted on the folder.
    execFileSync(icacls, [folder, '/grant', 'BUILTIN\\Users:(OI)(CI)R'], { encoding: 'utf8' })
    execFileSync(icacls, [folder, '/grant', 'BUILTIN\\Guests:(OI)(CI)R'], { encoding: 'utf8' })
    const before = execFileSync(icacls, [folder], { encoding: 'utf8' })
    assert.match(before, /\(I\)/, 'the folder starts with an inherited access list')
    assert.match(before, /BUILTIN\\Users/i, 'and an explicit foreign grant')
    assert.match(before, /BUILTIN\\Guests/i, 'and a second one')
    // Reading through the plugin's own path calls securePrivateDir, which tightens and verifies the list once.
    assert.deepEqual(readSaved(folder), {})
    const after = execFileSync(icacls, [folder], { encoding: 'utf8' })
    assert.doesNotMatch(after, /\(I\)/, 'no inherited entry remains')
    assert.doesNotMatch(after, /BUILTIN\\Users/i, 'the first foreign grant is gone')
    assert.doesNotMatch(after, /BUILTIN\\Guests/i, 'the second foreign grant is gone')
    assert.match(after, new RegExp(process.env.USERNAME ?? 'User'), 'this user is named explicitly')
    assert.match(after, /SYSTEM/i, 'SYSTEM is kept, which the OS needs')
    assert.match(after, /Administrators/i, 'Administrators is kept, which the OS needs')
    // Verification is memoised: 20 further reads do not launch 20 more icacls processes (one costs ~35 ms).
    const started = Date.now()
    for (let i = 0; i < 20; i++) assert.deepEqual(readSaved(folder), {})
    assert.ok(Date.now() - started < 500, 'the ACL is applied and verified once per folder, not on every read')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// An explicit DENY entry is a foreign principal too: `/remove:g` removes only ALLOW entries, so a deny survived the tighten and the verify then
// refused the folder — pins and settings became unreadable for a user who had once denied another account. `/remove` removes both kinds.
test('on Windows an explicit DENY entry is removed, so the folder is still usable', { skip: posix && 'Windows ACL only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-deny-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { recursive: true })
    execFileSync(icacls, [folder, '/deny', 'BUILTIN\\Guests:(OI)(CI)R'], { encoding: 'utf8' })
    assert.match(execFileSync(icacls, [folder], { encoding: 'utf8' }), /Guests/i, 'the deny is planted')
    // The folder must be accepted, not refused for the entry it just failed to remove.
    assert.deepEqual(readSaved(folder), {}, 'the folder is usable')
    assert.doesNotMatch(execFileSync(icacls, [folder], { encoding: 'utf8' }), /Guests/i, 'the deny entry is gone')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The memo is keyed by the folder's identity, not its path: a folder deleted and recreated under the same path must be checked again, or it keeps
// its inherited access list and another account can read the state saved into it.
// The memo is keyed by the folder's identity (device, inode and creation time), not its path: a folder deleted and recreated under the same path
// must be checked again, or it keeps its inherited access list and another account can read the state saved into it.
test('on Windows a recreated state folder is checked again, not trusted on the old path', { skip: posix && 'Windows ACL only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-recreate-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { recursive: true })
    securePrivateDir(folder)
    assert.doesNotMatch(execFileSync(icacls, [folder], { encoding: 'utf8' }), /\(I\)/, 'the first folder is private')
    // Delete and recreate: the new folder inherits its access list again.
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder, { recursive: true })
    const inherited = execFileSync(icacls, [folder], { encoding: 'utf8' })
    assert.match(inherited, /\(I\)/, 'the recreated folder inherits its access list again')
    // The second call must tighten the NEW folder: a memo keyed on the old folder's identity does not cover it.
    securePrivateDir(folder)
    const after = execFileSync(icacls, [folder], { encoding: 'utf8' })
    assert.doesNotMatch(after, /\(I\)/, 'the recreated folder is tightened again')
    assert.match(after, /SYSTEM/i, 'SYSTEM is kept')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a leftover temporary file, even a link planted elsewhere, is replaced and never written through', { skip: !posix && 'symlinks need privileges on Windows' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'untouched')
    mkdirSync(folder)
    symlinkSync(outside, join(folder, `pins.json.${process.pid}.tmp`))
    writeFileSync(join(folder, `settings.json.${process.pid}.tmp`), 'stale')
    assert.deepEqual(filePins(folder).add('chat', 'one'), { ok: true, pins: ['one'] })
    assert.equal(writeSaved(folder, { shorten: false }), undefined)
    assert.equal(readFileSync(outside, 'utf8'), 'untouched')
    assert.deepEqual(filePins(folder).list('chat'), ['one'])
    assert.deepEqual(readSaved(folder), { shorten: false })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an older version\'s readable files are closed on the first read, before any save', { skip: !posix && 'POSIX modes only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { mode: 0o755 })
    writeFileSync(join(folder, 'pins.json'), JSON.stringify({ version: 1, chats: { chat: { pins: ['old'], updated: 1 } } }), { mode: 0o644 })
    writeFileSync(join(folder, 'settings.json'), JSON.stringify({ version: 2, settings: { share: 0.5 } }), { mode: 0o644 })
    assert.deepEqual(filePins(folder).list('chat'), ['old'])
    assert.deepEqual(readSaved(folder), { share: 0.5 })
    assert.equal(mode(folder), 0o700)
    assert.equal(mode(join(folder, 'pins.json')), 0o600)
    assert.equal(mode(join(folder, 'settings.json')), 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a linked state file or folder is never read or written through', { skip: !posix && 'symlinks need privileges on Windows' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'pins.json'), JSON.stringify({ version: 1, chats: { chat: { pins: ['planted'], updated: 1 } } }))
    const linkedFolder = join(root, 'linked')
    symlinkSync(elsewhere, linkedFolder)
    assert.deepEqual(filePins(linkedFolder).list('chat'), [], 'a linked folder reads as empty')
    assert.equal(filePins(linkedFolder).add('chat', 'x').ok, false, 'and is not written')
    assert.match(writeSaved(linkedFolder, { shorten: false }) ?? '', /not a folder/)
    const folder = join(root, 'tameru')
    mkdirSync(folder)
    symlinkSync(join(elsewhere, 'pins.json'), join(folder, 'pins.json'))
    assert.deepEqual(filePins(folder).list('chat'), [], 'a linked file reads as empty')
    assert.match(readFileSync(join(elsewhere, 'pins.json'), 'utf8'), /planted/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a FIFO in place of a state file is not opened, so the host never stalls on it', { skip: !posix && 'POSIX only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder)
    execFileSync('mkfifo', [join(folder, 'pins.json'), join(folder, 'settings.json')])
    assert.deepEqual(filePins(folder).list('chat'), [])
    assert.deepEqual(readSaved(folder), {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('state that could not be read is never saved over, and a read-only folder stays read-only', { skip: (!posix || process.getuid?.() === 0) && 'POSIX, not root' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { mode: 0o700 })
    const saved = JSON.stringify({ version: 1, chats: { other: { pins: ['keep me'], updated: 1 } } })
    writeFileSync(join(folder, 'pins.json'), saved, { mode: 0o200 })
    writeFileSync(join(folder, 'settings.json'), JSON.stringify({ version: 2, settings: { share: 0.5 } }), { mode: 0o200 })
    assert.deepEqual(filePins(folder).list('chat'), [], 'reads as empty')
    assert.match(filePins(folder).add('chat', 'new').ok ? '' : filePins(folder).add('chat', 'new').reason, /could not be read/i, 'but is not saved over')
    assert.ok(writeSaved(folder, { shorten: false }))
    chmodSync(join(folder, 'pins.json'), 0o600)
    chmodSync(join(folder, 'settings.json'), 0o600)
    assert.equal(readFileSync(join(folder, 'pins.json'), 'utf8'), saved)
    assert.deepEqual(readSaved(folder), { share: 0.5 })
    chmodSync(join(folder, 'settings.json'), 0o200)
    assert.equal(loadSaved(folder), undefined, 'unreadable, not empty')
    chmodSync(join(folder, 'settings.json'), 0o600)

    chmodSync(folder, 0o555)
    assert.deepEqual(filePins(folder).list('other'), ['keep me'])
    assert.equal(mode(folder), 0o500, 'group and others lose access; the owner gains none')
    assert.match(filePins(folder).purge() ?? '', /EACCES|permission/i, 'purge says it could not forget')
    chmodSync(folder, 0o700)
    assert.deepEqual(filePins(folder).list('other'), ['keep me'])
  } finally {
    chmodSync(join(root, 'tameru'), 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a state file with a second name is neither read nor saved over', { skip: !posix && 'POSIX only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder)
    const other = join(root, 'other.json')
    writeFileSync(other, JSON.stringify({ version: 1, chats: { chat: { pins: ['linked'], updated: 1 } } }), { mode: 0o644 })
    linkSync(other, join(folder, 'pins.json'))
    assert.deepEqual(filePins(folder).list('chat'), [])
    assert.equal(filePins(folder).add('chat', 'x').ok, false)
    assert.equal(mode(other), 0o644, 'the other name keeps its mode')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveWindowsAclTool accepts only local drive-rooted SystemRoot paths without traversal', () => {
  const alwaysExists = () => true
  assert.equal(resolveWindowsAclTool('C:\\Windows', alwaysExists), 'C:\\Windows\\System32\\icacls.exe')
  assert.equal(resolveWindowsAclTool('D:\\WinNT\\', alwaysExists), 'D:\\WinNT\\System32\\icacls.exe')
  assert.equal(resolveWindowsAclTool('C:\\Windows', () => false), undefined)
  for (const bad of [
    undefined,
    '',
    '   ',
    '.',
    'Windows',
    'C:Windows',
    '\\\\attacker\\share',
    '\\\\?\\C:\\Windows',
    '/etc',
    'C:\\Windows\\..\\Temp',
    'C:\\Windows\0extra',
  ]) {
    assert.equal(resolveWindowsAclTool(bad, alwaysExists), undefined, `SystemRoot ${JSON.stringify(bad)} must be rejected`)
  }
})

test('readPrivate refuses a state file larger than MAX_PRIVATE_FILE_BYTES', { skip: !posix && 'POSIX only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-size-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { mode: 0o700 })
    const file = join(folder, 'settings.json')
    writeFileSync(file, Buffer.alloc(MAX_PRIVATE_FILE_BYTES + 1, 0x20), { mode: 0o600 })
    assert.throws(() => readPrivate(file), /larger than the private state file limit/)
    assert.equal(loadSaved(folder), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadSaved returns undefined for corrupt, empty, unsupported-version, or malformed settings.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'tameru-state-'))
  try {
    const folder = join(root, 'tameru')
    mkdirSync(folder, { mode: 0o700 })
    const file = join(folder, 'settings.json')
    assert.deepEqual(loadSaved(folder), {}, 'missing file reads as empty and writable')

    const invalidCases: Array<[string, string]> = [
      ['empty file', ''],
      ['whitespace-only file', '   \n\t  '],
      ['corrupt JSON', '{"version":2'],
      ['JSON null root', 'null'],
      ['JSON array root', '[]'],
      ['JSON primitive root', '42'],
      ['older version 1', '{"version":1,"settings":{"shorten":false}}'],
      ['future version 3', '{"version":3,"settings":{"shorten":false}}'],
      ['string version', '{"version":"2","settings":{}}'],
      ['missing version', '{"settings":{}}'],
      ['missing settings', '{"version":2}'],
      ['null settings', '{"version":2,"settings":null}'],
      ['array settings', '{"version":2,"settings":[]}'],
      ['string settings', '{"version":2,"settings":"bad"}'],
      ['number settings', '{"version":2,"settings":123}'],
      ['boolean settings', '{"version":2,"settings":true}'],
    ]
    for (const [label, body] of invalidCases) {
      writeFileSync(file, body, { mode: 0o600 })
      assert.equal(loadSaved(folder), undefined, `${label}: loadSaved must return undefined`)
      assert.deepEqual(readSaved(folder), {}, `${label}: readSaved still falls back to empty`)
    }

    writeFileSync(file, JSON.stringify({ version: 2, settings: {} }), { mode: 0o600 })
    assert.deepEqual(loadSaved(folder), {}, 'valid empty v2 settings')
    writeFileSync(file, JSON.stringify({ version: 2, settings: { share: 0.5 } }), { mode: 0o600 })
    assert.deepEqual(loadSaved(folder), { share: 0.5 }, 'valid v2 settings')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
