import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { scheduleActions } from '../src/ai-schedule.js'
import type { ActionContext } from '../src/ai-action.js'

const sessionId = 'main'
const address = { hostId: 'local', workspaceId: 'work', sessionId }
const task = { id: 'task', title: 'daily', prompt: 'exact text', kind: 'daily', target: { kind: 'session', sessionId },
  status: 'active', scheduledAt: '2026-01-02T08:00:00Z', updatedAt: '2026-01-01T08:00:00Z' }
const previous = { messageId: 'old', targetSessionId: 'elsewhere', deliveredAt: 'old', scheduledAt: 'old', prompt: 'previous' }

function fixture() {
  const writes: unknown[] = []
  const ctx: ActionContext = {
    signal: new AbortController().signal,
    g: {
      async invoke({ namespace, method }) {
        if (namespace === 'schedule' && method === 'catalog') return [
          { ...task, lastDelivery: previous, involvedSessionIds: ['other'] },
          { ...task, id: 'other', target: { kind: 'session', sessionId: 'other' }, involvedSessionIds: [sessionId] },
          { ...task, id: 'new', target: { kind: 'new_once', sessionId } },
        ]
        if (namespace === 'schedule' && method === 'history') return { id: task.id, records: [previous] }
        throw Error('unexpected read')
      },
      async dispatch() { throw Error('unexpected direct dispatch') },
      async open() { throw Error('unexpected stream') },
    },
    async dispatch(endpoint, args) {
      writes.push({ endpoint, args })
      return (args.request as { action?: string }).action === 'delete' ? { id: task.id, deleted: true } : task
    },
  }
  return { writes, call: (op: keyof typeof scheduleActions, fields = {}) => {
    const action = scheduleActions[op]
    return action.run(ctx, action.schema.parse({ ...address, ...(action.write && { operationId: 'b'.repeat(32) }), ...fields }))
  } }
}

describe('native reminders', () => {
  it('excludes other targets and prior deliveries, including tasks involving this session as an actor', async () => {
    const { call, writes } = fixture()
    expect(await call('schedules')).toEqual({ schedules: [task], nextCursor: null })
    expect(await call('scheduleHistory', { scheduleId: task.id })).toMatchObject({ records: [] })
    await expect(call('runSchedule', { scheduleId: 'other' })).rejects.toThrow('SCHEDULE_NOT_IN_SESSION')
    await expect(call('deleteSchedule', { scheduleId: 'new' })).rejects.toThrow('SCHEDULE_NOT_IN_SESSION')
    await expect(call('editSchedule', { scheduleId: task.id, expectedUpdatedAt: 'stale', patch: { active: false } }))
      .rejects.toThrow('SCHEDULE_CONFLICT')
    expect(writes).toHaveLength(0)
  })

  it('uses native delivery targets and conditional edits', async () => {
    const create = { title: task.title, prompt: task.prompt, timing: { kind: 'daily', daily: { time: '16:00', time_zone: 'Asia/Shanghai' } } }
    const ref = { id: task.id, expectedUpdatedAt: task.updatedAt }
    const fields = { scheduleId: task.id }
    const patch = { active: false }
    const cases = [
      { op: 'createSchedule', fields: create, endpoint: 'schedule/create', request: { ...create, target: task.target } },
      { op: 'editSchedule', fields: { ...fields, patch }, endpoint: 'schedule/edit', request: { ...ref, action: 'update', patch } },
      { op: 'runSchedule', fields, endpoint: 'schedule/run', request: { id: task.id } },
      { op: 'deleteSchedule', fields, endpoint: 'schedule/edit', request: { ...ref, action: 'delete' } },
    ] as const
    await runScenarios(cases.map(({ op, fields, endpoint, request }) => ({
      name: op, async run() {
        const { call, writes } = fixture()
        await call(op, fields)
        expect(writes).toEqual([{ endpoint, args: { request } }])
      },
    })))
  })
})
