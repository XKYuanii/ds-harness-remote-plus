import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CODEX_THREAD_UNMATERIALIZED } from '../src/codex/app-server.js'
import { parseCodexCall } from '../src/codex/method-policy.js'
import { requireActiveDesktop, steerWindowsDesktop } from '../src/codex/desktop-writer.js'
import { dispatchCodexRpcCall, type CodexRpcContext } from '../src/codex/rpc-handlers.js'
import { RpcError } from '../src/safe-error.js'
import { attachSessionUpstreamFailure } from '../src/session-upstream-failure.js'

vi.mock('../src/codex/desktop-writer.js', () => ({ requireActiveDesktop: vi.fn(), steerWindowsDesktop: vi.fn() }))
const threadId = '01a05bd0-8d55-7e23-bc95-97fec98aa8f4'
const clientUserMessageId = 'd31effd0-51de-46f9-b690-1b49d2cfefaa'
const thread = { id: threadId, cwd: '/project', source: 'vscode', ephemeral: false }
const input = [{ type: 'text', text: '  exact text\n' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' }]
const mapped = [input[0], { type: 'image', url: 'data:image/png;base64,YQ==' }]
const request = { threadId, input, clientUserMessageId }

function harness(activeDesktop = false) {
  const readKnownThread = vi.fn(async () => ({ thread, cwd: thread.cwd }))
  const callUpstream = vi.fn<CodexRpcContext['callUpstream']>()
  const publishPermission = vi.fn()
  const isDraft = vi.fn(() => false)
  const assertCurrent = vi.fn()
  const ctx = {
    callUpstream, publishPermission, isShared: () => true,
    requiresActiveDesktop: () => activeDesktop,
    workspaceAuthority: { readKnownThread, assertResultThreadAllowed: vi.fn() },
    threadLifecycle: { isDraft, starting: () => vi.fn(), endDraft: vi.fn() },
    approvalsAndTurns: {
      hasPendingApprovalForThread: () => false, claimTurn: () => ({ claimed: false }),
      rememberTurnId: vi.fn(), armTurnWatchdog: vi.fn(), getTurnOwner: vi.fn(),
    },
    rememberThread: vi.fn(), rememberThreadMeta: vi.fn(), rememberPermission: vi.fn(),
  } as unknown as CodexRpcContext
  const call = async (method: string, params: unknown) => dispatchCodexRpcCall(
    ctx, 'peer', parseCodexCall(method, params), assertCurrent, { authorized: false },
  )
  const queue = () => call('dsh/desktopQueue', request)
  return { queue, call, callUpstream, readKnownThread, isDraft, assertCurrent, publishPermission }
}

describe('Codex native desktop delivery', () => {
  it('only steers a saved root through its original desktop writer', async () => {
    const { call, callUpstream, assertCurrent } = harness(true)
    const params = { threadId, expectedTurnId: 'busy', input }
    const steer = vi.mocked(steerWindowsDesktop)
    callUpstream.mockResolvedValueOnce({ data: [{ ...thread, archived: true }] })
      .mockResolvedValueOnce({ data: [thread] })
    await expect(call('dsh/desktopSteer', params)).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
    expect(steer).not.toHaveBeenCalled()
    steer.mockResolvedValueOnce({ turnId: 'busy' })
    await expect(call('dsh/desktopSteer', params)).resolves.toEqual({ turnId: 'busy' })
    expect(steer).toHaveBeenCalledOnce()
    expect(steer).toHaveBeenCalledWith(params, assertCurrent)
    expect(callUpstream.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/list'])
  })

  it('checks the actual writer on every submission and rechecks the connection before writing', async () => {
    const probe = vi.mocked(requireActiveDesktop)
    const { queue, callUpstream, assertCurrent } = harness(true)
    const page = { data: [thread] }
    callUpstream.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ queuedSubmission: { id: 'q', clientUserMessageId } })
      .mockResolvedValueOnce(page)
    probe.mockRejectedValueOnce(new RpcError('CODEX_DESKTOP_REQUIRED', 'closed'))
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        assertCurrent.mockImplementation(() => { throw new RpcError('CODEX_CONNECTION_CLOSED', 'closed') })
      })
    await expect(queue()).rejects.toMatchObject({ code: 'CODEX_DESKTOP_REQUIRED' })
    await expect(queue()).resolves.toEqual({ queued: true, queueId: 'q' })
    await expect(queue()).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    expect(probe.mock.calls).toEqual([[threadId], [threadId], [threadId]])
    expect(callUpstream.mock.calls.map(([method]) => method)).toEqual([
      'thread/list', 'thread/list', 'thread/queue/add', 'thread/list',
    ])
  })

  it('checks the persisted root then queues exact input once, returning only the matching receipt', async () => {
    const { queue, readKnownThread, callUpstream } = harness()
    callUpstream.mockResolvedValueOnce({ data: [thread] })
      .mockResolvedValueOnce({ queuedSubmission: { id: 'q', clientUserMessageId, input, responsesapiClientMetadata: {} } })
    await expect(queue()).resolves.toEqual({ queued: true, queueId: 'q' })
    expect(readKnownThread).toHaveBeenCalledWith(threadId)
    expect(callUpstream.mock.calls).toEqual([
      ['thread/list', { includedThreadIds: [threadId], limit: 1, archived: false, modelProviders: [] }],
      ['thread/queue/add', { ...request, input: mapped }],
    ])
  })

  it('keeps the native mutation and unsupported inputs out of the remote surface', async () => {
    const { call, readKnownThread, callUpstream } = harness()
    await expect(call('thread/queue/add', request)).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await runScenarios([
      { model: 'other' }, { permissionPreset: 'danger-full-access' }, { responsesapiClientMetadata: {} },
      { input: [{ type: 'localImage', path: '/secret' }] }, { input: [{ type: 'image', url: 'file:///secret' }] },
      { input: [{ type: 'skill', path: '/tool', name: 'tool' }] },
    ].map(extra => ({
      name: JSON.stringify(extra),
      async run() {
        await expect(call('dsh/desktopQueue', { ...request, ...extra })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      },
    })))
    expect(readKnownThread).not.toHaveBeenCalled()
    expect(callUpstream).not.toHaveBeenCalled()
  })

  it('stops before submission on missing authority, disconnect, archive or subthread', async () => {
    const denied = harness()
    denied.readKnownThread.mockRejectedValueOnce(new RpcError('CODEX_THREAD_NOT_ALLOWED', 'outside'))
    await expect(denied.queue()).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
    expect(denied.callUpstream).not.toHaveBeenCalled()
    const closed = harness()
    closed.callUpstream.mockImplementationOnce(async () => {
      closed.assertCurrent.mockImplementation(() => { throw new RpcError('CODEX_CONNECTION_CLOSED', 'closed') })
      return { data: [thread] }
    })
    await expect(closed.queue()).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    expect(closed.callUpstream).toHaveBeenCalledOnce()
    await runScenarios([
      [], [{ ...thread, id: 'other' }], [{ ...thread, archived: true }], [{ ...thread, ephemeral: true }],
      [{ ...thread, source: { subAgent: 'review' } }], [{ ...thread, parentThreadId: 'parent' }],
      [{ ...thread, attachedToThreadId: 'parent' }], [{ ...thread, canAcceptDirectInput: false }],
    ].map(data => ({
      name: JSON.stringify(data),
      async run() {
        const { queue, callUpstream } = harness()
        callUpstream.mockResolvedValueOnce({ data })
        await expect(queue()).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
        expect(callUpstream).toHaveBeenCalledOnce()
      },
    })))
  })

  it('does not resume or replay after missing, mismatched or timed-out acknowledgements', async () => {
    await runScenarios([
      { name: 'empty', value: {} },
      { name: 'wrong client', value: { queuedSubmission: { id: 'q', clientUserMessageId: 'other' } } },
      { name: 'timeout', value: new RpcError('CODEX_REQUEST_TIMEOUT', 'timeout', undefined, true) },
    ].map(({ name, value }) => ({
      name,
      async run() {
        const { queue, callUpstream } = harness()
        callUpstream.mockResolvedValueOnce({ data: [thread] })
        if (value instanceof Error) callUpstream.mockRejectedValueOnce(value)
        else callUpstream.mockResolvedValueOnce(value)
        await expect(queue()).rejects.toMatchObject({ code: 'CODEX_QUEUE_UNCONFIRMED', retryable: false })
        expect(callUpstream.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/queue/add'])
      },
    })))
  })

  it('reports an uncertain write if the connection closes after submission', async () => {
    const { queue, callUpstream, assertCurrent } = harness()
    callUpstream.mockResolvedValueOnce({ data: [thread] }).mockImplementationOnce(async () => {
      assertCurrent.mockImplementation(() => { throw new RpcError('CODEX_CONNECTION_CLOSED', 'closed') })
      return { queuedSubmission: { id: 'q', clientUserMessageId } }
    })
    await expect(queue()).rejects.toMatchObject({ code: 'CODEX_QUEUE_UNCONFIRMED', retryable: false })
    expect(callUpstream.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/queue/add'])
  })

  it('inherits shared settings on resume and turn, while permitting an explicit permission update', async () => {
    const { call, callUpstream, publishPermission } = harness()
    callUpstream.mockResolvedValueOnce({ thread }).mockResolvedValueOnce({ turn: { id: 't' } }).mockResolvedValueOnce({})
    await call('thread/resume', { threadId, model: 'stale' })
    await call('turn/start', { threadId, input, model: 'stale', effort: 'high', permissionPreset: 'danger-full-access' })
    expect(callUpstream.mock.calls).toEqual([
      ['thread/resume', { threadId, excludeTurns: true }],
      ['turn/start', { threadId, input: mapped }],
    ])
    expect(publishPermission).not.toHaveBeenCalled()
    await call('thread/resume', { threadId, permissionPreset: 'workspace-write', model: 'stale' })
    expect(callUpstream).toHaveBeenLastCalledWith('thread/settings/update', {
      threadId, approvalPolicy: 'on-request', sandboxPolicy: expect.objectContaining({ type: 'workspaceWrite' }),
    })
    expect(publishPermission).toHaveBeenCalledOnce()
  })

  it('only treats resume failures as idempotent with positive local evidence', async () => {
    await runScenarios([
      { code: 'CODEX_UPSTREAM_ERROR', loaded: ['another'], ok: false },
      { code: 'CODEX_UPSTREAM_ERROR', loaded: [threadId], ok: true },
      { code: 'CODEX_UPSTREAM_ERROR', loaded: [threadId], error: 'Codex App Server rejected the request.', ok: false },
      { code: 'CODEX_UPSTREAM_ERROR', loaded: [threadId], diagnostic: 'ModelProviderMismatch', ok: false },
      { code: 'CODEX_UPSTREAM_ERROR', loaded: [threadId], diagnostic: 'Your access token could not be refreshed because the account changed.', ok: false },
      { code: 'CODEX_THREAD_BUSY', loaded: [threadId], ok: false },
      { code: CODEX_THREAD_UNMATERIALIZED, loaded: [], ok: false },
      { code: CODEX_THREAD_UNMATERIALIZED, loaded: [], draft: true, ok: true },
    ].map(({ code, loaded, draft, error, diagnostic, ok }) => ({
      name: [code, ...loaded, draft, error, diagnostic].join(' '),
      async run() {
        const { call, callUpstream, isDraft } = harness()
        isDraft.mockReturnValue(draft === true)
        const failure = new RpcError(code, error ?? 'Codex thread is already loaded.')
        if (diagnostic) attachSessionUpstreamFailure(failure, { message: diagnostic })
        callUpstream.mockRejectedValueOnce(failure).mockResolvedValueOnce({ data: loaded })
        const result = call('thread/resume', { threadId })
        if (ok) await expect(result).resolves.toEqual({ thread })
        else await expect(result).rejects.toMatchObject({ code })
      },
    })))
  })
})
