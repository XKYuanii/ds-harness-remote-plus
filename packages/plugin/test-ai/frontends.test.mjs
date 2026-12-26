import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { Readable, Writable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cli, listenHttp, mcp, rpc } from '../bin/dsh-ai.mjs'
import { controls } from '../bin/ai-sessions.mjs'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const target = { hostId: 'local', workspaceId: 'test-space', sessionId: 'test-session' }
const image = { type: 'image', name: '原图.png', mimeType: 'image/png', data: 'AAEC' }
const message = {
  ...target, operationId: randomBytes(16).toString('hex'), mode: 'steer',
  text: '  原文🌱\r\nhttps://example.com/?ref=one%26two\n尾行   ', attachments: [image],
}
const send = { op: 'send', ...message }
const sendRpc = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dsh_send', arguments: message } }
const stdin = value => Readable.from([Buffer.from(JSON.stringify(value))])

void test('CLI transmits the exact payload once with local attachments appended in order', async () => {
  const calls = []
  const path = fileURLToPath(import.meta.url)
  const result = await cli(stdin(send), ['--attach', path], async req => {
    calls.push(req)
    return { accepted: true }
  })
  assert.deepEqual(result, { accepted: true })
  assert.deepEqual(calls, [{ ...send, attachments: [image, {
    type: 'file', name: 'frontends.test.mjs', mimeType: 'application/octet-stream', data: await readFile(path, 'base64'),
  }] }])
})

void test('MCP accepts split UTF-8 frames, handles initialization, ignores notifications and preserves each message', async () => {
  const lines = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { ...sendRpc, id: undefined },
    sendRpc,
  ]
  const bytes = Buffer.from(lines.map(m => JSON.stringify(m)).join('\r\n') + '\n')
  const offset = bytes.indexOf('🌱') + 1
  const calls = []
  let text = ''
  await mcp(Readable.from([bytes.subarray(0, offset), bytes.subarray(offset)]),
    new Writable({ write(chunk, _, done) { text += chunk.toString(); done() } }),
    async req => { calls.push(req); return { status: 'accepted' } })
  const replies = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(item => item.id), [0, 1, 2])
  assert.equal(replies[0].result.protocolVersion, '2025-06-18')
  assert.deepEqual(replies[1].result.tools.map(t => t.name).sort(),
    ['bind', 'bindings', 'hosts', 'read', 'receipt', 'reply', 'search', 'send', 'sessions', 'status', 'unbind', 'wait', 'workspaces',
      'codexSearch', 'codexRead', 'codexQueue', 'codexSteer', ...Object.keys(controls)].sort().map(op => 'dsh_' + op))
  assert.deepEqual(JSON.parse(replies[2].result.content[0].text), { status: 'accepted' })
  assert.deepEqual(calls, [send])
})

void test('Codex CLI and MCP use only the local thread operations and preserve exact text', async () => {
  const calls = []
  const handler = async req => { calls.push(req); return { status: 'accepted' } }
  const call = (name, args) => rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'dsh_' + name, arguments: args } }, handler)
  const local = { hostId: 'local' }
  const thread = { ...local, threadId: 'thread' }
  const args = { ...thread, text: message.text, operationId: message.operationId }
  await cli(stdin({ op: 'codexSearch', ...local, query: 'AI' }), [], handler)
  await call('codexRead', { ...thread, cursor: '25:3' })
  await call('codexQueue', args)
  const steer = { ...args, expectedTurnId: 'active-turn', operationId: 'a'.repeat(32) }
  await call('codexSteer', steer)
  assert.equal((await call('codexSteer', args)).result.isError, true)
  assert.equal((await call('codexSteer', { ...steer, expectedTurnId: ' ' })).result.isError, true)
  assert.equal((await call('codexSteer', { ...steer, hostId: 'remote' })).result.isError, true)
  assert.equal((await call('codexQueue', { ...args, hostId: 'remote' })).result.isError, true)
  assert.equal((await call('codexQueue', { ...args, method: 'turn/start' })).result.isError, true)
  await assert.rejects(cli(stdin({ ...args, op: 'codexQueue' }), ['--attach', 'anything'], handler), /INVALID_REQUEST/)
  assert.deepEqual(calls, [
    { op: 'codexSearch', ...local, query: 'AI' },
    { op: 'codexRead', ...thread, cursor: '25:3' },
    { op: 'codexQueue', ...args },
    { op: 'codexSteer', ...steer },
  ])
})

