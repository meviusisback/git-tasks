// Regression: shell.exec on the session authority runs on the socket's serial lane and
// every call's 30s deadline starts when it is sent. A burst of parallel shell.exec (one
// per repo) therefore expires together ("request timed out after 30s: shell.exec" ->
// "N repo(s) failed to load"). sh() must keep ONE command in flight at a time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { host } from '@hermes/plugin-sdk'
import {
  fetchWorktrees,
  discoverLocalClones,
  resetClonesCache,
  fetchCheckoutState,
  withTimeout,
  resolveCheckoutLoading,
  knownOpenPrForBranch,
} from '../desktop/plugin.js'

const flush = () => new Promise(r => setTimeout(r, 0))

test('sh() keeps one shell.exec in flight even when callers fan out', async () => {
  const originalRequest = host.request
  const originalActive = host.state.activeSessionId

  let active = 0
  let maxActive = 0
  let calls = 0
  const scan = [
    '/home/alberto/repo/alpha/\tgit@github.com:meviusisback/alpha.git',
    '/home/alberto/repo/beta/\tgit@github.com:meviusisback/beta.git',
    '/home/alberto/repo/gamma/\tgit@github.com:meviusisback/gamma.git',
    '/home/alberto/repo/delta/\tgit@github.com:meviusisback/delta.git',
  ].join('\n')

  host.state.activeSessionId = { get: () => 'local-test-session' }
  host.request = async (method, params) => {
    assert.equal(method, 'shell.exec')
    active++
    maxActive = Math.max(maxActive, active)
    calls++
    await new Promise(r => setTimeout(r, 25)) // slower than a mocked instant reply
    active--
    const cmd = String((params && params.command) || '')
    if (cmd.includes('remote get-url')) return { code: 0, stdout: scan, stderr: '' }
    if (cmd.includes('$HOME')) return { code: 0, stdout: '/home/alberto', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }

  try {
    // fetchWorktrees fans out listWorktrees() for every discovered clone at once, plus
    // the clone scan itself: the same pattern that broke the Tasks page.
    await fetchWorktrees()
    await flush()
    assert.ok(calls >= 5, `expected several shell.exec calls, saw ${calls}`)
    assert.equal(maxActive, 1, 'shell.exec requests must not overlap')
  } finally {
    host.request = originalRequest
    host.state.activeSessionId = originalActive
  }
})

test('discoverLocalClones shares one in-flight scan across parallel callers', async () => {
  const originalRequest = host.request
  const originalActive = host.state.activeSessionId
  resetClonesCache()

  let calls = 0
  let maxActive = 0
  let active = 0
  const scan = '/home/alberto/repo/botty/\tgit@github.com:meviusisback/botty.git\n'

  host.state.activeSessionId = { get: () => 'local-test-session' }
  host.request = async (method, params) => {
    assert.equal(method, 'shell.exec')
    calls++
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(r => setTimeout(r, 15))
    active--
    const cmd = String((params && params.command) || '')
    if (cmd.includes('$HOME')) return { code: 0, stdout: '/home/alberto', stderr: '' }
    return { code: 0, stdout: scan, stderr: '' }
  }

  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => discoverLocalClones()))
    assert.equal(calls, 2, 'only one $HOME lookup and one clone scan should run')
    assert.equal(maxActive, 1, 'shell.exec requests must not overlap')
    for (const r of results) assert.equal(r.length, 1)
  } finally {
    resetClonesCache()
    host.request = originalRequest
    host.state.activeSessionId = originalActive
  }
})

