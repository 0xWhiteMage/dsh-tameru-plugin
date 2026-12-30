import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCommand } from '../src/host/commands.ts'
import { MAX_PINS, MAX_PIN_CHARS, clean, filePins, memoryPins, pinsSection, refusal } from '../src/host/pins.ts'
import { statusText } from '../src/host/status.ts'
import { chatStatsOf } from '../src/host/step.ts'
import { apply, inject, name } from '../src/host/index.ts'
import { findPython } from '../src/host/python.ts'
import { load, nativeToolsPackage, skip, world } from './helpers/harness.ts'

const dir = (): string => mkdtempSync(join(tmpdir(), 'tameru-pins-'))

test('a pin is one clean line of at most 300 characters, never a duplicate, at most five', () => {
  const pins = memoryPins()
  assert.deepEqual(pins.add('c', '  never touch\tthe production\nconfig  '), { ok: true, pins: ['never touch the production config'] })
  assert.equal(pins.add('c', 'never touch the production config').ok, false, 'duplicate')
  assert.equal(pins.add('c', '   ').ok, false, 'empty')
  assert.equal(pins.add('c', 'x'.repeat(MAX_PIN_CHARS + 1)).ok, false, 'too long')
  assert.equal(pins.add('c', '😀'.repeat(MAX_PIN_CHARS)).ok, true, '300 astral characters fit')
  assert.equal(pins.add('c', '😀'.repeat(MAX_PIN_CHARS + 1)).ok, false, '301 astral characters do not')
  assert.ok(pins.remove('c', 2).ok, 'remove the astral pin')
  for (let i = 0; i < MAX_PINS - 1; i++) assert.ok(pins.add('c', `rule ${i}`).ok)
  assert.equal(pins.add('c', 'one more').ok, false, 'a sixth pin')
  assert.equal(pins.list('other').length, 0, 'chats are separate')
  assert.equal(clean('a b c\u0007d'), 'a b c d', 'line separators and control characters become spaces')
})