void test('MCP validates native controls and carries exact IDs, nested answers and boolean false', async () => {
  const calls = []
  const call = (name, args) => rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'dsh_' + name, arguments: args } }, async req => { calls.push(req); return { status: 'accepted' } })
  const operationId = message.operationId
  const requests = [
    { op: 'stop', binding: 'A', operationId },
    { op: 'setTeam', ...target, enabled: false, operationId },
    { op: 'answerQuestion', ...target, eventId: 'ev', answers: [{ id: 'q', selected: ['选择一'] }], operationId },
    { op: 'updateGoal', ...target, goalId: 'goal', revision: 1, action: 'pause', operationId },
  ]
  await runScenarios(requests.map(({ op, ...args }) => ({
    name: op, run: async () => assert.equal((await call(op, args)).result.isError, undefined),
  })))
  assert.equal((await call('stop', { ...target, binding: 'A', operationId })).result.isError, true)
  assert.equal((await call('stop', { ...target })).result.isError, true)
  assert.equal((await call('updateQueue', { ...target, operationId, action: 'cancel' })).result.isError, true)
  assert.deepEqual(calls, requests)
})

void test('MCP admits a steer during an outstanding wait and returns both replies by id', async () => {
  const wait = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsh_wait', arguments: target } }
  const input = Readable.from([Buffer.from([wait, sendRpc].map(r => JSON.stringify(r)).join('\n') + '\n')])
  let release
  const finish = new Promise(resolve => { release = resolve })
  const replies = []
  const output = new Writable({ write(chunk, _, done) { replies.push(JSON.parse(chunk)); done() } })
  const order = []
  const done = mcp(input, output, async req => {
    order.push(req.op)
    if (req.op === 'wait') { await finish; return { status: 'idle' } }
    return { status: 'accepted' }
  })
  await new Promise(resolve => setImmediate(resolve))
  release()
  await done
  assert.deepEqual(order, ['wait', 'send'])
  assert.deepEqual(replies.map(r => r.id), [2, 1])
})

void test('MCP rejects operation substitution and local paths, and never retries an unknown send', async () => {
  let count = 0
  const fail = async () => { count++; throw Error('payload-would-be-sensitive') }
  const bad = await rpc({ ...sendRpc, params: { name: 'dsh_hosts', arguments: send } }, fail)
  assert.equal(bad.error.code, -32602)
  const paths = { ...message, attachments: [{ type: 'file', path: 'local' }] }
  const invalid = await rpc({ ...sendRpc, params: { name: 'dsh_send', arguments: paths } }, fail)
  assert.equal(invalid.result.isError, true)
  assert.equal(count, 0)
  const failed = await rpc(sendRpc, fail)
  assert.equal(count, 1)
  assert.equal(failed.result.content[0].text, 'BRIDGE_ERROR')
})

void test('HTTP requires loopback Host and bearer without browser Origin before dispatch', async t => {
  const token = randomBytes(32).toString('base64url')
  const calls = []
  await assert.rejects(listenHttp(0, '', () => {}), /INVALID_HTTP_TOKEN/)
  const server = await listenHttp(0, token, async req => { calls.push(req); return { accepted: true } })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { address, port } = server.address()
  assert.equal(address, '127.0.0.1')
  const post = (extra, body = send) => new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...extra }
    const req = request({ host: address, port, method: 'POST', path: '/ds-harness-remote/ai', headers }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  assert.equal(await post({ authorization: 'Bearer wrong' }), 401)
  assert.equal(await post({ host: 'example.org' }), 403)
  assert.equal(await post({ origin: 'null' }), 403)
  assert.equal(await post({}, { ...send, localPath: 'file' }), 400)
  assert.equal(await post({}), 200)
  assert.deepEqual(calls, [send])
})