test('urgent checkout checks jump ahead of queued background scans while staying serial', async () => {
  const originalRequest = host.request
  const originalActive = host.state.activeSessionId
  resetClonesCache()

  const order = []
  let active = 0
  let maxActive = 0
  let firstStarted
  const startedPromise = new Promise(r => { firstStarted = r })
  const scan = [
    '/home/alberto/repo/a/\tgit@github.com:meviusisback/a.git',
    '/home/alberto/repo/b/\tgit@github.com:meviusisback/b.git',
    '/home/alberto/repo/c/\tgit@github.com:meviusisback/c.git',
    '/home/alberto/repo/d/\tgit@github.com:meviusisback/d.git',
  ].join('\n')

  host.state.activeSessionId = { get: () => 'local-test-session' }
  host.request = async (method, params) => {
    assert.equal(method, 'shell.exec')
    active++
    maxActive = Math.max(maxActive, active)
    const cmd = String((params && params.command) || '')
    if (cmd.includes('worktree list')) {
      order.push('wt')
      if (firstStarted) { firstStarted(); firstStarted = null }
      await new Promise(r => setTimeout(r, 20))
      active--
      return { code: 0, stdout: '', stderr: '' }
    }
    if (cmd.includes('symbolic-ref')) {
      order.push('checkout')
      await new Promise(r => setTimeout(r, 5))
      active--
      return { code: 0, stdout: 'exists=1\ngit=1\nbranch=feat/x\ndirty=0\nupstream=\nahead=0\nbehind=0\nbase=\nadds=0\ndels=0\n', stderr: '' }
    }
    await new Promise(r => setTimeout(r, 5))
    active--
    if (cmd.includes('$HOME')) return { code: 0, stdout: '/home/alberto', stderr: '' }
    return { code: 0, stdout: scan, stderr: '' }
  }

  try {
    const wtPromise = fetchWorktrees()
    await startedPromise
    const checkoutPromise = fetchCheckoutState('/home/alberto/repo/a/wt', { kind: 'pr', repo: 'meviusisback/a', number: 1 }, { urgent: true })
    await Promise.all([wtPromise, checkoutPromise])
    assert.equal(maxActive, 1, 'shell.exec requests must not overlap')
    assert.ok(order.indexOf('checkout') > 0 && order.indexOf('checkout') < order.length - 1, `expected checkout to jump ahead of queued worktrees, got: ${order.join(',')}`)
  } finally {
    resetClonesCache()
    host.request = originalRequest
    host.state.activeSessionId = originalActive
  }
})

test('withTimeout rejects stalled promises', async () => {
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 25, 'Checkout check timed out'),
    /Checkout check timed out/,
  )
  assert.equal(await withTimeout(Promise.resolve('ok'), 100), 'ok')
})

test('resolveCheckoutLoading never sticks on paused or idle queries', () => {
  assert.equal(resolveCheckoutLoading({ fetchStatus: 'fetching', data: undefined, isError: false }), true)
  assert.equal(resolveCheckoutLoading({ fetchStatus: 'paused', data: undefined, isError: false }), false)
  assert.equal(resolveCheckoutLoading({ fetchStatus: 'idle', data: undefined, isError: false }), false)
  assert.equal(resolveCheckoutLoading({ fetchStatus: 'fetching', data: { path: '/x' }, isError: false }), false)
  assert.equal(resolveCheckoutLoading({ fetchStatus: 'idle', data: undefined, isError: true }), false)
})

test('knownOpenPrForBranch reuses open PR card metadata without a redundant lookup', () => {
  const pr = {
    kind: 'pr',
    repo: 'meviusisback/botty',
    number: 22,
    state: 'OPEN',
    title: 'Fix Hermes sticky active_profile',
    headRefName: 'meviusisback/security-fix-pr21',
    isCrossRepository: false,
    url: 'https://github.com/meviusisback/botty/pull/22',
  }
  assert.deepEqual(knownOpenPrForBranch(pr, 'meviusisback/security-fix-pr21'), {
    number: 22,
    url: 'https://github.com/meviusisback/botty/pull/22',
  })
  assert.equal(knownOpenPrForBranch(pr, 'some-other-branch'), null)
  assert.equal(knownOpenPrForBranch({ ...pr, kind: 'issue' }, 'meviusisback/security-fix-pr21'), null)
})
