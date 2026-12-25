import { describe, expect, it } from 'vitest'
import { AiBridge } from '../src/ai-bridge.js'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'

const target = { hostId: 'local', workspaceId: 'workspace', sessionId: 'root' }
const operationId = '1234567890abcdef1234567890abcdef'
const question = { id: 'q', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }
const answers = [{ id: 'q', selected: ['A'] }]
const approval = { event: 'approval/request', request: { toolName: 'tool', reason: 'confirm' } }
const live = (eventId: string, frame: object) => ({ type: 'waterfall', eventId, agentId: 'root', ...frame })
const frames = [
  live('wrong', { ...approval, agentId: 'unrelated' }),
  live('expired', approval),
  { type: 'cancel', eventId: 'expired' },
  live('permit', approval),
  live('pick', { event: 'user-questions/request', request: { questions: [question], wait: { timed: true, callId: 'timed' } } }),
  live('dialog', { event: 'user-questions/request', request: { questions: [
    { ...question, intent: { kind: 'approval', approve: 'A', reject: 'B', remember: { approve: 'Always' } } },
  ] } }),
]

function fixture() {
  const calls: Array<{ endpoint: string; payload: unknown }> = []
  let connected = false
  let claimed = false
  const gateway: RemoteTypertGatewayTarget = {
    async invoke(request) {
      if (request.method === 'page') {
        expect(request.args).toMatchObject({ request: { address: {
          kind: 'subagent', parentSessionId: 'root', childSessionId: 'child', mode: 'continuable',
        }, beforeSeq: 4, throughSeq: 8 } })
        return { records: [], hasMore: false }
      }
      if (request.method !== 'list') throw new Error('Unexpected read')
      return { items: [{ sessionId: 'root', running: true, blank: false, updatedAt: 1 }] }
    },
    async open(endpoint, payload) {
      return (async function* () {
        if (endpoint === 'workspace/follow') {
          yield { type: 'baseline', value: { items: [
            { workspaceId: 'workspace', title: 'Work', path: '/project', sessionIds: ['root'] },
          ] } }
        } else if (endpoint === 'session/follow') {
          const { address } = (payload as { args: { request: { address: { childSessionId?: string } } } }).args.request
          const id = address.childSessionId ? 'grandchild' : 'child'
          const records = address.childSessionId ? [
            { type: 'event', event: { seq: 4, type: 'user/message', data: {
              source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'handoff' }],
            } } },
            { type: 'event', event: { seq: 5, type: 'assistant/message', data: {
              message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'ok' }] },
            } } },
          ] : []
          yield { type: 'snapshot', records, cursor: 8, hasMore: !!address.childSessionId, projections: { values: {
            subagentCatalog: [{ id, mode: 'continuable' }],
            userQuestions: { active: [{ state: 'continued', callId: 'old', questions: [question] }] },
          } } }
        } else if (endpoint === '$events') {
          connected = true
          try {
            yield { type: 'ready', clientId: 'client' }
            yield* frames
          } finally { connected = false }
        } else if (endpoint === 'userQuestions/attachWait') {
          claimed = true
          try { yield { remainingMs: 1000 } } finally { claimed = false }
        } else throw new Error('Unexpected stream')
      })()
    },
    async dispatch(endpoint, payload) {
      if (endpoint === '$events/result') {
        expect(connected).toBe(true)
        if ((payload as { args: { eventId: string } }).args.eventId === 'pick') expect(claimed).toBe(true)
      }
      calls.push({ endpoint, payload })
      if (endpoint === 'userQuestions/answer') return { ok: true, value: true }
      return { ok: true, value: { accepted: true, messageId: 'm' } }
    },
  }
  const bridge = new AiBridge({
    hosts: async () => [],
    withGateway: async (_host, signal, run, interactions) => {
      const peer = { ...gateway, open: (endpoint: string, payload: unknown, active: AbortSignal) => {
        if (endpoint === '$events') expect(interactions).toBe('answer')
        return gateway.open(endpoint, payload, active)
      } }
      return run(peer, signal)
    },
  })
  const call = (request: object) => bridge.call({ ...target, ...request }, new AbortController().signal)
  return { call, calls, active: () => connected || claimed }
}

