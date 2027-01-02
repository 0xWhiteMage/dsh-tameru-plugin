import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { dshHome, findPython } from '../src/host/python.ts'
import { statusText } from '../src/host/status.ts'
import { apply, inject, name, packageDir } from '../src/host/index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('the manifest declares what the Harness reads, and nothing it does not need', () => {
  assert.equal(pkg.name, 'dsh-tameru')
  assert.ok(pkg.keywords.includes('dsh-plugin'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.manifestVersion, 1)
  assert.deepEqual(pkg.dsh.client, { platform: 'web' }, 'the browser half is declared')
  assert.equal(pkg.exports['./client'], './lib/client.js')
  const pin = readFileSync(join(root, 'DSH_PIN'), 'utf8').trim()
  assert.ok(pkg.engines.dsh.split('||').map((part: string) => part.trim()).includes(pin), 'engines.dsh includes the primary tested version named by DSH_PIN')
  for (const alpha of ['0.2.3-alpha.2', '0.2.3-alpha.3']) assert.ok(pkg.engines.dsh.includes(alpha), `the live-tested ${alpha} is admitted`)
  assert.equal(pkg.license, 'Apache-2.0')
  assert.equal(pkg.dependencies, undefined, 'the host half has no runtime dependencies')
  for (const file of pkg.files) assert.ok(!file.startsWith('src'), 'source is not shipped')
  assert.ok(pkg.files.includes('!**/__pycache__/**') && pkg.files.includes('!**/*.pyc'), 'compiled Python never ships')
  assert.ok(pkg.files.includes('docs/assets/') && pkg.files.includes('docs/images/real/'), 'the README images the plugin page renders are packed')
  assert.ok(!pkg.files.includes('docs/images/'), 'retired sample-data illustrations are not packed')
})

test('every admitted Harness version is named in the user-facing compatibility docs', () => {
  const admitted = pkg.engines.dsh.split('||').map((part: string) => part.trim()).filter(Boolean)
  for (const file of ['README.md', 'README.zh.md', 'CHANGELOG.md', 'docs/COMPATIBILITY.md']) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const version of admitted) assert.ok(text.includes(version), `${file} names admitted Harness version ${version}`)
  }
})

test('both READMEs describe the v0.1.0 release as a published prerelease', () => {
  const en = readFileSync(join(root, 'README.md'), 'utf8')
  const zh = readFileSync(join(root, 'README.zh.md'), 'utf8')
  assert.ok(en.includes('published as a GitHub prerelease'))
  assert.ok(zh.includes('预发布'), 'the Chinese README names the published prerelease')
  assert.ok(!zh.includes('草稿评估版本'), 'the Chinese README does not call the published release a draft')
})

test('the pinned Harness tarball is pinned by sha256, not just by name', () => {
  // The release asset can be re-uploaded in place; DSH_PIN.sha256 names the exact bytes CI accepts.
  const pin = readFileSync(join(root, 'DSH_PIN'), 'utf8').trim()
  const [sha, asset] = readFileSync(join(root, 'DSH_PIN.sha256'), 'utf8').trim().split(/\s+/)
  assert.match(sha, /^[0-9a-f]{64}$/, 'DSH_PIN.sha256 carries a sha256 digest')
  assert.equal(asset, `harness-${pin}.tar.gz`, 'the digest pins the tarball for the DSH_PIN asset')
})

test('the patch inserts one row and disables, overrides or configures nothing else', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8').split('\n').filter(line => !line.trim().startsWith('#') && line.trim())
  assert.deepEqual(patch, ['- insert:', '    - id: tameru', '      name: dsh-tameru'])
})

test('the plugin name and entry id are prefixed and unique to us', () => {
  assert.equal(name, 'dsh-tameru')
  assert.deepEqual(inject, ['commands', 'subprocess', 'tools', 'systemPrompt', 'connection'])
})

test('locale files exist for en and zh with a title and description', () => {
  for (const lang of ['en', 'zh']) {
    const meta = JSON.parse(readFileSync(join(root, 'locale', `${lang}.json`), 'utf8')).meta
    assert.ok(meta.title && meta.description)
  }
})

