import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AiBridge } from '../src/ai-bridge.js'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'

const target = { hostId: 'local', workspaceId: 'space', sessionId: 'parent' }
const operationId = 'fedcba9876543210fedcba9876543210'
const source = { kind: 'user', rpcId: 'item-rpc' }
const message = { id: 'queued', source, content: [{ type: 'text', text: 'test' }] }

function fixture(outcome = 'ok') {
  const calls: { endpoint: string; payload: unknown }[] = []
  const gateway: RemoteTypertGatewayTarget = {
    async open(endpoint) {
      return (async function* () {
        if (endpoint === 'workspace/follow') yield { type: 'baseline', value: { items: [
          { workspaceId: 'space', path: '/test', title: 'x', sessionIds: ['parent'] },
        ] } }
        else if (endpoint === 'job/follow') {
          yield { type: 'opened', from: 1, job: { id: 'job', status: 'running', output: { total: 7 } } }
          yield { type: 'output', chunks: [{ text: 'abc', at: 1 }], next: 4 }
          throw new Error('must not wait for further output')
        } else if (endpoint === 'session/follow') yield {
          type: 'snapshot', cursor: 8, hasMore: false, records: [
            { type: 'event', event: { type: 'user/message', seq: 8, data: { source: { kind: 'retry', rpcId: 'retry-id' }, content: [] } } },
          ],
        }
        else throw new Error('unexpected stream')
      })()
    },
    async invoke({ method }) {
      if (method === 'list') return { items: [{ sessionId: 'parent', running: true, blank: false, updatedAt: 1 }] }
      if (method === 'projections') return { kind: 'sequenced', values: { inbox: {
        'next-turn': [message], 'next-step': [{ ...message, source: { kind: 'runtime-context' } }],
      } } }
      throw new Error('unexpected read')
    },
    async dispatch(endpoint, payload) {
      calls.push({ endpoint, payload })
      if (outcome === 'lost') throw new Error('lost after dispatch')
      if (outcome === 'unattached') return { ok: false, error: { code: 'session/workspace-attach-failed',
        message: 'private', details: { sessionId: 'forked', workspaceId: 'space' } } }
      if (outcome === 'refused') return { ok: false, error: { code: 'session/agent-busy', message: 'test', details: {} } }
      return { ok: true, value: { accepted: true, id: 'goal', revision: 2, phase: 'paused' } }
    },
  }
  const bridge = new AiBridge({ hosts: async () => [], withGateway: (_host, s, fn) => fn(gateway, s) })
  return { calls, call: (input: object) => bridge.call(input, new AbortController().signal) }
}

it('stops only the selected turn once, even on concurrent duplicate calls or lost acknowledgements', async () => {
  await runScenarios([['ok', 'accepted'], ['lost', 'unknown'], ['refused', 'rejected']].map(([outcome, status]) => ({
    name: outcome, run: async () => {
      const { calls, call } = fixture(outcome)
      const msg = { ...target, op: 'stop', operationId }
      const results = await Promise.all([call(msg), call(msg)])
      for (const result of results) expect(result).toMatchObject({ status })
      expect(await call({ op: 'receipt', hostId: target.hostId, operationId })).toMatchObject({ status })
      await expect(call({ ...msg, op: 'send', text: 'other' })).rejects.toThrow('OPERATION_CONFLICT')
      expect(calls).toEqual([{ endpoint: 'session/cancel', payload: { args: { request: { sessionId: 'parent' } } } }])
    },
  })))
})

it('keeps a created-but-unattached fork ID separately from its parent without replaying it', async () => {
  const { calls, call } = fixture('unattached')
  const msg = { ...target, op: 'fork', operationId }
  const expected = { status: 'unknown', sessionId: 'parent', createdSessionId: 'forked', reason: 'SESSION_WORKSPACE_ATTACH_FAILED' }
  expect(await call(msg)).toMatchObject(expected)
  expect(await call({ op: 'receipt', operationId, hostId: target.hostId })).toMatchObject(expected)
  expect(await call(msg)).toMatchObject(expected)
  expect(calls).toHaveLength(1)
})

it('rejects wrong session and empty edits, keeps native queue item IDs and exact text', async () => {
  const { calls, call } = fixture()
  const msg = { ...target, op: 'updateQueue', itemId: 'queued', action: 'edit' }
  expect(await call({ ...target, op: 'queue' })).toEqual({
    executing: true, items: [{ itemId: 'queued', requestId: 'item-rpc', lane: 'next-turn', kind: 'user', text: 'test', attachments: [] }],
  })
  expect(await call({ ...target, op: 'stop', operationId, sessionId: 'other' })).toMatchObject({ status: 'rejected' })
  expect(await call({ ...msg, operationId: 'a'.repeat(32), text: '  ' })).toMatchObject({ status: 'rejected' })
  const text = '  保留空白\r\n'
  await runScenarios(['edit', 'steer', 'remove'].map((action, index) => ({
    name: action, run: async () => {
      expect(await call({ ...msg, action, operationId: String(index).repeat(32), ...(action === 'edit' && { text }) }))
        .toMatchObject({ status: 'accepted' })
    },
  })))
  expect(calls).toEqual([{ kind: 'edit', content: [{ type: 'text', text }] }, { kind: 'steer' }, { kind: 'remove' }]
    .map(action => ({ endpoint: 'session/updateQueue', payload: { args: { request: { sessionId: 'parent', itemId: 'queued', action } } } })))
})

it('uses the native empty retry request and records a distinct reply boundary', async () => {
  const { calls, call } = fixture()
  const reply = await call({ ...target, op: 'retry', operationId }) as { requestId: string }
  expect(reply.requestId).toBeTruthy()
  expect(calls[0]).toEqual({ endpoint: 'session/prompt', payload: { args: { request: {
    mode: 'queue', sessionId: 'parent', requestId: reply.requestId, content: [],
  } } } })
  expect(await call({ ...target, op: 'read' })).toMatchObject({ messages: [{ requestId: 'retry-id', kind: 'retry' }] })
})

it('addresses only the requested goal revision and reads a bounded background output page', async () => {
  const { calls, call } = fixture()
  expect(await call({ ...target, op: 'updateGoal', action: 'pause', goalId: 'goal', revision: 1, operationId }))
    .toMatchObject({ status: 'accepted', result: { phase: 'paused' } })
  expect(calls).toEqual([{ endpoint: 'goals/pause', payload: { args: { agentId: 'parent', ref: { id: 'goal', revision: 1 } } } }])
  expect(await call({ ...target, op: 'jobOutput', jobId: 'job' })).toMatchObject({ next: 4, hasMore: true })
})
