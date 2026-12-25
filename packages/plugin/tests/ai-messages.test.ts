import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { ActionContext } from '../src/ai-action.js'
import { messageActions } from '../src/ai-messages.js'

const address = { hostId: 'local', workspaceId: 'work', sessionId: 'session' }
const operationId = '0123456789abcdef0123456789abcdef'
const assistant = { type: 'assistant/message', seq: 8, surfaceOp: 'append',
  data: { message: { id: 'answer', content: [{ type: 'text', text: 'content' }] } } }
const item = { messageId: 'answer', rating: 'positive', note: ' 合作 \n', category: 'task-result',
  version: 'updated', createdAt: 1, updatedAt: 2 }
const data = 'iVBORw0KGgo='
const image = { mediaType: 'image/png', bytes: 8, width: 1, height: 1, name: '图.png',
  attachmentId: 'sha256:' + createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex') }
const user = { type: 'user/message', seq: 7, surfaceOp: 'append', data: { source: { kind: 'user' },
  content: [{ type: 'image', attachment: { ...image, attachmentId: 'first' } },
    { type: 'text', text: 'a' }, { type: 'image', attachment: image }] } }

function fixture(event: object, result: unknown) {
  const calls: unknown[] = []
  const ctx: ActionContext = {
    row: { sessionId: address.sessionId, running: false, blank: false, updatedAt: 1 },
    signal: new AbortController().signal,
    g: {
      async invoke({ namespace, method, args }) {
        if (namespace === 'session' && method === 'page') {
          return { hasMore: false, records: [{ type: 'event', event }] }
        }
        calls.push({ endpoint: namespace + '/' + method, args })
        return result
      },
      async open() { throw new Error('unexpected stream') },
      async dispatch() { throw new Error('unexpected direct write') },
    },
    async dispatch(endpoint, args) {
      calls.push({ endpoint, args })
      return result
    },
  }
  return { calls, async call(op: keyof typeof messageActions, args: object) {
    const action = messageActions[op]
    return action.run(ctx, action.schema.parse({ ...address, ...(action.write && { operationId }), ...args }))
  } }
}

describe('DSH native message operations', () => {
  it('selects the exact assistant identity and keeps version preconditions for create, replace and withdraw', async () => {
    const list = fixture(assistant, { ok: true, value: { items: [item, { ...item, messageId: 'different' }] } })
    expect(await list.call('feedback', { seq: 8 })).toEqual({ seq: 8, messageId: 'answer', items: [item] })
    const fields = { note: item.note, rating: item.rating, category: item.category }
    const request = { sessionId: address.sessionId, messageId: 'answer' }
    await runScenarios([null, 'old'].map(ifVersion => ({
      name: ifVersion ? 'replace' : 'create', run: async () => {
        const put = fixture(assistant, { ok: true, value: item })
        expect(await put.call('putFeedback', { seq: 8, ...fields, ...(ifVersion && { ifVersion }) }))
          .toEqual({ seq: 8, item })
        expect(put.calls).toEqual([{ endpoint: 'messageFeedback/put', args: { request: { ...request, ...fields, ifVersion } } }])
      },
    })))
    const remove = fixture(assistant, { ok: true, value: { absent: true } })
    expect(await remove.call('deleteFeedback', { seq: 8, ifVersion: 'updated' })).toMatchObject({ absent: true })
    expect(remove.calls).toEqual([{ endpoint: 'messageFeedback/delete', args: { request: { ...request, ifVersion: 'updated' } } }])
  })

  it('detects a native version conflict without overwriting or reissuing the mutation', async () => {
    const { call, calls } = fixture(assistant, { ok: false, error: { code: 'version-conflict', current: item } })
    await expect(call('putFeedback', { seq: 8, rating: 'negative', ifVersion: 'old' })).rejects.toThrow('FEEDBACK_VERSION_CONFLICT')
    expect(calls).toHaveLength(1)
  })

  it('looks up an exact image block and checks its content digest and response identity', async () => {
    const { call, calls } = fixture(user, { attachment: image, data })
    expect(await call('image', { seq: 7, index: 1 })).toMatchObject({ mimeType: 'image/png', name: '图.png', data })
    expect(calls).toEqual([{ endpoint: 'session/attachment', args: { request: { sessionId: 'session', attachment: image } } }])
    const wrong = fixture(user, { attachment: image, data: 'AAAAAAAAAAA=' })
    await expect(wrong.call('image', { seq: 7, index: 1 })).rejects.toThrow('INVALID_IMAGE_RESULT')
  })

  it('never reads a caller-supplied reference, hidden record or another session’s image', async () => {
    const cases = [
      { name: 'raw ID', event: user, args: { attachmentId: 'arbitrary' } },
      { name: 'different session', event: { ...user, sessionId: 'other' } },
      { name: 'wrong seq', event: { ...user, seq: 4 } },
      { name: 'replacement copy', event: { ...user, surfaceOp: 'replace' } },
      { name: 'context', event: { ...user, data: { ...user.data, source: { kind: 'runtime-context' } } } },
      { name: 'no such image', event: user, args: { index: 3 } },
    ]
    await runScenarios(cases.map(({ name, event, args }) => ({ name, run: async () => {
      const { call, calls } = fixture(event, { attachment: image, data })
      await expect(call('image', { seq: 7, ...args })).rejects.toThrow()
      expect(calls).toHaveLength(0)
    } })))
  })
})
