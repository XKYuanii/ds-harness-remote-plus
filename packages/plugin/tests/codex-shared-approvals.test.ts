import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexApprovalTurnCoordinator } from '../src/codex/approval-turn-coordinator.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import { DetachedApprovalBudget } from '../src/detached-approval-budget.js'
import { SafeLogger } from '../src/logging.js'

function harness(shared = true) {
  const server: CodexAppServerLike = {
    start: async () => undefined,
    close: async () => undefined,
    isReady: () => true,
    call: async () => ({}),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    onInbound: () => () => undefined,
    onUnavailable: () => () => undefined,
  }
  const logger = new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
  const budget = new DetachedApprovalBudget()
  const subscribed = vi.fn(() => true)
  const active = vi.fn(() => true)
  const publish = vi.fn(async (_threadId: string, _frame: { params: unknown }) => undefined)
  const publishToThread = vi.fn(async () => undefined)
  const peer = {
    hasThreadSubscription: subscribed,
    publishInbound: publish,
    publishReplayFrame: vi.fn(async () => undefined),
  } as unknown as CodexPeerBridge
  const coordinator = new CodexApprovalTurnCoordinator({
    detachedApprovalGraceMs: 10_000,
    turnSilenceTimeoutMs: 0,
    detachedApprovalBudget: budget,
    logger,
    isClosed: () => false,
    getAppServer: () => server,
    requireAppServer: () => server,
    isAvailable: () => true,
    isShared: () => shared,
    hasPeer: () => true,
    getPeer: () => peer,
    getPeerDeviceId: id => id,
    isThreadActive: active,
    retryThreadLifecycle: async () => undefined,
    attentionSessionInfo: sessionId => ({ backend: 'codex', mode: 'agent', sessionId }),
    publishToThread,
  })
  const claim = () => coordinator.claimTurn('thread', 'phone', 'turn/start', 'mobile-turn')
  const request = (id = 1, turnId = 'mobile-turn', method = 'item/commandExecution/requestApproval') =>
    coordinator.handleServerRequest({ kind: 'request', id, method, params: { threadId: 'thread', turnId } })
  const reply = (peerId = 'phone') => coordinator.respond(peerId, {
    requestHandle: (publish.mock.calls[0]![1].params as { requestHandle: string }).requestHandle,
    decision: 'accept',
  })
  return { coordinator, server, budget, subscribed, active, publish, publishToThread, claim, request, reply }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('shared Codex approvals', () => {
  it('leaves desktop and unsupported requests untouched, even when the thread has a viewer', async () => {
    const h = harness()
    await h.request()
    h.claim()
    await h.request(2, 'other-turn')
    await h.request(3, 'mobile-turn', 'item/tool/requestUserInput')
    h.active.mockReturnValueOnce(false)
    await h.request(4)
    h.subscribed.mockReturnValueOnce(false)
    await h.request(5)
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.server.respond).not.toHaveBeenCalled()
    expect(h.server.respondError).not.toHaveBeenCalled()
    expect(h.budget.count()).toBe(0)
    expect(h.coordinator.hasPendingApprovalForThread('thread')).toBe(false)
  })

  it('allows just one explicit reply from the subscribed owner', async () => {
    const h = harness()
    h.claim()
    await h.request()
    await expect(h.reply('other')).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    h.subscribed.mockReturnValueOnce(false)
    await expect(h.reply()).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    await expect(h.reply()).resolves.toEqual({ resolved: true })
    await expect(h.reply()).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    expect(h.server.respond).toHaveBeenCalledTimes(1)
    expect(h.server.respond).toHaveBeenCalledWith(1, { decision: 'accept' })
  })

  it('clears the local handle when another client resolves the same request', async () => {
    const h = harness()
    h.claim()
    await h.request(1, 'mobile-turn', 'item/fileChange/requestApproval')
    expect(h.coordinator.resolveUpstreamApproval({ threadId: 'other-thread', requestId: 1 })).toEqual([])
    expect(await h.coordinator.handleServerRequestResolved('thread', { requestId: 1 }, 42)).toBe(true)
    expect(h.publishToThread).toHaveBeenCalledWith('thread', {
      method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 1, requestHandle: expect.any(String) },
    }, 42)
    await expect(h.reply()).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    expect(h.server.respond).not.toHaveBeenCalled()
  })

  it('removes only local state on every shared cleanup path', async () => {
    const check = async (reason: string) => {
      vi.useFakeTimers()
      const h = harness()
      h.claim()
      if (reason === 'failed delivery') {
        h.publish.mockRejectedValueOnce(new Error('Peer closed'))
        await expect(h.request()).rejects.toThrow('Peer closed')
      } else {
        await h.request()
        if (reason === 'expiry') await vi.advanceTimersByTimeAsync(301_000)
        if (reason === 'late reply') {
          vi.setSystemTime(Date.now() + 301_000)
          await expect(h.reply()).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
        }
        if (reason === 'detach') await h.coordinator.detachPeer('phone', new Set(['thread']))
        if (reason === 'terminal') h.coordinator.handleTerminalThreadStatus('thread', {}, true)
        if (reason === 'close') expect(h.coordinator.resetAndCollectPending()).toEqual([])
      }
      expect(h.coordinator.hasPendingApprovalForThread('thread')).toBe(false)
      expect(h.budget.count()).toBe(0)
      expect(h.server.respond).not.toHaveBeenCalled()
      expect(h.server.respondError).not.toHaveBeenCalled()
    }
    const cases = ['expiry', 'late reply', 'detach', 'terminal', 'close', 'failed delivery']
    await runScenarios(cases.map(name => ({ name, run: async () => {
      try { await check(name) } finally { vi.useRealTimers() }
    } })))
  })

  it('preserves unsupported-method errors and detached expiry on a private server', async () => {
    vi.useFakeTimers()
    const h = harness(false)
    await h.request(1, 'private-turn', 'item/tool/requestUserInput')
    expect(h.server.respondError).toHaveBeenCalledWith(1, -32601, expect.any(String))
    await h.request(2)
    expect(h.budget.count()).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.server.respond).toHaveBeenCalledWith(2, { decision: 'decline' })
    expect(h.budget.count()).toBe(0)
  })
})
