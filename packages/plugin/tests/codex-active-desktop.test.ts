import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CodexContinuity } from '../src/codex/continuity.js'
import type { CodexDesktopObserver } from '../src/codex/desktop-observer.js'
import { parseCodexCall } from '../src/codex/method-policy.js'
import { dispatchCodexRpcCall, type CodexRpcContext } from '../src/codex/rpc-handlers.js'
import { RpcError } from '../src/safe-error.js'

// Test the routing boundary independently of Windows writer verification.
vi.mock('../src/codex/rpc-handlers.js', () => ({ dispatchCodexRpcCall: vi.fn() }))
const dispatch = vi.mocked(dispatchCodexRpcCall)
const threadId = 'saved'
const input = [{ type: 'text', text: '  请开启目标模式\n' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' }]

function fixture(draft = false, mode: 'desktop-live' | 'desktop-active' = 'desktop-active') {
  dispatch.mockReset()
  const readKnownThread = vi.fn(async () => ({ thread: { id: threadId } }))
  const context = {
    threadLifecycle: { isDraft: () => draft },
    workspaceAuthority: { readKnownThread },
    rememberThread: vi.fn(),
    hasSubscriber: () => false,
  } as unknown as CodexRpcContext
  const router = new CodexContinuity(() => mode, {} as CodexDesktopObserver)
  const call = (method: string, params: unknown) => router.dispatch(
    context, 'phone', parseCodexCall(method, params), vi.fn(), { authorized: false },
  )
  return { call, readKnownThread }
}

describe('active Codex Desktop routing', () => {
  it('only reads on resume and sends both idle and busy input unmodified through the verified queue', async () => {
    await runScenarios([
      { name: 'idle', method: 'turn/start', options: { model: 'phone', effort: 'high', permissionPreset: 'workspace-write' } },
      { name: 'busy', method: 'turn/steer', options: { expectedTurnId: 'busy' } },
    ].map(({ name, method, options }) => ({
      name,
      async run() {
        const { call, readKnownThread } = fixture()
        if (method === 'turn/start') {
          await expect(call('thread/resume', { threadId, model: 'phone' })).resolves.toMatchObject({ delivery: 'desktopQueue' })
          expect(readKnownThread).toHaveBeenCalledWith(threadId)
          expect(dispatch).not.toHaveBeenCalled()
        }
        const receipt = { queued: true, queueId: 'queue-id' }
        dispatch.mockResolvedValueOnce(receipt)
        await expect(call(method, { threadId, input, ...options })).resolves.toEqual(receipt)
        expect(dispatch).toHaveBeenCalledOnce()
        expect(dispatch.mock.calls[0][2]).toEqual({
          method: 'dsh/desktopQueue', params: { threadId, input, clientUserMessageId: expect.any(String) },
        })
      },
    })))
  })

  it('steers one exact busy turn in live mode and never queues a failed insertion', async () => {
    const { call } = fixture(false, 'desktop-live')
    const params = { threadId, input, expectedTurnId: 'busy' }
    const changed = new RpcError('CODEX_TURN_CHANGED', 'Changed')
    dispatch.mockRejectedValueOnce(changed)
    await expect(call('turn/steer', params)).rejects.toBe(changed)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0][2]).toEqual({ method: 'dsh/desktopSteer', params })
    dispatch.mockResolvedValueOnce({ queued: true, queueId: 'queue-id' })
    await call('turn/start', { threadId, input })
    expect(dispatch.mock.calls[1][2].method).toBe('dsh/desktopQueue')
  })

  it('never falls back to a private turn after delivery fails', async () => {
    const { call } = fixture()
    const failed = new RpcError('CODEX_REQUEST_TIMEOUT', 'No acknowledgement')
    dispatch.mockRejectedValueOnce(failed)
    await expect(call('turn/start', { threadId, input })).rejects.toBe(failed)
    expect(dispatch.mock.calls.map(([, , call]) => call.method)).toEqual(['dsh/desktopQueue'])
  })

  it('rejects local drafts, new writers and direct changes before dispatch', async () => {
    await runScenarios([
      { method: 'thread/start', params: { cwd: '/project' } },
      { method: 'thread/fork', params: { threadId } },
      { method: 'thread/resume', params: { threadId, permissionPreset: 'workspace-write' } },
      { method: 'thread/goal/set', params: { threadId, objective: 'work', origin: 'user' } },
      { method: 'thread/goal/clear', params: { threadId, origin: 'user' } },
      { method: 'turn/interrupt', params: { threadId, turnId: 'running' } },
      { method: 'thread/archive', params: { threadId } },
      { method: 'thread/resume', params: { threadId }, draft: true },
      { method: 'turn/start', params: { threadId, input }, draft: true },
    ].map(({ method, params, draft }) => ({
      name: method + (draft ? ' draft' : ''),
      async run() {
        const { call, readKnownThread } = fixture(draft)
        await expect(call(method, params)).rejects.toMatchObject({ code: 'CODEX_DESKTOP_REQUIRED', retryable: false })
        expect(dispatch).not.toHaveBeenCalled()
        expect(readKnownThread).not.toHaveBeenCalled()
      },
    })))
  })
})
