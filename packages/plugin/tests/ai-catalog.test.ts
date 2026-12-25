import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AiBridge } from '../src/ai-bridge.js'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'

const target = { hostId: 'local', workspaceId: 'work' }
const operationId = '0123456789abcdef0123456789abcdef'

function fixture(value: unknown = {}) {
  const calls: unknown[] = []
  const workspace = { ...target, title: 'Work', path: '/project', sessionIds: ['old', 'main', 'child'] }
  const state = { items: [workspace], archivedSessionIds: ['old', 'other'], pinnedSessionIds: ['other', 'main'] }
  const gateway: RemoteTypertGatewayTarget = {
    async open(endpoint) {
      if (endpoint !== 'workspace/follow') throw new Error('unexpected stream')
      return (async function* () { yield { type: 'baseline', value: state } })()
    },
    async invoke({ namespace, method }) {
      if (namespace !== 'session') throw new Error('unexpected namespace')
      const ids = ['main', 'other', 'old', 'child']
      if (method === 'search') return { items: ids.map(sessionId => ({ sessionId, snippet: sessionId })), hasMore: true }
      if (method !== 'list') throw new Error('unexpected read')
      return { items: ids.map(sessionId => ({
        sessionId, updatedAt: 10, running: false, blank: false, projections: { values: { title: 'Name ' + sessionId } },
        ...(sessionId === 'child' ? { parentSessionId: 'main', origin: 'subagent' } : {}),
      })) }
    },
    async dispatch(endpoint, payload) {
      calls.push({ endpoint, payload })
      return { ok: true, value }
    },
  }
  const bridge = new AiBridge({
    hosts: async () => [],
    withGateway: async (_hostId, signal, callback) => callback(gateway, signal),
  })
  return { calls, call: (input: unknown) => bridge.call(input, new AbortController().signal) }
}

describe('DSH conversation catalog operations', () => {
  it('projects only ordinary members in manual order and filters cross-workspace archive, pin and search records', async () => {
    const { call, calls } = fixture()
    const all = await call({ ...target, op: 'catalog' })
    expect(all).toMatchObject({ sessions: [
      { sessionId: 'old', archived: true, pinned: false, title: 'Name old' },
      { sessionId: 'main', archived: false, pinned: true },
    ], nextCursor: null })
    expect(await call({ ...target, op: 'catalog', view: 'pinned' })).toMatchObject({ sessions: [{ sessionId: 'main' }] })
    expect(await call({ ...target, op: 'catalog', view: 'archived' })).toMatchObject({ sessions: [{ sessionId: 'old' }] })
    expect(await call({ ...target, op: 'searchMessages', query: 'message' })).toEqual({
      items: [{ sessionId: 'main', snippet: 'main' }, { sessionId: 'old', snippet: 'old' }], hasMore: true,
    })
    expect(calls).toHaveLength(0)
  })

  it('rejects archive identifiers from another workspace before attempting any mutation', async () => {
    const { call, calls } = fixture()
    const result = await call({ ...target, op: 'unarchive', operationId, archivedSessionId: 'other' })
    expect(result).toMatchObject({ status: 'rejected' })
    expect(calls).toHaveLength(0)
  })

  it('dispatches one native command, preserving exact fork boundaries, archive options and the target workspace', async () => {
    const sessionId = 'main'
    const cases = [
      { op: 'create', fields: { agentPreset: 'standard' }, endpoint: 'session/create',
        request: { workspaceId: 'work', agentPreset: 'standard' }, value: { sessionId: 'new', agentPreset: 'standard' } },
      { op: 'fork', fields: { sessionId, atSeq: 0 }, endpoint: 'session/fork',
        request: { sessionId, atSeq: 0 }, value: { sessionId: 'new' } },
      { op: 'archive', fields: { sessionId, stopActivity: true }, endpoint: 'workspace/archiveSession',
        request: { sessionId, stopActivity: true }, value: { archivedSessionIds: ['main', 'other'] } },
      { op: 'unarchive', fields: { archivedSessionId: 'old' }, endpoint: 'workspace/unarchiveSession',
        request: { sessionId: 'old' }, value: { archivedSessionIds: ['other'] } },
      { op: 'moveSession', fields: { sessionId }, endpoint: 'workspace/insertSessionBefore',
        request: { sessionId, workspaceId: 'work' }, value: { workspace: { workspaceId: 'work', sessionIds: ['old', 'main'] } } },
    ]
    await runScenarios(cases.map(({ op, fields, endpoint, request, value }) => ({ name: op, run: async () => {
      const { call, calls } = fixture(value)
      const input = { ...target, op, operationId, ...fields }
      const output = await call(input)
      expect(output).toMatchObject({ status: 'accepted' })
      expect(JSON.stringify(output)).not.toContain('other')
      expect(await call(input)).toMatchObject({ status: 'accepted', operationId })
      expect(calls).toEqual([{ endpoint, payload: { args: { request } } }])
    } })))
  })
})
