import { z } from 'zod'
import { id, obj, sessionRead, sessionWrite, type ActionContext } from './ai-action.js'

const localTime = z.strictObject({ time: id, time_zone: id })
const timing = z.union([
  z.strictObject({ kind: z.literal('after'), after_seconds: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('at'), at: z.union([id, localTime.extend({ date: id })]) }),
  z.strictObject({ kind: z.literal('every'), every_seconds: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('daily'), daily: localTime }),
  z.strictObject({ kind: z.literal('weekly'), weekly: localTime.extend({ weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7) }) }),
  z.strictObject({ kind: z.literal('cron'), cron: z.strictObject({ expression: id, time_zone: id }) }),
  z.strictObject({ kind: z.literal('rrule'), rrule: z.string().min(1) }),
])
const title = z.string().min(1).max(120)
const prompt = z.string().min(1)
const reference = { scheduleId: id, expectedUpdatedAt: id.nullable().optional() }
const delivery = z.object({
  scheduledAt: z.string(), deliveredAt: z.string(), messageId: id, targetSessionId: id, prompt: z.string().optional(),
})
const task = z.object({
  id, title: z.string(), prompt: z.string(), kind: z.string(), status: z.string(), scheduledAt: z.string(),
  target: z.object({ kind: z.literal('session'), sessionId: id }),
  updatedAt: z.string().optional(), createdAt: z.string().optional(), executionActive: z.boolean().optional(),
  deliveryFloorEndsAt: z.string().optional(), afterSeconds: z.number().optional(), everySeconds: z.number().optional(),
  time: z.string().optional(), timeZone: z.string().optional(), weekdays: z.array(z.number()).optional(),
  expression: z.string().optional(), rrule: z.string().optional(), lastDelivery: delivery.optional(),
})

function belongs(value: unknown, sessionId: string) {
  const target = obj(obj(value).target)
  return target.kind === 'session' && target.sessionId === sessionId
}

function entry(value: unknown, sessionId: string) {
  if (!belongs(value, sessionId)) throw new Error('UNCONFIRMED_RESULT')
  const row = task.parse(value)
  if (row.lastDelivery?.targetSessionId !== sessionId) delete row.lastDelivery
  return row
}

// A catalog is host-wide. Involvement in a task, or a previous delivery to a
// session, is not ownership of its current destination.
async function catalog({ g, signal }: ActionContext, sessionId: string) {
  const rows = await g.invoke({ namespace: 'schedule', method: 'catalog', args: {}, signal })
  if (!Array.isArray(rows)) throw new Error('INVALID_SCHEDULE_CATALOG')
  return rows.filter(row => belongs(row, sessionId))
}

async function owned(ctx: ActionContext, sessionId: string, scheduleId: string, expectedUpdatedAt?: string | null) {
  const matches = (await catalog(ctx, sessionId)).filter(row => obj(row).id === scheduleId)
  if (matches.length !== 1) throw new Error('SCHEDULE_NOT_IN_SESSION')
  const current = entry(matches[0], sessionId)
  const version = current.updatedAt ?? null
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== version) throw new Error('SCHEDULE_CONFLICT')
  return { id: scheduleId, expectedUpdatedAt: version }
}

function outcome(value: unknown, sessionId: string, scheduleId: string, deleting = false) {
  const result = obj(value)
  if (result.id !== scheduleId) throw new Error('UNCONFIRMED_RESULT')
  if (result.code === 'schedule_not_found' || result.code === 'schedule_conflict' || result.code === 'schedule_execution_pending') {
    throw new Error(result.code.toUpperCase())
  }
  if (!deleting) return entry(value, sessionId)
  if (result.deleted !== true) throw new Error('UNCONFIRMED_RESULT')
  return { id: scheduleId, deleted: true }
}

export const scheduleActions = {
  schedules: sessionRead('List schedules targeting this existing conversation. Use id and updatedAt for edits.', {
    cursor: z.string().regex(/^\d{1,9}$/).optional(),
  }, async (ctx, { sessionId, cursor }) => {
    const rows = await catalog(ctx, sessionId)
    const start = Number(cursor ?? 0)
    return {
      schedules: rows.slice(start, start + 100).map(row => entry(row, sessionId)),
      nextCursor: start + 100 < rows.length ? String(start + 100) : null,
    }
  }),

  createSchedule: sessionWrite('Create a native reminder in this conversation using DSH timing and the supplied prompt.',
    { title, prompt, timing }, async ({ dispatch }, { sessionId, title, prompt, timing }) => {
      const request = { title, prompt, timing, target: { kind: 'session', sessionId } }
      return entry(await dispatch('schedule/create', { request }), sessionId)
    }),

  editSchedule: sessionWrite('Edit reminder fields, or pause/resume it with active=false/true.', {
    ...reference, patch: z.strictObject({
      title: title.optional(), prompt: prompt.optional(), timing: timing.optional(), active: z.boolean().optional(),
    }),
  }, async (ctx, { sessionId, scheduleId, expectedUpdatedAt, patch }) => {
    if (!Object.keys(patch).length) throw new Error('EMPTY_SCHEDULE_PATCH')
    const ref = await owned(ctx, sessionId, scheduleId, expectedUpdatedAt)
    const result = await ctx.dispatch('schedule/edit', { request: { ...ref, action: 'update', patch } })
    return outcome(result, sessionId, scheduleId)
  }),

  deleteSchedule: sessionWrite('Delete one reminder belonging to this conversation.', reference,
    async (ctx, { sessionId, scheduleId, expectedUpdatedAt }) => {
      const ref = await owned(ctx, sessionId, scheduleId, expectedUpdatedAt)
      const result = await ctx.dispatch('schedule/edit', { request: { ...ref, action: 'delete' } })
      return outcome(result, sessionId, scheduleId, true)
    }),

  runSchedule: sessionWrite('Run a reminder now without rescheduling its next occurrence.', { scheduleId: id },
    async (ctx, { sessionId, scheduleId }) => {
      await owned(ctx, sessionId, scheduleId)
      const result = await ctx.dispatch('schedule/run', { request: { id: scheduleId } })
      return outcome(result, sessionId, scheduleId)
    }),

  scheduleHistory: sessionRead('Read deliveries to this conversation, newest first. Use nextBefore as before.', {
    scheduleId: id, limit: z.number().int().min(1).max(100).optional(), before: id.optional(),
  }, async (ctx, { sessionId, scheduleId, before, limit }) => {
    await owned(ctx, sessionId, scheduleId)
    const request = { id: scheduleId, limit: limit ?? 20, ...(before && { before }) }
    const page = obj(await ctx.g.invoke({ namespace: 'schedule', method: 'history', args: { request }, signal: ctx.signal }))
    if (page.id !== scheduleId || !Array.isArray(page.records)) throw new Error('SCHEDULE_HISTORY_UNAVAILABLE')
    const records = page.records.filter(record => obj(record).targetSessionId === sessionId).map(record => delivery.parse(record))
    return { id: scheduleId, records, nextBefore: page.nextBefore ?? null,
      earlierRecordsUnavailable: page.earlierRecordsUnavailable, earlierRecordsPruned: page.earlierRecordsPruned }
  }),
}
