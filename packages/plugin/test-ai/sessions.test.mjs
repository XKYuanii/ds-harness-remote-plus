import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { sessionClient } from '../bin/ai-sessions.mjs'

const target = { hostId: 'local', workspaceId: 'work', sessionId: 'session-alpha' }

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-sessions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

void test('search preserves duplicate titles across workspaces and follows list cursors', async t => {
  const work = { workspaceId: 'work', title: 'Work' }
  const lab = { workspaceId: 'lab', title: 'Lab' }
  const client = sessionClient(async ({ op, hostId, workspaceId, cursor }) => {
    assert.equal(hostId, 'local')
    if (op === 'workspaces') return cursor === '1'
      ? { workspaces: [lab], nextCursor: null } : { workspaces: [work], nextCursor: '1' }
    assert.equal(op, 'sessions')
    if (workspaceId === 'lab') return { sessions: [{ sessionId: 'beta', title: 'AI' }], nextCursor: null }
    assert.equal(workspaceId, 'work')
    return cursor === '1'
      ? { sessions: [{ sessionId: target.sessionId, title: 'AI' }], nextCursor: null }
      : { sessions: [{ sessionId: 'gamma', title: 'AI notes' }], nextCursor: '1' }
  }, await sandbox(t))
  const search = async params => {
    const ids = []
    const cursors = new Set()
    let cursor
    do {
      assert.ok(!cursors.has(cursor))
      cursors.add(cursor)
      const page = await client({ op: 'search', hostId: 'local', ...params, ...(cursor && { cursor }) })
      for (const row of page.sessions) ids.push([row.hostId, row.workspaceId, row.sessionId, row.title].join('/'))
      cursor = page.nextCursor
      assert.ok(ids.length <= 3)
    } while (cursor)
    return ids.sort()
  }
  await runScenarios([
    { name: 'exact', run: async () => assert.deepEqual(await search({ query: 'ai', match: 'exact' }),
      ['local/lab/beta/AI', 'local/work/session-alpha/AI']) },
    { name: 'substring', run: async () => assert.deepEqual(await search({ query: 'aI', workspaceId: 'work' }),
      ['local/work/gamma/AI notes', 'local/work/session-alpha/AI']) },
    { name: 'ID', run: async () => assert.deepEqual(await search({ query: 'ALPHA' }), ['local/work/session-alpha/AI']) },
  ])
})

void test('native session controls resolve the exact same binding as send without touching the UI', async t => {
  const calls = []
  const client = sessionClient(async req => { calls.push(req); return {} }, await sandbox(t))
  const binding = 'fixed'
  const operationId = '1'.repeat(32)
  await client({ op: 'bind', ...target, binding })
  await client({ op: 'stop', binding, operationId })
  await client({ op: 'queue', binding })
  assert.deepEqual(calls, [{ op: 'status', ...target }, { ...target, op: 'stop', operationId }, { ...target, op: 'queue' }])
})

void test('a binding survives reopening, rejects retargeting and forwards exactly one unmodified prompt', async t => {
  const directory = await sandbox(t)
  const calls = []
  const bridge = async request => {
    calls.push(request)
    return { status: request.op === 'status' ? 'idle' : 'accepted' }
  }
  const binding = '项目A'
  await sessionClient(bridge, directory)({ op: 'bind', ...target, binding })
  assert.deepEqual(calls, [{ op: 'status', ...target }])
  const client = sessionClient(bridge, directory)
  await assert.rejects(client({ op: 'bind', ...target, hostId: 'remote', binding }))
  const send = {
    op: 'send', operationId: randomBytes(16).toString('hex'), mode: 'queue', text: '  原文🌱\r\n第二行  ',
    attachments: [
      { type: 'image', name: '图.png', mimeType: 'image/png', data: 'AAEC' },
      { type: 'file', name: 'note.txt', mimeType: 'text/plain', data: 'YQ==' },
    ],
  }
  await assert.rejects(client({ ...send, binding, ...target, hostId: 'remote' }))
  await client({ ...send, binding })
  await client({ op: 'unbind', binding })
  await assert.rejects(sessionClient(bridge, directory)({ ...send, binding }))
  assert.deepEqual(calls.filter(r => r.op !== 'status'), [{ ...send, ...target }])
})

void test('reply follows history back to the request and stops at the next user, even with repeated text', async t => {
  const requestId = randomUUID()
  const user = (seq, id) => ({ seq, role: 'user', requestId: id, text: '重复', attachments: [] })
  const answer = seq => ({ seq, role: 'assistant', text: String(seq), attachments: [] })
  const client = sessionClient(async ({ op, cursor }) => {
    if (op === 'wait' || op === 'status') return { status: 'idle', timedOut: false }
    assert.equal(op, 'read')
    return cursor === '9:5'
      ? { status: 'idle', messages: [user(1, randomUUID()), answer(2), user(3, requestId), answer(4)], nextCursor: null }
      : { status: 'idle', messages: [answer(5), user(6, randomUUID()), answer(7)], nextCursor: '9:5' }
  }, await sandbox(t))
  const request = { op: 'reply', ...target, requestId, timeoutMs: 0 }
  const reply = await client(request)
  assert.equal(reply.found, true)
  assert.deepEqual(reply.messages, [answer(4), answer(5)])
  const missing = await client({ ...request, requestId: randomUUID() })
  assert.equal(missing.found, false)
  assert.deepEqual(missing.messages, [])
})
