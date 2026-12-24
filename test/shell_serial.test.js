// Regression: shell.exec on the session authority runs on the socket's serial lane and
// every call's 30s deadline starts when it is sent. A burst of parallel shell.exec (one
// per repo) therefore expires together ("request timed out after 30s: shell.exec" ->
// "N repo(s) failed to load"). sh() must keep ONE command in flight at a time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { host } from '@hermes/plugin-sdk'
import { fetchWorktrees } from '../desktop/plugin.js'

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