describe('native child controls and interaction ownership', () => {
  it('pages with the catalog address and exposes visible relay and assistant messages', async () => {
    const { call, calls } = fixture()
    const request = { op: 'readSubagent', childSessionId: 'child' }
    expect(await call(request)).toMatchObject({
      messages: [{ text: 'handoff' }, { text: 'ok' }], nextCursor: '8:4',
    })
    expect(await call({ ...request, cursor: '8:4' })).toMatchObject({ messages: [], nextCursor: null })
    expect(calls).toHaveLength(0)
  })
  it('verifies each parent before issuing the native interrupt, and never replays it', async () => {
    const { call, calls } = fixture()
    const request = { op: 'interruptSubagent', childSessionId: 'grandchild', operationId }
    expect(await call(request)).toMatchObject({ status: 'rejected', reason: 'SUBAGENT_NOT_IN_SESSION' })
    const child = { ...request, ancestors: ['child'], operationId: 'a'.repeat(32) }
    const [one, two] = await Promise.all([call(child), call(child)])
    expect(one).toMatchObject({ status: 'accepted' })
    expect(two).toEqual(one)
    expect(calls).toEqual([{ endpoint: 'subagents/interruptByUser', payload: { args: { childSessionId: 'grandchild' } } }])
  })

  it('sends original text and image to a verified child rather than the parent', async () => {
    const { call, calls } = fixture()
    const text = '  原文\r\n'
    await call({ op: 'sendSubagent', operationId, childSessionId: 'child', mode: 'steer', text,
      attachments: [{ type: 'image', name: 'i.png', mimeType: 'image/png', data: 'aGk=' }] })
    expect(calls).toMatchObject([{ endpoint: 'subagents/prompt', payload: { args: { request: {
      childSessionId: 'child', delivery: 'steer', content: [
        { type: 'text', text }, { type: 'image', name: 'i.png', mediaType: 'image/png', data: 'aGk=' },
      ],
    } } } }])
  })

  it('separates open and continued questions, removes cancelled cards, and never exposes another session', async () => {
    const { call, calls, active } = fixture()
    expect(await call({ op: 'interactions' })).toMatchObject({
      events: [{ eventId: 'permit' }, { eventId: 'pick' }, { eventId: 'dialog', kind: 'approval' }],
      continued: [{ callId: 'old' }],
    })
    expect(active()).toBe(false)
    expect(await call({ op: 'decideApproval', eventId: 'wrong', operationId, outcome: 'rejected' }))
      .toMatchObject({ status: 'rejected', reason: 'INTERACTION_NOT_PENDING' })
    expect(calls).toHaveLength(0)
  })

  it('uses only an individual decision on the stream that delivered it, including approval-shaped questions', async () => {
    const { call, calls, active } = fixture()
    const request = { op: 'decideApproval', eventId: 'permit', operationId }
    await expect(call({ ...request, outcome: 'allow-always' })).rejects.toThrow('INVALID_REQUEST')
    expect(await call({ ...request, outcome: 'allowed-once' })).toMatchObject({ status: 'accepted' })
    expect(await call({ op: 'answerQuestion', eventId: 'dialog', operationId: 'b'.repeat(32),
      answers: [{ id: 'q', selected: ['Always'] }] })).toMatchObject({ status: 'rejected' })
    await call({ ...request, eventId: 'dialog', operationId: 'c'.repeat(32), outcome: 'rejected' })
    expect(calls).toEqual([
      { endpoint: '$events/result', payload: { args: { clientId: 'client', eventId: 'permit',
        outcome: { kind: 'result', value: 'allowed-once' } } } },
      { endpoint: '$events/result', payload: { args: { clientId: 'client', eventId: 'dialog',
        outcome: { kind: 'result', value: { answers: [{ id: 'q', selected: ['B'] }] } } } } },
    ])
    expect(active()).toBe(false)
  })

  it('holds foreground timed waits for delivery and sends late answers through the durable API', async () => {
    const { call, calls, active } = fixture()
    expect(await call({ op: 'answerQuestion', eventId: 'pick', operationId, answers })).toMatchObject({ status: 'accepted' })
    expect(active()).toBe(false)
    await call({ op: 'answerQuestion', callId: 'old', operationId: 'e'.repeat(32), answers })
    expect(calls).toEqual([
      { endpoint: '$events/result', payload: { args: { clientId: 'client', eventId: 'pick',
        outcome: { kind: 'result', value: { answers } } } } },
      { endpoint: 'userQuestions/answer', payload: { args: { agentId: 'root', callId: 'old', answer: { answers } } } },
    ])
  })
})
