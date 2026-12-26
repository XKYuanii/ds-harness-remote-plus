import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AiBridge } from '../src/ai-bridge.js'
import type { LocalCodex } from '../src/ai-codex.js'
import { paginateCodexNativeHistory, projectCodexNativeHistory } from '../src/codex/virtual-history.js'
import { RpcError } from '../src/safe-error.js'

const local = { hostId: 'local' }
const target = { ...local, threadId: 'thread' }
const operationId = 'abcdef0123456789abcdef0123456789'
const text = ' 🌱  原文\r\n第二行\n  '
const queue = { op: 'codexQueue', ...target, operationId, text }
const steer = { ...queue, op: 'codexSteer', expectedTurnId: 'running' }
const receipt = { op: 'receipt', ...local, operationId }

function fixture(codex: LocalCodex) {
  const bridge = new AiBridge({
    hosts: async () => [],
    withGateway: async () => { throw new Error('Unexpected Harness call') },
    codex,
  })
  return (input: unknown) => bridge.call(input, new AbortController().signal)
}

describe('local Codex AI operations', () => {
  it('passes search and page cursors to the authorized peer and projects visible conversation only', async () => {
    const thread = { id: target.threadId, source: 'vscode', name: 'Test', status: { type: 'notLoaded' },
      turns: [{ id: 'turn', status: 'completed', items: [
        { id: '1', type: 'userMessage', content: [{ type: 'text', text: 'Hi' }] },
        { id: '2', type: 'reasoning', summary: ['private'] },
        { id: '3', type: 'agentMessage', text: 'Hello' },
      ] }] }
    const history = projectCodexNativeHistory(thread, 'codex:thread')
    const call = fixture(async ({ method, params }) => {
      if (method === 'thread/list') {
        expect(params).toMatchObject({ archived: false, searchTerm: 'Test', cursor: 'cursor' })
        return { data: [thread, { id: 'child', source: { subAgent: {} } }], nextCursor: 'next' }
      }
      if (method === 'thread/read') return { thread }
      expect(method).toBe('dsh/sessionHistory')
      expect(params).toMatchObject({ threadId: 'thread', maxMessages: 20 })
      return paginateCodexNativeHistory(history, { maxMessages: 1,
        throughSeq: params.throughSeq as number | undefined, beforeSeq: params.beforeSeq as number | undefined })
    })
    const found = await call({ op: 'codexSearch', ...local, query: 'Test', cursor: 'cursor' })
    expect(found).toMatchObject({ threads: [{ threadId: 'thread', title: 'Test' }], nextCursor: 'next' })
    const page = await call({ op: 'codexRead', ...target }) as { nextCursor: string }
    expect(page).toMatchObject({ status: 'notLoaded', messages: [{ role: 'assistant', text: 'Hello' }] })
    expect(page).not.toHaveProperty('activeTurnId')
    expect(page.nextCursor).toBeTruthy()
    const hidden = await call({ op: 'codexRead', ...target, cursor: page.nextCursor }) as { nextCursor: string }
    expect(hidden).toMatchObject({ messages: [] })
    expect(hidden.nextCursor).toBeTruthy()
    const older = await call({ op: 'codexRead', ...target, cursor: hidden.nextCursor })
    expect(JSON.stringify([found, page, hidden, older])).not.toContain('private')
    expect(older).toMatchObject({ messages: [{ role: 'user', text: 'Hi' }] })
  })

  it('reads the active turn and steers only that turn once, without changing text or queueing', async () => {
    const backend = vi.fn<LocalCodex>(async ({ method }) => {
      if (method === 'thread/read') return { thread: { id: target.threadId, source: 'vscode' } }
      if (method === 'dsh/sessionHistory') return {
        header: { id: 'codex:thread' }, cursor: 1, activeTurnId: 'running', records: [], hasMore: false,
      }
      return { turnId: 'running' }
    })
    const call = fixture(backend)
    const page = await call({ op: 'codexRead', ...target }) as { activeTurnId: string }
    expect(page).toMatchObject({ status: 'active', activeTurnId: 'running' })
    const result = await Promise.all([call(steer), call(steer)])
    expect(result[0]).toEqual({ ...target, op: 'codexSteer', operationId, status: 'accepted', turnId: page.activeTurnId })
    expect(result[1]).toEqual(result[0])
    expect(await call(receipt)).toEqual(result[0])
    await expect(call({ ...steer, expectedTurnId: 'changed' })).rejects.toThrow('OPERATION_CONFLICT')
    await expect(call(queue)).rejects.toThrow('OPERATION_CONFLICT')
    expect(backend.mock.calls.slice(2)).toEqual([[{ method: 'dsh/desktopSteer', params: {
      threadId: target.threadId, expectedTurnId: page.activeTurnId, input: [{ type: 'text', text }],
    } }]])
  })

  it('keeps a single steering receipt on refusal or uncertainty without a queue fallback', async () => {
    await runScenarios([
      { code: 'CODEX_STEER_UNAVAILABLE', status: 'rejected' }, { code: 'CODEX_TURN_CHANGED', status: 'rejected' },
      { code: 'CODEX_STEER_UNCONFIRMED', status: 'unknown' }, { code: 'CODEX_UNAVAILABLE', status: 'unknown' },
      { code: 'wrong-turn', status: 'unknown' },
    ].map(({ code, status }) => ({
      name: code,
      async run() {
        const backend = vi.fn<LocalCodex>(async () => {
          if (code === 'wrong-turn') return { turnId: 'other' }
          throw new RpcError(code, 'private failure')
        })
        const call = fixture(backend)
        const result = await call(steer)
        expect(result).toEqual({ ...target, op: 'codexSteer', operationId, status,
          reason: status === 'rejected' ? code : 'CODEX_STEER_UNCONFIRMED' })
        expect(await call(receipt)).toEqual(result)
        expect(await call(steer)).toEqual(result)
        expect(backend).toHaveBeenCalledOnce()
      },
    })))
  })

  it('submits one exact queue operation and uses the same receipt across concurrent callers', async () => {
    const enqueue = vi.fn<LocalCodex>(async () => ({ queued: true, queueId: 'native-id' }))
    const call = fixture(enqueue)
    const [a, b] = await Promise.all([call(queue), call(queue)])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ ...target, operationId, queueId: 'native-id', status: 'accepted' })
    expect(await call(receipt)).toEqual(a)
    expect(enqueue).toHaveBeenCalledWith({ method: 'dsh/desktopQueue', params: {
      threadId: target.threadId, clientUserMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/), input: [{ type: 'text', text }],
    } })
    await expect(call({ ...queue, text: 'different' })).rejects.toThrow('OPERATION_CONFLICT')
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(a)).not.toContain('原文')
  })

  it('reports a definite refusal when the desktop is unavailable before enqueue', async () => {
    const call = fixture(async () => { throw new RpcError('CODEX_DESKTOP_REQUIRED', 'closed') })
    await expect(call(queue)).resolves.toMatchObject({ status: 'rejected', reason: 'CODEX_DESKTOP_REQUIRED' })
    const busy = fixture(async () => { throw new RpcError('CODEX_DESKTOP_CHECK_BUSY', 'busy') })
    await expect(busy(queue)).resolves.toMatchObject({ status: 'rejected', reason: 'CODEX_DESKTOP_CHECK_BUSY' })
  })

  it('never retries a queue write when the server disconnects before confirmation', async () => {
    const send = vi.fn<LocalCodex>(async () => { throw new RpcError('CODEX_UNAVAILABLE', 'private failure') })
    const call = fixture(send)
    expect(await call(queue)).toMatchObject({ status: 'unknown' })
    expect(await call(queue)).toEqual(await call(receipt))
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(await call(receipt))).not.toContain('private')
  })

  it('rejects foreign devices, arbitrary RPC parameters, and subagent history', async () => {
    const backend = vi.fn<LocalCodex>(async () => ({ thread: { id: target.threadId, source: { subAgent: {} } } }))
    const call = fixture(backend)
    await expect(call({ ...queue, hostId: 'remote' })).rejects.toThrow('INVALID_REQUEST')
    await expect(call({ ...queue, method: 'turn/start' })).rejects.toThrow('INVALID_REQUEST')
    await expect(call({ ...steer, expectedTurnId: undefined })).rejects.toThrow('INVALID_REQUEST')
    await expect(call({ ...steer, hostId: 'remote' })).rejects.toThrow('INVALID_REQUEST')
    await expect(call({ ...steer, expectedTurnId: '  ' })).rejects.toThrow('INVALID_REQUEST')
    await expect(call({ op: 'codexRead', ...target, cursor: '5:50' })).rejects.toThrow('INVALID_CURSOR')
    expect(backend).not.toHaveBeenCalled()
    await expect(call({ op: 'codexRead', ...target })).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
    expect(backend).toHaveBeenCalledTimes(1)
  })
})
