import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AiBridge } from '../src/ai-bridge.js'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'

const hostId = 'local'
const sessionId = 'session'
const target = { hostId, workspaceId: 'work', sessionId }
const operationId = '0123456789abcdef0123456789abcdef'
const route = { provider: 'p', model: 'flash', reasoningEffort: 'medium' }

function fixture(value?: unknown, currentValue = 'read-only') {
  const writes: unknown[] = []
  const gateway: RemoteTypertGatewayTarget = {
    async open(endpoint) {
      if (endpoint !== 'workspace/follow') throw new Error('unexpected stream')
      return (async function* () {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'work', path: '/p', title: 'Work', sessionIds: [sessionId] }] } }
      })()
    },
    async invoke({ namespace, method, args }) {
      switch (namespace + '/' + method) {
        case 'session/list': return { items: [{ sessionId, running: false, blank: true, updatedAt: 1 }] }
        case 'session/projections':
          expect(args).toEqual({ request: { sessionId } })
          return { kind: 'sequenced', asOfSeq: 16, values: {
            modelSelection: { next: route, lastUsed: null }, permissions: { currentValue }, agentPreset: 'standard',
            agentPresetSelectable: true, agentTeam: { enabled: false, tasks: ['unrelated task'] }, inbox: { messages: [] },
          } }
        case 'permissionPresets/catalog': return { options: [{ value: 'read-only', name: 'Read only' }] }
        case 'agentPresets/list': return { presets: [{ id: 'standard', isDefault: true, broken: 'internal error' }] }
        case 'models/catalog': return { default: route, groups: [{ id: 'p', name: 'Provider', models: [
          { id: 'other', name: 'Other' },
          { id: 'flash', name: 'Flash', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } },
        ] }], failures: [{ id: 'failed', name: 'Failed', message: 'private diagnostics' }] }
        default: throw new Error('unexpected read')
      }
    },
    async dispatch(endpoint, payload) { writes.push({ endpoint, payload }); return { ok: true, value } },
  }
  const bridge = new AiBridge({ hosts: async () => [], withGateway: (_host, signal, fn) => fn(gateway, signal) })
  return { writes, call: (request: unknown) => bridge.call(request, new AbortController().signal) }
}

describe('DSH native session settings', () => {
  it('projects picker metadata without prompt content, team tasks or raw provider diagnostics', async () => {
    const { call, writes } = fixture()
    expect(await call({ op: 'sessionSettings', ...target })).toEqual({
      kind: 'sequenced', asOfSeq: 16, modelSelection: { next: route, lastUsed: null }, permissions: { currentValue: 'read-only' },
      agentPreset: 'standard', agentPresetSelectable: true, agentTeam: { enabled: false },
    })
    expect(await call({ op: 'models', hostId, query: 'FLASH' })).toEqual({
      default: route, total: 1, nextCursor: null, failures: [{ id: 'failed', name: 'Failed' }],
      models: [{ provider: 'p', providerName: 'Provider', model: 'flash', name: 'Flash',
        reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } }],
    })
    expect(await call({ op: 'presets', hostId })).toEqual({ presets: [{ id: 'standard', isDefault: true, broken: true }] })
    expect(await call({ op: 'permissions', hostId })).toEqual({ options: [{ value: 'read-only', name: 'Read only' }] })
    expect(writes).toHaveLength(0)
  })

  it('dispatches only the designated native picker operation with the selected session identity', async () => {
    const cases = [
      { op: 'selectModel', fields: route, endpoint: 'session/selectModel', args: { request: { sessionId, ...route } },
        value: { selected: route }, result: { selected: route } },
      { op: 'selectPreset', fields: { agentPreset: 'standard' }, endpoint: 'agentPresets/select',
        args: { agentId: sessionId, agentPreset: 'standard' }, value: 'standard', result: { agentPreset: 'standard' } },
      { op: 'setTeam', fields: { enabled: false }, endpoint: 'agentTeams/setEnabled',
        args: { agentId: sessionId, enabled: false }, value: undefined, result: { enabled: false } },
      { op: 'selectPermission', fields: { preset: 'read-only' }, endpoint: 'commands/execute',
        args: { agentId: sessionId, line: '/permission read-only', submittedAttachments: [] },
        value: { result: { kind: 'success' } }, result: { preset: 'read-only' } },
    ]
    await runScenarios(cases.map(({ op, fields, endpoint, args, value, result }) => ({
      name: op,
      async run() {
        const { call, writes } = fixture(value)
        expect(await call({ ...target, op, operationId, ...fields })).toMatchObject({ status: 'accepted', result })
        expect(writes).toEqual([{ endpoint, payload: { args } }])
      },
    })))
  })

  it('does not infer a permission change from a command acknowledgement or retry an unconfirmed switch', async () => {
    const { call, writes } = fixture({ result: { kind: 'success' } }, 'custom')
    const request = { ...target, operationId, op: 'selectPermission', preset: 'read-only' }
    expect(await call({ ...request, operationId: 'a'.repeat(32), preset: 'unlisted' })).toMatchObject({ status: 'rejected' })
    expect(writes).toHaveLength(0)
    expect(await call(request)).toMatchObject({ status: 'unknown' })
    expect(await call(request)).toMatchObject({ status: 'unknown' })
    expect(writes).toHaveLength(1)
  })
})