test('packageDir finds this package from source and from a built file', () => {
  assert.equal(packageDir(join(root, 'src', 'host')), root)
  assert.equal(packageDir(join(root, 'lib')), root)
})

test('python is found from the setting, then the Harness runtime, and never as a bare name on Windows', () => {
  const exists = (set: string[]) => (path: string) => set.includes(path)
  // The bundled path is resolved absolute, so the fixture must use the same resolved form.
  const bundled = resolve(join('C:\\dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
  const env = { DSH_HOME: 'C:\\dsh' }
  assert.deepEqual(findPython({ configured: 'C:\\x\\python.exe', env, platform: 'win32', exists: exists(['C:\\x\\python.exe']) }), { path: 'C:\\x\\python.exe', source: 'setting' })
  assert.equal(findPython({ configured: 'C:\\missing\\python.exe', env, platform: 'win32', exists: exists([bundled]) }), undefined, 'a wrong setting is not silently replaced')
  assert.deepEqual(findPython({ configured: 'python3', env: { DSH_HOME: '/dsh' }, platform: 'linux', exists: exists([]) }), { path: 'python3', source: 'setting' }, 'a bare command is resolved on PATH')
  // A bare name on Windows is resolved by the Harness on the child PATH, so a planted python.cmd earlier on PATH wins; a Windows setting
  // must be a real filesystem path.
  assert.equal(findPython({ configured: 'python', env, platform: 'win32', exists: exists(['python']) }), undefined, 'a bare name is not accepted on Windows')
  assert.equal(findPython({ configured: 'python.exe', env, platform: 'win32', exists: () => true }), undefined, 'nor is a bare .exe name')
  for (const rel of ['./python', '../python', 'venv/bin/python', '.\\python.exe', 'sub\\python.exe', 'C:sub\\python.exe']) {
    assert.equal(findPython({ configured: rel, env, platform: 'win32', exists: () => true }), undefined, `relative path ${rel} rejected on win32`)
    assert.equal(findPython({ configured: rel, env: { DSH_HOME: '/dsh' }, platform: 'linux', exists: () => true }), undefined, `relative path ${rel} rejected on linux`)
  }
  assert.deepEqual(findPython({ env, platform: 'win32', exists: exists([bundled]) }), { path: bundled, source: 'harness-runtime' })
  assert.equal(findPython({ env, platform: 'win32', exists: exists([]) }), undefined)
  assert.deepEqual(findPython({ env: { DSH_HOME: '/dsh' }, platform: 'linux', exists: exists([]) }), { path: 'python3', source: 'system' })
})

test('UNC paths, drive-relative roots, traversal segments, and NUL bytes are rejected in pythonPath and DSH_HOME', () => {
  const probed: string[] = []
  const exists = (p: string) => { probed.push(p); return true }
  const badWinPaths = [
    '\\\\attacker\\share\\python.exe',
    '//attacker/share/python.exe',
    '\\\\?\\UNC\\attacker\\share\\python.exe',
    '\\Windows\\python.exe',
    '/x/python',
    'C:\\Python\\..\\evil\\python.exe',
    'C:\\Python\\python.exe\0',
  ]
  for (const bad of badWinPaths) {
    assert.equal(findPython({ configured: bad, platform: 'win32', exists }), undefined, `win32 pythonPath rejects ${JSON.stringify(bad)}`)
    assert.equal(dshHome({ env: { DSH_HOME: bad }, platform: 'win32', home: () => 'C:\\Users\\u' }), join('C:\\Users\\u', '.dsh'), `win32 DSH_HOME rejects ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(probed, [], 'rejected configured paths are never probed on disk or over SMB')

  for (const bad of ['/usr/bin/../tmp/python', '/usr/bin/python3\0', 'python3\0', '.', '..']) {
    assert.equal(findPython({ configured: bad, platform: 'linux', exists }), undefined, `linux pythonPath rejects ${JSON.stringify(bad)}`)
  }
  for (const bad of ['/home/u/../evil', '/home/u/.dsh\0']) {
    assert.equal(dshHome({ env: { DSH_HOME: bad }, platform: 'linux', home: () => '/home/u' }), join('/home/u', '.dsh'), `linux DSH_HOME rejects ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(probed, [], 'rejected linux paths are never probed')
})

test('a relative DSH_HOME is ignored in favour of ~/.dsh so it never resolves into cwd', () => {
  assert.equal(dshHome({ env: { DSH_HOME: 'evilhome' }, platform: 'linux', home: () => '/home/u' }), join('/home/u', '.dsh'))
  assert.equal(dshHome({ env: { DSH_HOME: './evilhome' }, platform: 'linux', home: () => '/home/u' }), join('/home/u', '.dsh'))
  assert.equal(dshHome({ env: { DSH_HOME: 'evilhome' }, platform: 'win32', home: () => 'C:\\Users\\u' }), join('C:\\Users\\u', '.dsh'))
  const choice = findPython({ env: { DSH_HOME: 'evilhome' }, platform: 'linux', home: () => '/home/u', exists: () => true })
  assert.ok(choice, 'the bundled interpreter is still found under ~/.dsh')
  assert.ok(isAbsolute(choice!.path), `the path is absolute: ${choice!.path}`)
  assert.ok(!choice!.path.includes('evilhome'), 'the relative DSH_HOME is not used')
  assert.ok(choice!.path.includes('.dsh'), 'falls back to ~/.dsh')
})

test('DSH_HOME is honoured and ~/.dsh is the default', () => {
  const exists = () => true
  const a = findPython({ env: { DSH_HOME: '/custom' }, platform: 'linux', exists })
  // The bundled path is resolved absolute, so a configured home appears inside an absolute path.
  assert.ok(a?.path.includes('custom'), `the configured home is honoured: ${a?.path}`)
  assert.ok(isAbsolute(a!.path), 'and the path is absolute')
  const b = findPython({ env: {}, platform: 'linux', exists, home: () => '/home/u' })
  assert.ok(b?.path.includes('.dsh'))
})

test('the status text is honest in every state', () => {
  const base = { pluginVersion: '0.1.0', enabled: true, python: { path: '/p', source: 'setting' as const }, worker: undefined }
  assert.match(statusText({ ...base, enabled: false }), /behaves as stock/)
  assert.match(statusText({ ...base, python: undefined }), /no Python was found/)
  assert.match(statusText(base), /not started yet/)
  const version = { engineVersion: '1.10.0', vendoredFrom: 'a'.repeat(40), protocol: 2, presets: [], python: '3.12.14' }
  assert.match(statusText({ ...base, worker: { state: 'running', version } }), /Engine 1\.10\.0 .*aaaaaaa.*protocol 2.*Python 3\.12\.14/)
  assert.match(statusText({ ...base, worker: { state: 'disabled', lastError: 'timeout', version } }), /stopped after repeated failures \(timeout\).*stock/)
  assert.match(statusText({ ...base, worker: { state: 'running', lastError: 'bad_reply' } }), /original text is left as it is/)
})

function fakeCtx() {
  const registered: any[] = []
  const disposers: Array<() => void> = []
  return {
    registered,
    disposers,
    ctx: {
      commands: { register: (definition: any) => registered.push(definition) },
      subprocess: { spawn: () => assert.fail('the skeleton must not start a worker until /tameru asks') },
      effect: (setup: () => () => void) => disposers.push(setup()),
    },
  }
}

test('disabled means the plugin adds nothing at all', () => {
  const { ctx, registered, disposers } = fakeCtx()
  apply(ctx as any, { enabled: false })
  assert.equal(registered.length, 0)
  assert.equal(disposers.length, 0)
})

test('enabled adds one /tameru command, and nothing else is touched', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx as any, { pythonPath: join(root, 'does-not-exist') })
  assert.deepEqual(registered.map(c => c.name), ['tameru'])
  const reply = await registered[0].handler({})
  assert.equal(reply.kind, 'success')
  assert.match(reply.text, /no Python was found/)
})

test('the repository ships no source of other packages and keeps built output out of git', () => {
  assert.ok(readFileSync(join(root, '.gitignore'), 'utf8').includes('lib/'))
  assert.ok(existsSync(join(root, 'vendor', 'tameru', 'compress_context.py')))
  const top = readdirSync(root)
  for (const forbidden of ['.env', 'secrets.json', '.credentials.yaml']) assert.ok(!top.includes(forbidden))
})
