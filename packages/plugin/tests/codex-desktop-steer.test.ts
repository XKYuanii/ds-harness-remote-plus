import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { ActiveTurnOwner } from '../src/codex/approval-turn-coordinator.js'
import { steerLoadedTurn } from '../src/codex/desktop-steer.js'
import type { CodexRpcContext } from '../src/codex/rpc-handlers.js'
import { RpcError } from '../src/safe-error.js'

const threadId = 'thread'
const expectedTurnId = 'active'
const text = { type: 'text', text: '  继续上一步\n' }
const input = [text, { type: 'image', mediaType: 'image/png', data: 'YQ==' }]
const loaded = { data: [threadId], nextCursor: null }
const current = { data: [{ id: expectedTurnId, status: 'inProgress' }] }
const accepted = { turnId: expectedTurnId }
const other = { peerDeviceId: 'other', connectionId: 'other', turnId: expectedTurnId }

function setup() {
  const callUpstream = vi.fn<CodexRpcContext['callUpstream']>()
  const getTurnOwner = vi.fn<() => ActiveTurnOwner | undefined>()
  const assertCurrent = vi.fn()
  const ctx = {
    callUpstream, getPeerDeviceId: () => 'phone',
    approvalsAndTurns: { getTurnOwner },
  } as unknown as CodexRpcContext
  const send = () => steerLoadedTurn(ctx, 'current', {
    threadId, expectedTurnId, input, model: 'ignored', permissionPreset: 'ignored',
  }, assertCurrent)
  return { send, callUpstream, getTurnOwner, assertCurrent }
}

describe('live steering on the original Codex server', () => {
  it('pages through loaded threads and sends the exact input without resuming or claiming the turn', async () => {
    const { send, callUpstream, getTurnOwner } = setup()
    getTurnOwner.mockReturnValue({ peerDeviceId: 'phone', connectionId: 'previous', turnId: expectedTurnId })
    callUpstream.mockResolvedValueOnce({ data: ['different'], nextCursor: 'next' })
      .mockResolvedValueOnce(loaded).mockResolvedValueOnce(current).mockResolvedValueOnce({ ...accepted, extra: 'private' })
    await expect(send()).resolves.toEqual(accepted)
    expect(callUpstream.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ['thread/loaded/list', { limit: 100 }],
      ['thread/loaded/list', { limit: 100, cursor: 'next' }],
      ['thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' }],
      ['turn/steer', { threadId, expectedTurnId, input: [text, { type: 'image', url: 'data:image/png;base64,YQ==' }] }],
    ])
  })

  it('rejects inaccessible, stale, ambiguous or ended turns before any write', async () => {
    const repeated = { data: [], nextCursor: 'again' }
    await runScenarios([
      { name: 'not loaded', reads: [{ data: ['other'] }], code: 'CODEX_STEER_UNAVAILABLE' },
      { name: 'cycle', reads: [repeated, repeated], code: 'CODEX_STEER_UNAVAILABLE' },
      { name: 'ambiguous', reads: [loaded, { data: [...current.data, ...current.data] }], code: 'CODEX_STEER_UNAVAILABLE' },
      { name: 'finished', reads: [loaded, { data: [{ id: expectedTurnId, status: 'completed' }] }], code: 'CODEX_TURN_CHANGED' },
      { name: 'different', reads: [loaded, { data: [{ id: 'new', status: 'inProgress' }] }], code: 'CODEX_TURN_CHANGED' },
    ].map(({ name, reads, code }) => ({
      name,
      async run() {
        const { send, callUpstream } = setup()
        for (const result of reads) callUpstream.mockResolvedValueOnce(result)
        await expect(send()).rejects.toMatchObject({ code, retryable: false })
        expect(callUpstream).toHaveBeenCalledTimes(reads.length)
        expect(callUpstream.mock.calls.some(([method]) => method === 'turn/steer')).toBe(false)
      },
    })))
  })

  it('rechecks device ownership after the last read', async () => {
    const h = setup()
    h.getTurnOwner.mockReturnValue(other)
    await expect(h.send()).rejects.toMatchObject({ code: 'CODEX_TURN_OWNED' })
    expect(h.callUpstream).not.toHaveBeenCalled()
    h.getTurnOwner.mockReturnValue(undefined)
    h.callUpstream.mockResolvedValueOnce(loaded).mockImplementationOnce(async () => {
      h.getTurnOwner.mockReturnValue(other)
      return current
    })
    await expect(h.send()).rejects.toMatchObject({ code: 'CODEX_TURN_OWNED' })
    expect(h.callUpstream).toHaveBeenCalledTimes(2)
  })

  it('distinguishes a rejected race from uncertain delivery without retrying or enqueueing', async () => {
    await runScenarios(['rejected', 'lost', 'wrong receipt', 'disconnected', 'queued'].map(name => ({
      name,
      async run() {
        const h = setup()
        h.callUpstream.mockResolvedValueOnce(loaded).mockResolvedValueOnce(current).mockImplementationOnce(async () => {
          if (name === 'rejected') throw new RpcError('CODEX_TURN_CHANGED', 'expired')
          if (name === 'lost') throw new Error('private error')
          if (name === 'wrong receipt') return { turnId: 'different' }
          if (name === 'queued') return { ...accepted, queued: true }
          h.assertCurrent.mockImplementation(() => { throw new RpcError('CODEX_CONNECTION_CLOSED', 'closed') })
          return accepted
        })
        const code = name === 'rejected' ? 'CODEX_TURN_CHANGED' : 'CODEX_STEER_UNCONFIRMED'
        await expect(h.send()).rejects.toMatchObject({ code, retryable: false })
        expect(h.callUpstream.mock.calls.map(([method]) => method)).toEqual(['thread/loaded/list', 'thread/turns/list', 'turn/steer'])
      },
    })))
  })
})