test('lines that look like credentials are refused, ordinary text is not', () => {
  for (const secret of ['use sk-abcdefghijklmnop1234 for it', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'AKIAABCDEFGHIJKLMNOP', 'password = hunter2hunter2', 'passphrase = correcthorsebattery', 'password = "a b c d e f"', 'token: abcdefgh12345678', 'token: "a b c d e f"', "password = \"correct horse's battery\"", 'xoxb-1234567890-abcdef', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmn']) assert.ok(refusal(secret), secret)
  for (const fine of ['never touch the production config', 'use the staging database, db-eu-staging', 'answer in Japanese', 'the token limit is 8000 per request', 'Generate a passphrase: preferably six random words']) assert.equal(refusal(fine), undefined, fine)
})

// The credential screen is a heuristic, but these are the shapes it was measured to miss: a vendor prefix with an underscore, an
// assignment whose keyword is joined to another word, an auth header, a URL with a password, a connection-string key, a webhook URL,
// and a bare high-entropy token. Ordinary instructions still pass, including a long hex-looking word and a sentence with an emoji.
test('the credential screen covers the vendor, assignment and high-entropy shapes it used to miss', () => {
  const secrets = [
    'sk_live_abcdefghijklmnop1234', // Stripe live key (underscore, not hyphen)
    'sk_test_abcdefghijklmnop1234',
    'glpat-abcdefghijklmnopqrst', // GitLab
    'GOCSPX-abcdefghijklmnopqrstuvwx', // Google OAuth client secret
    'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', // AWS secret (only the AKIA id was screened)
    '-----BEGIN private key-----', // lowercase PEM label
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7abc', // OpenSSH public key
    'secretKey=abcdefghijklmnop', // camelCase assignment (the old \b failed inside the word)
    'apiToken=abcdefghijklmnop',
    'clientSecret=abcdefghijklmnop',
    'refreshToken=abcdefghijklmnop',
    'apiSecret=abcdefghijklmnop',
    'privateToken=abcdefghijklmnop',
    'sessionToken=abcdefghijklmnop',
    'bearerToken=abcdefghijklmnop',
    'privateKey=abcdefghijklmnop',
    'accessKey=abcdefghijklmnop',
    'authKey=abcdefghijklmnop',
    'sessionKey=abcdefghijklmnop',
    'signingKey=abcdefghijklmnop',
    'encryptionKey=abcdefghijklmnop',
    'functionsKey=abcdefghijklmnop',
    'subscriptionKey=abcdefghijklmnop',
    'ACCESS_TOKEN=abcdefghijklmnop',
    'auth_token: abcdefghijklmnop',
    'AccountKey=abc123def456ghi789jkl012', // connection-string key
    'Authorization: Bearer abcdef1234567890abcdef',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    "curl -H 'X-API-Key: hunter22secret' https://example.com",
    "curl -H 'PRIVATE-TOKEN: hunter22secret' https://example.com",
    "curl -H 'X-Client-Secret: hunter22secret' https://example.com",
    "curl -H 'X-Access-Key: hunter22secret' https://example.com",
    "curl -H 'X-Session-Key: hunter22secret' https://example.com",
    "curl -H 'X-Auth-Key: hunter22secret' https://example.com",
    "curl -H 'X-Signing-Key: hunter22secret' https://example.com",
    "curl -H 'X-Encryption-Key: hunter22secret' https://example.com",
    'postgres://admin:s3cr3tpass@host/db', // password in a URL
    'https://hooks.slack.com/services/T000/B000/abcdefghijklmnop',
    'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
    'a3f9c1d8e7b6a5f4c3d2e1b0a9f8e7d6', // bare 32-hex token
    'a3f9c1d8e7b6a5f4c3d2e1b0a9f8e7d6 then keep docs/images/real/compaction-card.png', // a trailing path must not hide it
    'c2VjcmV0OiBodW50ZXIyaHVudGVyMg==', // bare base64 token
    'token: c2VjcmV0OiBodW50ZXIyaHVudGVyMg==.', // bare base64 ending a sentence
    'Use c2VjcmV0OiBodW50ZXIyaHVudGVyMg==. Done', // base64 then a sentence end
    'c2VjcmV0OiBodW50ZXIyaHVudGVyMg== then keep docs/images/real/compaction-card.png', // a trailing path must not hide the token
    'c2VjcmV0OiBodW50ZXIyaHVudGVyMg==/abcd/file.ts', // a glued path must not hide the token either
    // A short unquoted password: the value shape must keep refusing 8-11 character assignments, not only 12+.
    'password = hunter22',
    'password = mypass12',
    'token: abcdefg12',
    'password = 16-character abc123SECRET',
    'passphrase = correct horse battery',
    'passphrase = correct horse battery 123!',
    'passphrase = use choose prefer 99999999 characters',
    'passphrase = 99999999 characters',
    'passphrase = minimum 12345678901234567890123456789012 characters',
    'DB_PASSWORD=16-character minimum',
    'apiToken: 16-character minimum',
    // A service-prefixed assignment (the keyword joined to a service name).
    'DB_PASSWORD=hunter2hunter2',
    'AWS_SECRET_KEY=abcdefghijklmnop',
    'REDIS_PASSWORD=abcdefgh12',
  ]
  for (const secret of secrets) assert.ok(refusal(secret), secret)
  // Ordinary instructions that must still be pinnable — including the shapes the widened screen used to refuse by accident: a versioned
  // source path (the base64 rule matched across the `/` and stopped at the dot), an image path, a design token (`token` matched inside
  // `designToken`), and punctuated passphrase advice.
  for (const fine of ['the token limit is 8000 per request', 'Generate a passphrase: preferably six random words', 'Generate a passphrase: preferably, use six random words.', 'Password: 16-character minimum', 'Password: 16-character minimum with symbols', 'Password: 16-character minimum and one uppercase letter', 'Password: at least 16 characters', 'Password: use at least 16 characters.', 'Password: 16 characters or more', 'Password: at a minimum of 16 characters', 'Password: use a 16-character minimum', 'Password: 16-character minimum with one or more symbols', 'Password: 16-character minimum, one uppercase letter', 'Password: 16 characters minimum', 'Password: 16-character minimum with mixed case,numbers,symbols', 'Password: 16 character minimum with one or more symbols', 'Token: 4 chars on average in English', 'Token: 16-character minimum with symbols', 'commit a3f9c1d8', 'use the staging database, db-eu-staging', 'family 👨‍👩‍👧 matters', 'Never delete the production database without asking', 'keep {{this}} literal', 'Do not edit src/components/ButtonGroupV2.tsx', 'Do not edit src/components/ButtonGroupV2.tsx in the checkout flow', 'Do not replace docs/images/real/compaction-card.png', 'Use designToken=colors.brand.primary', 'Do not edit app/EnterpriseDashboardV2/_components/UsageChart.tsx', 'AbcdEfghIjklMnopQrstUvwxYz1234567890abcd/abcd/file.ts', 'Authorization: required for all API routes', 'Proxy-Authorization: required for all API routes', "curl -H 'X-Request-Id: tracevalue' https://example.com", "curl -H 'Max-Tokens: 4096' https://example.com", "curl -H 'X-Token-Limit: 4096' https://example.com", 'keep AbcdEfghIjklMnopQrstUvwx1-component/abcd/file.ts unchanged']) assert.equal(refusal(fine), undefined, fine)
})

// An assignment whose whole unquoted value is an environment-variable reference names where the secret lives, not the secret:
// `clientSecret=process.env.OAUTH_CLIENT_SECRET`, `apiToken=${API_TOKEN}`, `password=$DB_PASSWORD`. Quoted values and literal
// credentials are unchanged: a pin still refuses `clientSecret="process.env.X"`, shell fallbacks holding a literal, punctuation-glued literals, and every literal assignment.
test('environment-variable references pass the credential screen, literals still refuse', () => {
  for (const fine of [
    'clientSecret=process.env.OAUTH_CLIENT_SECRET',
    'Use clientSecret=process.env.OAUTH_CLIENT_SECRET in production',
    'apiToken=${API_TOKEN}',
    'privateKey=process.env.PRIVATE_KEY',
    'password=$DB_PASSWORD',
    'token=process.env["API_TOKEN"]',
    "secret=process.env['API_TOKEN']",
    'refreshToken=process.env.REFRESH_TOKEN.',
    'passphrase=$SSH_PASSPHRASE',
    'passphrase=$SSH_PASSPHRASE.',
    'password: $DB_PASSWORD // loaded at startup',
    'passphrase=$SSH_PASSPHRASE /* loaded at startup */',
    'token=process.env.API_TOKEN/* from deployment */',
    'clientSecret=process.env.CLIENT_SECRET/* optional */',
    'clientSecret=process.env.CLIENT_SECRET/* required */',
    'Use {clientSecret: process.env.OAUTH_CLIENT_SECRET}',
    'Use (clientSecret=process.env.OAUTH_CLIENT_SECRET) in production',
    'apiToken=${API_TOKEN}.',
  ]) assert.equal(refusal(fine), undefined, fine)
  for (const secret of [
    'clientSecret=abcdefghijklmnop',
    'refreshToken=abcdefghijklmnop',
    'clientSecret=process.env.OAUTH_CLIENT_SECRET=extra',
    'clientSecret="process.env.OAUTH_CLIENT_SECRET"',
    'passphrase=correcthorsebattery',
    'passphrase="a b c d e f"',
    'clientSecret=${OAUTH_CLIENT_SECRET:-abcdefghijklmnop}',
    'clientSecret=process.env.OAUTH_CLIENT_SECRET,abcdefghijklmnop',
    'clientSecret=process.env.OAUTH_CLIENT_SECRET;abcdefghijklmnop',
    'clientSecret=process.env.OAUTH_CLIENT_SECRET}-extra',
    'clientSecret=process.env.OAUTH_CLIENT_SECRET)abcdefghijklmnop',
    'password: super//secret',
    'password: $DB_PASSWORD // hunter22secret',
    'passphrase=$SSH_PASSPHRASE /* correcthorsebattery */',
    'token=process.env.API_TOKEN/* hunter22secret */',
    'password=abc.defgh',
    'token=abc.defgh/* from deployment */',
    'password: $DB_PASSWORD // hunter22',
    'password: $DB_PASSWORD // password',
    'password: $DB_PASSWORD // abc.defgh',
    'password: $DB_PASSWORD // abc_def12',
    'token=process.env.API_TOKEN/* from deployment */ abcdefghijklmnop',
  ]) assert.ok(refusal(secret), secret)
})

// A bare credential-header label names a header, not a value: literal credential material still refuses, but a complete environment
// reference or ordinary policy prose after the colon is not the secret itself.
test('bare credential header labels are value-aware: literals refuse, references and prose pass', () => {
  for (const fine of [
    'Signing-Key: required for release builds',
    'For release builds, Signing-Key: required for all artifacts.',
    'When the input contains "{", Signing-Key: required for all artifacts.',
    "It isn't '{', Signing-Key: required for all artifacts.",
    'The pattern `{"a":1}` is quoted, Signing-Key: required for all artifacts.',
    'Note "Expected {, token: missing", Signing-Key: required for all artifacts.',
    'For release builds, signing_key: required for all artifacts.',
    'Signing-Key: required. Rotate it every 90 days.',
    'signing_key: process.env.RELEASE_SIGNING_KEY',
    'privateKey: process.env.PRIVATE_KEY',
    'Use {privateKey: localConfig.privateKey}',
    'Use {privateKey: localConfig.privateKey} in production.',
    "Use {privateKey: localConfig['privateKey']}",
    '{clientSecret: localConfig.clientSecret}',
    '{"clientSecret": localConfig.clientSecret}',
    "{'clientSecret': localConfig.clientSecret}",
    '{"privateKey": localConfig.privateKey}',
    "{'privateKey': localConfig.privateKey}",
    '{clientSecret: localConfig?.clientSecret}',
    '{clientSecret: keys[0].clientSecret}',
    '{clientSecret: keys[0].clientSecret, as: 1}',
    '{clientSecret: keys[0].clientSecret /* release config */}',
    '{clientSecret: keys[0].clientSecret/* release config */}',
    '{clientSecret: process.env.CLIENT_SECRET /* injected at runtime */}',
    '{clientSecret: process.env.CLIENT_SECRET/* injected at runtime */}',
    '{clientSecret: process.env.CLIENT_SECRET /* injected-at-runtime */}',
    '{clientSecret: process.env.X /* token: optional */}',
    '{clientSecret: process.env.X /* token: required */}',
    '{clientSecret: process.env.X /* token: optional. */}',
    '{clientSecret: process.env.X /* clientSecret: optional */}',
    '{clientSecret: process.env.X /* apiToken: required */}',
    'https://example.com/docs/internationalization',
    '/api/*/config',
    'set x = 1 // Keep internationalization enabled',
    '// X-API-Key: required.',
    '// passphrase: optional.',
    "Use 1/2 then {other: '/x', clientSecret: config.clientSecret}",
    'Use "{...base, clientSecret: config.clientSecret}"',
    'Use "{other, clientSecret: config.clientSecret}"',
    "{['clientSecret']: localConfig.clientSecret}",
    "{[`clientSecret`]: localConfig.clientSecret}",
    "{'X-Functions-Key': localConfig.functionsKey}",
    "{'Ocp-Apim-Subscription-Key': localConfig.subscriptionKey}",
    "{public_signing_key: 'abcdefghijklmnop'}",
    "{clientSecret: config['https://example.com/key']}",
    "{[token]: 'selected'}",
    '{"clientSecret": keys[0].clientSecret}',
    'PRIVATE-TOKEN: required for all routes',
    'X-API-Key: required for all API routes',
    "curl -H 'X-Private-Key: required for release builds' https://example.com",
    "curl -H 'X-Idempotency-Key: request-123' https://example.com",
    "curl -H 'X-Cache-Key: shard-7' https://example.com",
    'X-API-Key: required, except for health checks',
    'X-API-Key: automatically required for all API routes',
    'access_key: $DEPLOY_KEY',
    'session-key: ${SESSION_KEY}',
    "curl -H 'X-Access-Key: ${RELEASE_SIGNING_KEY}' https://example.com",
    '{/* see https://example.com/docs */ clientSecret: config.clientSecret}',
    '{clientSecret: process.env.CLIENT_SECRET /* use SecretsManagerClient */}',
    "{clientSecret: config['/api/*'].clientSecretName}",
    "{['public_signing_key' /* c */]: 'abcdefghijklmnop'}",
    "{[/* c */ 'public_signing_key']: 'abcdefghijklmnop'}",
  ]) assert.equal(refusal(fine), undefined, fine)
  for (const secret of [
    'signing_key: hunter22secret',
    'password: optional',
    'token: required',
    'password: super//secret',
    'For release builds, signing_key: hunter22secret',
    'For release builds, clientSecret=abcdefghijklmnop',
    'privateKey: abcdefghijklmnop',
    "Use {accessKey: 'abcdefghijklmnop'}",
    'Use {accessKey: abcdefghijklmnop}',
    'Use {accessKey: localConfig.accessKey}-extra',
    "{clientSecret: 'abcdefghijklmnop'}",
    '{"clientSecret": abcdefghijklmnop}',
    "{'privateKey': 'abcdefghijklmnop'}",
    '{accessKey: abcdefghijklmnop}',
    '{"accessKey": abcdefghijklmnop}',
    "{clientSecret: localConfig.clientSecret+'abcdefghijklmnop'}",
    "{clientSecret: localConfig.clientSecret + 'abcdefghijklmnop'}",
    "{clientSecret: localConfig?.clientSecret ? 'abcdefghijklmnop' : undefined}",
    "{clientSecret: localConfig.clientSecret === 'abcdefghijklmnop'}",
    "{clientSecret: null ?? 'abcdefghijklmnop'}",
    "{clientSecret: undefined ?? 'abcdefghijklmnop'}",
    "{clientSecret: useProd ? 'abcdefghijklmnop' : undefined}",
    "{['clientSecret']: null ?? 'abcdefghijklmnop'}",
    "{[ 'clientSecret']: null ?? 'abcdefghijklmnop'}",
    "{['clientSecret' /* c */]: null ?? 'abcdefghijklmnop'}",
    "{[/* c */ 'clientSecret']: null ?? 'abcdefghijklmnop'}",
    "{// clientSecret: hunter22secret}",
    '// clientSecret: hunter22secret',
    "{other: 1, // clientSecret: hunter22secret}",
    "{clientSecret: /* abcdefghijklmnop */ process.env.X}",
    "{clientSecret: process.env.X /* hunter22secret */}",
    "{clientSecret: process.env.X/* hunter22secret */}",
    "{x: /}/, clientSecret: null ?? 'abcdefghijklmnop'}",
    "{clientSecret: localConfig.clientSecret /* , */ ?? 'abcdefghijklmnop'}",
    "{'X-API-Key': null ?? 'abcdefghijklmnop'}",
    "{[`clientSecret`]: null ?? 'abcdefghijklmnop'}",
    "{'X-Functions-Key': null ?? 'abcdefghijklmnop'}",
    "{'Ocp-Apim-Subscription-Key': null ?? 'abcdefghijklmnop'}",
    "{'CF-Access-Client-Secret': null ?? 'abcdefghijklmnop'}",
    "Don't use this. {other: 1, clientSecret: null ?? 'abcdefghijklmnop'}",
    "See https://example.com/x. {other: 1, clientSecret: null ?? 'abcdefghijklmnop'}",
    "It isn't '{', see {other: 1, clientSecret: null ?? 'abcdefghijklmnop'}",
    'Use "{other: 1, clientSecret: null ?? \'abcdefghijklmnop\'}"',
    'Use "quoted text. {other: 1, clientSecret: null ?? \'abcdefghijklmnop\'} "',
    'Use " then {other: "x", clientSecret: null ?? \'abcdefghijklmnop\'}',
    'Use "{...base, clientSecret: null ?? \'abcdefghijklmnop\'}"',
    'Use "{other, clientSecret: null ?? \'abcdefghijklmnop\'}"',
    // Prose slashes are not regex delimiters: pairing them must not swallow the object opener or an inner brace.
    "x/y {z/w, clientSecret: null ?? 'abcdefghijklmnop'}",
    "Use foo/bar {other: 1, clientSecret: null ?? 'abcdefghijklmnop'} and baz/qux.",
    "{a: x/y {b: c/d}, clientSecret: null ?? 'abcdefghijklmnop'}",
    "{a: 1, b: return /}/ , clientSecret: null ?? 'abcdefghijklmnop'}",
    'See //example.com/x then {other: 1, clientSecret: null ?? \'abcdefghijklmnop\'}',
    "{/* c */ clientSecret: null ?? 'abcdefghijklmnop'}",
    "{other: 1, /* c */ clientSecret: null ?? 'abcdefghijklmnop'}",
    "{clientSecret /* c */: null ?? 'abcdefghijklmnop'}",
    "{'X-API-Key': 'abcdefghijklmnop'}",
    "curl -H 'X-Access-Key: abcdefgh' https://example.com",
    'curl -H X-API-Key:abcdefgh https://api.example.com',
    'curl -H X-Signing-Key:abcdefgh https://api.example.com',
    "curl -H 'PRIVATE-TOKEN: abcdefgh' https://example.com",
    "curl -H 'X-Functions-Key: hunter22secret' https://example.com",
    "curl -H 'Ocp-Apim-Subscription-Key: hunter22secret' https://example.com",
    "curl -d 'password=$hunter22secret' https://example.com",
    'Signing-Key: hunter22secret',
    'PRIVATE-TOKEN: hunter22secret',
    'api_key: "hunter22secret"',
    'encryption-key: abcdefgh',
    'signing_key: ${RELEASE_SIGNING_KEY:-hunter22secret}',
    'signing_key: process.env.X,hunter22',
  ]) assert.ok(refusal(secret), secret)
})

test('pins in a file persist across instances, survive damage, and leave nothing else behind', () => {
  const folder = dir()
  try {
    const first = filePins(join(folder, 'tameru'))
    assert.ok(first.add('chat-1', 'rule one').ok && first.add('chat-1', 'rule two').ok && first.add('chat-2', 'other').ok)
    const second = filePins(join(folder, 'tameru'))
    assert.deepEqual(second.list('chat-1'), ['rule one', 'rule two'])
    assert.deepEqual(readdirSync(join(folder, 'tameru')), ['pins.json'], 'no temporary file is left')
    assert.ok(second.remove('chat-1', 1).ok)
    assert.deepEqual(filePins(join(folder, 'tameru')).list('chat-1'), ['rule two'])
    assert.equal(second.remove('chat-1', 9).ok, false)
    writeFileSync(join(folder, 'tameru', 'pins.json'), '{ this is not json', 'utf8')
    assert.deepEqual(filePins(join(folder, 'tameru')).list('chat-1'), [], 'a damaged file reads as empty')
    const refused = filePins(join(folder, 'tameru')).add('chat-1', 'fresh start')
    assert.equal(refused.ok, false, 'a damaged file is not silently overwritten')
    assert.match(refused.ok ? '' : refused.reason, /could not be read/i)
    assert.equal(readFileSync(join(folder, 'tameru', 'pins.json'), 'utf8'), '{ this is not json')
    filePins(join(folder, 'tameru')).purge()
    assert.deepEqual(JSON.parse(readFileSync(join(folder, 'tameru', 'pins.json'), 'utf8')).chats, {})
    assert.ok(filePins(join(folder, 'tameru')).add('chat-1', 'fresh start').ok, 'and can be written again after purge')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

// A pin saved before the screen was widened can hold a shape it now hides (a full commit hash, say). Filtering happens on the way OUT, so an
// ordinary edit in that chat must not rewrite the chat from the filtered list and erase it — the visible list and the stored list are separate.
test('a pin the screen now hides survives an ordinary edit in the same chat', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    const legacy = 'Use commit e5f73f3d1cbd97f0853d80040b8bf067be097c05 as the baseline'
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: [legacy], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.deepEqual(store.list('chat'), [], 'the hidden pin is not shown')
    assert.ok(store.add('chat', 'Run tests before pushing').ok)
    // The hidden pin is still on disk in its original slot, and the genuinely new visible record is appended after it.
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, [legacy, 'Run tests before pushing'])
    assert.deepEqual(store.list('chat'), ['Run tests before pushing'], 'the hidden pin still stays out of the view')
    // Removing the visible one leaves the hidden one on disk.
    assert.ok(store.remove('chat', 1).ok)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, [legacy])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

// A chat can be full of VISIBLE pins while also holding a hidden one. The cap must count the visible list, and a successful add must reach
// the prompt: the stored records are ordered visible-first, so the cap never drops a pin the user just added.
test('hidden pins do not crowd out a new visible pin, and the result matches the next list', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    const hidden = 'Use commit e5f73f3d1cbd97f0853d80040b8bf067be097c05 as the baseline'
    const visible = ['rule one', 'rule two', 'rule three', 'rule four']
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: [...visible, hidden], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.deepEqual(store.list('chat'), visible)
    const added = store.add('chat', 'Run tests before pushing')
    assert.ok(added.ok)
    // The result describes what the model will see, and the next list agrees with it.
    assert.deepEqual(added.ok ? added.pins : [], [...visible, 'Run tests before pushing'])
    assert.deepEqual(store.list('chat'), [...visible, 'Run tests before pushing'], 'the new pin reaches the prompt')
    // The hidden pin is still stored.
    assert.ok(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins.includes(hidden))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('an ordinary edit preserves duplicate visible records already in the file', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['alpha', 'alpha', 'beta'], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.deepEqual(store.list('chat'), ['alpha', 'alpha', 'beta'])
    const added = store.add('chat', 'gamma')
    assert.ok(added.ok)
    assert.deepEqual(added.ok ? added.pins : [], ['alpha', 'alpha', 'beta', 'gamma'])
    assert.deepEqual(store.list('chat'), ['alpha', 'alpha', 'beta', 'gamma'])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['alpha', 'alpha', 'beta', 'gamma'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a full visible list does not push inactive stored pins out of the next edit', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    const hidden = 'Use commit e5f73f3d1cbd97f0853d80040b8bf067be097c05 as the baseline'
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['alpha', 'alpha', 'beta', 'gamma', hidden], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.ok(store.add('chat', 'delta').ok)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['alpha', 'alpha', 'beta', 'gamma', hidden, 'delta'])
    assert.ok(store.remove('chat', 5).ok)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['alpha', 'alpha', 'beta', 'gamma', hidden])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('removing a pin promotes valid overflow into the result and the next list', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['one', 'two', 'three', 'four', 'five', 'six'], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    const removed = store.remove('chat', 1)
    assert.ok(removed.ok)
    assert.deepEqual(removed.ok ? removed.pins : [], ['two', 'three', 'four', 'five', 'six'])
    assert.deepEqual(store.list('chat'), ['two', 'three', 'four', 'five', 'six'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('overflow rows behind a refused legacy row keep promoting after each removal', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    const hidden = 'Use commit e5f73f3d1cbd97f0853d80040b8bf067be097c05 as the baseline'
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['one', 'two', 'three', 'four', 'five', hidden, 'six', 'seven'], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))

    assert.ok(store.remove('chat', 1).ok)
    assert.deepEqual(store.list('chat'), ['two', 'three', 'four', 'five', 'six'], 'the first overflow row promotes')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['two', 'three', 'four', 'five', hidden, 'six', 'seven'])

    assert.ok(store.remove('chat', 1).ok)
    assert.deepEqual(store.list('chat'), ['three', 'four', 'five', 'six', 'seven'], 'the second overflow row still promotes')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['three', 'four', 'five', hidden, 'six', 'seven'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('undo restores a removed pin at its old position and keeps displaced overflow stored', () => {
  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['one', 'two', 'three', 'four', 'five', 'six'], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.ok(store.remove('chat', 2).ok)
    assert.deepEqual(store.list('chat'), ['one', 'three', 'four', 'five', 'six'], 'the overflow pin is promoted')
    assert.equal(store.add('chat', 'two').ok, false, 'the old plain-add undo shape still hits the visible cap')

    const restored = store.restore('chat', 'two', 2)
    assert.ok(restored.ok)
    assert.deepEqual(restored.ok ? restored.pins : [], ['one', 'two', 'three', 'four', 'five'])
    assert.deepEqual(store.list('chat'), ['one', 'two', 'three', 'four', 'five'], 'the pin is back at its old position')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['one', 'two', 'three', 'four', 'five', 'six'], 'the displaced overflow pin is still stored')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('undo clamps a valid restore position when other pins were removed in the meantime', () => {
  const mem = memoryPins()
  for (const text of ['P1', 'P2', 'P3', 'P4', 'P5']) assert.ok(mem.add('chat', text).ok)
  assert.ok(mem.remove('chat', 5).ok)
  assert.ok(mem.remove('chat', 1).ok)
  assert.deepEqual(mem.restore('chat', 'P5', 5), { ok: true, pins: ['P2', 'P3', 'P4', 'P5'] })
  assert.deepEqual(mem.list('chat'), ['P2', 'P3', 'P4', 'P5'])

  // Clamps down to position 1 when all visible pins were removed
  const empty = memoryPins()
  assert.deepEqual(empty.restore('chat', 'P5', 5), { ok: true, pins: ['P5'] })

  // Invalid positions outside 1..MAX_PINS and refused text still fail
  for (const bad of [0, -1, 1.5, NaN, MAX_PINS + 1]) {
    const res = mem.restore('chat', 'P6', bad)
    assert.equal(res.ok, false, `position ${bad} should fail`)
    if (!res.ok) assert.equal(res.reason, `Choose a position from 1 to ${MAX_PINS}.`)
  }
  assert.equal(mem.restore('chat', 'sk-abcdefghijklmnop1234', 5).ok, false, 'credential screen still applies on clamped restore')

  const folder = dir()
  try {
    const file = join(folder, 'tameru', 'pins.json')
    mkdirSync(join(folder, 'tameru'), { recursive: true })
    const hidden = 'Use commit e5f73f3d1cbd97f0853d80040b8bf067be097c05 as the baseline'
    writeFileSync(file, JSON.stringify({ version: 1, chats: { chat: { pins: ['P1', 'P2', hidden, 'P3', 'P4', 'P5'], updated: 1 } } }))
    const store = filePins(join(folder, 'tameru'))
    assert.ok(store.remove('chat', 5).ok)
    assert.ok(store.remove('chat', 1).ok)
    const restored = store.restore('chat', 'P5', 5)
    assert.deepEqual(restored, { ok: true, pins: ['P2', 'P3', 'P4', 'P5'] })
    assert.deepEqual(store.list('chat'), ['P2', 'P3', 'P4', 'P5'])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.chat.pins, ['P2', hidden, 'P3', 'P4', 'P5'], 'hidden row stays intact when restore clamps')

    // All visible pins removed, only hidden legacy row left
    writeFileSync(file, JSON.stringify({ version: 1, chats: { onlyHidden: { pins: [hidden], updated: 1 } } }))
    const restoredEmpty = store.restore('onlyHidden', 'P5', 5)
    assert.deepEqual(restoredEmpty, { ok: true, pins: ['P5'] })
    assert.deepEqual(store.list('onlyHidden'), ['P5'])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats.onlyHidden.pins, ['P5', hidden])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a folder that cannot be written gives an error message, not an exception', () => {
  const folder = dir()
  try {
    writeFileSync(join(folder, 'blocker'), 'a file where a folder is needed')
    const result = filePins(join(folder, 'blocker', 'inside')).add('c', 'rule')
    assert.ok(!result.ok && /Could not save the pins/.test(result.reason))
    assert.ok(!existsSync(join(folder, 'blocker', 'inside')))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('the prompt section is the user\'s lines, numbered, and empty when there are none', () => {
  assert.equal(pinsSection([]), '')
  const text = pinsSection(['never touch the production config', 'use {{db}} for staging'])
  assert.match(text, /^## Pinned by the user \(Tameru\)/)
  assert.ok(text.includes('1. never touch the production config') && text.includes('2. use {{db}} for staging'), '{{...}} is kept literally')
})

test('the pin commands: add, list, remove, purge, and what a bad request says', () => {
  const pins = memoryPins()
  const w = { id: 'chat-9' } as never
  const env = { session: w, meter: undefined, stats: chatStatsOf(new WeakMap(), w), pins, status: () => 'STATUS' }
  assert.match(runCommand('pin Never touch the production config', env).text, /Pinned \(1 of 5\)[\s\S]*1\. Never touch the production config/)
  assert.equal(runCommand('pin', env).kind, 'error')
  assert.equal(runCommand('pin sk-abcdefghijklmnop1234', env).kind, 'error')
  assert.match(runCommand('pins', env).text, /^1\. Never touch/)
  assert.equal(runCommand('unpin 7', env).kind, 'error')
  assert.equal(runCommand('unpin x', env).kind, 'error')
  assert.match(runCommand('unpin 1', env).text, /^Removed\./)
  assert.match(runCommand('pins', env).text, /No pins in this chat/)
  runCommand('pin keep me', env)
  assert.match(runCommand('purge', env).text, /forgot the pins/)
  assert.deepEqual(pins.list('chat-9'), [])
  assert.equal(runCommand('pin x', { ...env, pins: undefined }).kind, 'error')
})

test('the status text counts pins, with or without Python', () => {
  const base = { pluginVersion: '0.1.0', enabled: true, python: { path: 'p', source: 'setting' as const }, worker: undefined, pins: 2 }
  assert.match(statusText(base), /2 pinned lines in this chat/)
  assert.match(statusText({ ...base, python: undefined, pins: 1 }), /pins and the Artifact Trail still work[\s\S]*1 pinned line in this chat/)
})

test('through the real prompt assembler a pin reaches the system prompt verbatim, per chat, and curly braces cannot break assembly', { skip }, async () => {
  const w = await world()
  const folder = dir()
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = folder
  try {
    const { LocalSubprocessRuntime } = await load('@deepseek-ai/dsh-subprocess-local')
    w.ctx.plugin(LocalSubprocessRuntime)
    w.ctx.plugin(await load(nativeToolsPackage))
    const registered: Array<{ name: string; handler: (call: unknown) => Promise<{ kind: string; text: string }> }> = []
    w.ctx.provide('commands')
    w.ctx.set('commands', { register: (definition: never) => registered.push(definition) })
    w.ctx.plugin({ name, inject, apply }, { pythonPath: findPython()?.path ?? 'python' })
    await new Promise(resolve => setTimeout(resolve, 150))
    const session = w.session as unknown as { id: string }
    const agent = { id: 'a1', session: w.session, ctx: w.ctx }
    const handler = registered[0]!.handler
    assert.equal((await handler({ agent, rawInput: 'pin Use {{staging_db}} and never touch production' })).kind, 'success')
    const assemble = async (target: unknown) => w.ctx.systemPrompt.assemble({ agent: target, scope: target, modelSelection: { provider: 'p', model: 'm' }, toolSet: undefined })
    const assembly = await assemble(agent)
    const section = (assembly.sections as Array<{ name: string; text: string }>).find(s => s.name === 'tameru:pins')
    assert.ok(section, 'the section is part of the prompt')
    assert.ok(section.text.includes('1. Use {{staging_db}} and never touch production'), 'verbatim, braces included')
    const other = { id: 'a2', session: { id: 'someone-else' }, ctx: w.ctx }
    const none = (await assemble(other)).sections.find((s: { name: string }) => s.name === 'tameru:pins')
    assert.equal(none?.text ?? '', '', 'another chat has no pin')
    assert.ok(session.id)
    assert.deepEqual(JSON.parse(readFileSync(join(folder, 'tameru', 'pins.json'), 'utf8')).chats[session.id].pins, ['Use {{staging_db}} and never touch production'])
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
    await w.ctx.fiber.dispose()
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a chat id like __proto__ is an ordinary chat in the pin file, and a damaged chats field reads as empty', () => {
  const folder = dir()
  try {
    const pins = filePins(folder)
    assert.deepEqual(pins.add('__proto__', 'keep the schema'), { ok: true, pins: ['keep the schema'] })
    assert.deepEqual(pins.add('constructor', 'second chat'), { ok: true, pins: ['second chat'] })
    assert.deepEqual(filePins(folder).list('__proto__'), ['keep the schema'])
    assert.deepEqual(filePins(folder).list('constructor'), ['second chat'])
    assert.deepEqual(filePins(folder).list('toString'), [])
    assert.equal(({} as Record<string, unknown>).pins, undefined, 'Object.prototype untouched')
    writeFileSync(join(folder, 'pins.json'), JSON.stringify({ version: 1, chats: [] }))
    assert.deepEqual(filePins(folder).list('0'), [])
    writeFileSync(join(folder, 'pins.json'), JSON.stringify({ version: 1, chats: { broken: null, odd: 5, kept: { pins: ['still here'], updated: 1 } } }))
    assert.deepEqual(filePins(folder).add('next', 'saves despite damaged entries'), { ok: true, pins: ['saves despite damaged entries'] })
    assert.deepEqual(filePins(folder).list('kept'), ['still here'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('repeated comments in a pin are screened quickly, in every place a comment may sit around an object key', () => {
  // each comment used to double the readings the key pattern tried, so about thirty of them stalled the host
  const run = '/**/'.repeat(60)
  for (const text of [`{${run}x`, `{[${run}x`, `{token${run}!`, `{["token"${run}!`]) {
    const started = performance.now()
    assert.equal(refusal(text), undefined)
    assert.ok(performance.now() - started < 2000, `${text.slice(0, 12)}… took ${Math.round(performance.now() - started)} ms`)
  }
  for (const text of [
    `{${run}token: "hunter22secret"}`,
    `{["token"${run}]: "hunter22secret"}`,
    `{token${run}: "hunter22secret"}`,
    `{${'/**/'.repeat(50)}! password: "hunter22secret"`,
    '{/* a * b ** c */ clientSecret: null ?? "hunter22secret"}',
    '{/* one */ /* two */ // three\n clientSecret: null ?? "hunter22secret"}',
  ]) assert.match(refusal(text) ?? '', /looks like a credential/, text.slice(-40))
  assert.equal(refusal(`{${'/**/'.repeat(50)}token: process.env.TOKEN}`), undefined, 'a reference behind comments stays pinnable')
})

test('corrupt JSON, future schema versions, and malformed top-level pin files are never silently overwritten', () => {
  const folder = dir()
  try {
    const file = join(folder, 'pins.json')
    const cases: Array<[string, string]> = [
      ['corrupt JSON', '{ this is not json'],
      ['empty file', ''],
      ['future version', JSON.stringify({ version: 2, chats: { other: { pins: ['keep me'], updated: 1 } } })],
      ['array chats', JSON.stringify({ version: 1, chats: [] })],
      ['null payload', 'null'],
    ]
    for (const [label, payload] of cases) {
      writeFileSync(file, payload, 'utf8')
      const store = filePins(folder)
      assert.deepEqual(store.list('other'), [], `${label}: reads as empty`)
      for (const [op, result] of [
        ['add', store.add('chat-1', 'new pin')],
        ['remove', store.remove('other', 1)],
        ['restore', store.restore('chat-1', 'new pin', 1)],
      ] as const) {
        assert.equal(result.ok, false, `${label}: ${op} refuses to overwrite`)
        assert.match(result.ok ? '' : result.reason, /could not be read/i, `${label}: ${op} explains why`)
        assert.equal(readFileSync(file, 'utf8'), payload, `${label}: ${op} leaves file untouched`)
      }
    }
    // Missing file still starts empty and allows writes.
    rmSync(file)
    const fresh = filePins(folder)
    assert.deepEqual(fresh.list('chat-1'), [])
    assert.deepEqual(fresh.add('chat-1', 'rule one'), { ok: true, pins: ['rule one'] })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
