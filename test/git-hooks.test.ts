// The pre-push hook refuses pushes of backup/* branches. Local backup refs hold
// pre-rewrite history that must never reach the remote. The hook is exercised by
// feeding it the same stdin lines git passes it: `<local ref> <local sha> <remote ref> <remote sha>`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const hook = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'git-hooks', 'pre-push')
const SHA = '1'.repeat(40)
const ZERO = '0'.repeat(40)

const haveShell = spawnSync('sh', ['-c', 'exit 0']).status === 0
const skip = haveShell ? false : 'needs a POSIX shell to run the hook'

const run = (stdin: string) => spawnSync('sh', [hook], { input: stdin, encoding: 'utf8', timeout: 30_000 })

test('blocks creating a backup branch on the remote', { skip }, () => {
  const result = run(`refs/heads/backup/pre-squash ${SHA} refs/heads/backup/pre-squash ${ZERO}\n`)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /backup/)
})

test('blocks pushing a backup branch under another name', { skip }, () => {
  // The history is sensitive regardless of the name it is pushed to.
  const result = run(`refs/heads/backup/pre-squash ${SHA} refs/heads/main ${SHA}\n`)
  assert.equal(result.status, 1)
})

test('blocks updating an existing backup branch', { skip }, () => {
  const result = run(`refs/heads/backup/x ${SHA} refs/heads/backup/x ${SHA}\n`)
  assert.equal(result.status, 1)
})

test('allows ordinary branches', { skip }, () => {
  const result = run(`refs/heads/fix/thing ${SHA} refs/heads/fix/thing ${ZERO}\n`)
  assert.equal(result.status, 0)
})

test('allows deleting a remote backup branch', { skip }, () => {
  // An all-zero local sha means the remote ref is being deleted, which is
  // the one backup/* operation we want to permit.
  const result = run(`(delete) ${ZERO} refs/heads/backup/x ${SHA}\n`)
  assert.equal(result.status, 0)
})

test('blocks pushing HEAD of a checked-out backup branch under another name', { skip }, () => {
  // Git passes `HEAD` as the local ref for a `HEAD:dest` refspec, so the hook
  // resolves it via `git symbolic-ref`, which needs a real checked-out branch.
  const repo = mkdtempSync(join(tmpdir(), 'pre-push-'))
  const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  git(['init', '-q'])
  git(['config', 'user.email', 't@t'])
  git(['config', 'user.name', 't'])
  git(['commit', '-qm', 'init', '--allow-empty'])
  git(['checkout', '-qb', 'backup/pre-squash'])
  const result = spawnSync('sh', [hook], {
    cwd: repo, input: `HEAD ${SHA} refs/heads/review ${ZERO}\n`, encoding: 'utf8', timeout: 30_000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /backup/)
})
