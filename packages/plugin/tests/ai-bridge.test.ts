import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AiBridge } from '../src/ai-bridge.js'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'

const target = { hostId: 'host', workspaceId: 'work', sessionId: 'session' }
const operationId = '0123456789abcdef0123456789abcdef'
const text = '  中文原文\r\n\nhttps://example.org/?a=b&aff=1\n@/not-a-file  '
const send = { op: 'send', ...target, operationId, text }
const event = (seq: number, type: string, data: unknown = {}) => ({ type: 'event', event: { seq, type, time: seq, data } })

function fixture({ running = false, lostAck = false, member = true } = {}) {
  const calls: Array<{ endpoint: string; payload: unknown }> = []
  const row = { sessionId: target.sessionId, title: 'AI', running, blank: false, updatedAt: 1 }
  const records = [
    event(0, 'user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'fixture context' }] }),
    event(1, 'turn/start'),
    event(2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] }),
    event(3, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'reply' }] } }),
  ]
  if (!running) records.push(event(4, 'turn/end', { reason: { kind: 'completed' } }))
  const gateway: RemoteTypertGatewayTarget = {
    async invoke(request) {
      if (request.namespace === 'session' && request.method === 'list') return { items: [row] }
      throw new Error('Unexpected gateway query')
    },
    async open(endpoint) {
      return (async function* () {
        if (endpoint === 'workspace/follow') {
          const workspace = { workspaceId: 'work', title: 'Work', path: '/project', sessionIds: member ? ['session'] : [] }
          yield { type: 'baseline', value: { items: [workspace] } }
        } else if (endpoint === 'session/follow') {
          yield { type: 'snapshot', cursor: records.length, records, hasMore: false, projections: { values: {} } }
        } else throw new Error('Unexpected gateway stream')
      })()
    },
    async dispatch(endpoint, payload) {
      calls.push({ endpoint, payload })
      if (endpoint === 'fileUploads/upload') return { ok: true, value: { receiptId: 'receipt' } }
      if (endpoint !== 'session/prompt') throw new Error('Unexpected mutation')
      if (lostAck) throw new Error('Lost connection after dispatch')
      return { ok: true, value: { accepted: true } }
    },
  }
  const bridge = new AiBridge({
    hosts: async () => [{ hostId: 'host', name: 'test', platform: 'win32' }],
    withGateway: async (_hostId, signal, callback) => callback(gateway, signal),
  })
  return { calls, call: (input: unknown) => bridge.call(input, new AbortController().signal) }
}

describe('DSH AI bridge', () => {
  it('discovers targets without selecting a window, and reports idle without sending', async () => {
    const { call, calls } = fixture()
    expect(await call({ op: 'hosts' })).toMatchObject({ hosts: [{ hostId: 'local' }, { hostId: target.hostId }] })
    expect(await call({ op: 'workspaces', hostId: 'local' })).toMatchObject({ workspaces: [{ workspaceId: 'work' }] })
    expect(await call({ op: 'sessions', hostId: 'local', workspaceId: 'work' })).toMatchObject({ sessions: [{ sessionId: 'session' }] })
    expect(await call({ op: 'status', ...target })).toMatchObject({ status: 'idle' })
    expect(await call({ op: 'wait', ...target, timeoutMs: 1000 })).toMatchObject({ status: 'idle', timedOut: false })
    expect(calls).toHaveLength(0)
  })

  it('does not upload files or enqueue messages when a normal send encounters a busy target', async () => {
    const { call, calls } = fixture({ running: true })
    const file = { type: 'file', name: 'a.txt', mimeType: 'text/plain', data: 'YQ==' }
    expect(await call({ ...send, attachments: [file] })).toMatchObject({ status: 'busy' })
    expect(calls).toHaveLength(0)
  })

  it('preserves the exact text, image bytes and file order in one prompt even with concurrent duplicates', async () => {
    const { calls, call } = fixture()
    const image = { type: 'image', name: '图.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    const file = { type: 'file', name: 'notes.txt', mimeType: 'text/plain', data: 'aGk=' }
    const input = { ...send, attachments: [image, file] }
    const [first, second] = await Promise.all([call(input), call(input)])
    expect(first).toMatchObject({ status: 'accepted', operationId })
    expect(second).toMatchObject({ operationId })
    expect(calls.map(c => c.endpoint)).toEqual(['fileUploads/upload', 'session/prompt'])
    expect(calls[0]?.payload).toMatchObject({ args: { agentId: 'session', request: { name: file.name, data: file.data } } })
    const { args: { request } } = calls[1]!.payload as { args: { request: { content: unknown[] } } }
    expect(request).toMatchObject({ sessionId: 'session', mode: 'queue' })
    expect(request.content).toEqual([
      { type: 'text', text },
      { type: 'image', name: image.name, mediaType: image.mimeType, data: image.data },
      { type: 'file', receiptId: 'receipt' },
    ])
  })

  it('only submits to a busy session in the explicitly selected mode', async () => {
    await runScenarios(['normal', 'queue', 'steer'].map(mode => ({ name: mode, run: async () => {
      const { calls, call } = fixture({ running: true })
      expect(await call({ ...send, mode })).toMatchObject({ status: mode === 'normal' ? 'busy' : 'accepted' })
      if (mode === 'normal') expect(calls).toHaveLength(0)
      else expect(calls).toMatchObject([{ endpoint: 'session/prompt', payload: { args: { request: { mode } } } }])
    } })))
  })

  it('checks workspace membership before uploading or sending', async () => {
    const { calls, call } = fixture({ member: false })
    const file = { type: 'file', name: 'a.txt', mimeType: 'text/plain', data: 'YQ==' }
    expect(await call({ ...send, attachments: [file] }).catch(() => ({ status: 'rejected' }))).toMatchObject({ status: 'rejected' })
    expect(calls).toHaveLength(0)
  })

  it('keeps uncertain delivery queryable and never replays or reuses a conflicting operation', async () => {
    const { calls, call } = fixture({ lostAck: true })
    expect(await call(send)).toMatchObject({ status: 'unknown' })
    expect(await call(send)).toMatchObject({ status: 'unknown' })
    expect(await call({ ...send, text: 'changed' }).catch(() => ({ status: 'rejected' }))).toMatchObject({ status: 'rejected' })
    expect(await call({ op: 'receipt', hostId: target.hostId, operationId })).toMatchObject({ status: 'unknown', operationId })
    expect(calls).toHaveLength(1)
  })

  it('reads visible messages without exposing reasoning', async () => {
    const { call } = fixture()
    const result = await call({ op: 'read', ...target })
    expect(result).toMatchObject({ messages: [{ seq: 2, role: 'user', text }, { seq: 3, role: 'assistant', text: 'reply' }] })
    expect(JSON.stringify(result)).not.toContain('hidden')
    expect(JSON.stringify(result)).not.toContain('fixture context')
  })
})
