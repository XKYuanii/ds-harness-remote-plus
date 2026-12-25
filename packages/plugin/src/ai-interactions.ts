import { z } from 'zod'
import { id, obj, sessionRead, sessionWrite, type ActionContext } from './ai-action.js'
import { uuidV7 } from './ids.js'
import { first, historyRecords } from './remote-session-tools.js'

// Only these operations need a short-lived owner peer with interactions: 'answer'.
// The same peer must both receive the live event and send its individual result.
export const interactionPeerOps = new Set(['interactions', 'answerQuestion', 'decideApproval'])

const ancestors = z.array(id).optional().describe('Intermediate child IDs from the root down, excluding the target child.')
const child = { childSessionId: id, ancestors }
const image = z.strictObject({
  type: z.literal('image'),
  name: id.optional(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
  data: z.string().min(1).refine(data => Buffer.from(data, 'base64').toString('base64') === data),
})
const answers = z.array(z.strictObject({
  id, selected: z.array(z.string()), custom: z.string().optional(),
})).min(1)
type Answers = z.infer<typeof answers>
type Row = Record<string, unknown>
const rows = (v: unknown) => Array.isArray(v) ? v.map(obj) : []
const projections = (v: Row) => obj(obj(v.projections).values)
const root = (sessionId: string) => ({ kind: 'session', sessionId })

async function snapshot(ctx: ActionContext, address: Row) {
  const value = await first(ctx.g, 'session/follow', { request: { address, maxMessages: 20 } }, ctx.signal)
  if (value.type !== 'snapshot') throw new Error('INVALID_SNAPSHOT')
  return value
}

// The installed Harness keeps child membership in each parent's projection.
// The native user controls themselves take only the child ID, so validate
// every link from the workspace-owned root, including nested children.
async function resolveAddress(ctx: ActionContext, sessionId: string, path: string[]) {
  let address: Row = root(sessionId)
  let parentSessionId = sessionId
  if (new Set([sessionId, ...path]).size !== path.length + 1) throw new Error('INVALID_SUBAGENT_PATH')
  for (const childSessionId of path) {
    const catalog = rows(projections(await snapshot(ctx, address)).subagentCatalog)
    const match = catalog.find(c => c.id === childSessionId)
    if (!match || !['continuable', 'one-shot', 'unknown'].includes(String(match.mode))) {
      throw new Error('SUBAGENT_NOT_IN_SESSION')
    }
    address = { kind: 'subagent', parentSessionId, childSessionId, mode: match.mode }
    parentSessionId = childSessionId
  }
  return address
}

const childAddress = (ctx: ActionContext, args: { sessionId: string; ancestors?: string[]; childSessionId: string }) =>
  resolveAddress(ctx, args.sessionId, [...(args.ancestors ?? []), args.childSessionId])

async function continued(ctx: ActionContext, sessionId: string) {
  const view = obj(projections(await snapshot(ctx, root(sessionId))).userQuestions)
  return rows(view.active).filter(q => q.state === 'continued').map(q => ({
    callId: q.callId, questions: rows(q.questions), state: 'continued' as const,
  }))
}

function checkAnswers(questions: Row[], reply: Answers) {
  const ids = new Set(reply.map(a => a.id))
  if (reply.length !== ids.size || questions.length !== ids.size ||
    questions.some(q => typeof q.id !== 'string' || !ids.has(q.id) || obj(q.intent).kind === 'approval')) {
    throw new Error('INVALID_ANSWERS')
  }
}

interface Interaction {
  eventId: string
  kind: 'approval' | 'question'
  toolName?: string
  reason?: string
  callId?: string
  questions?: Row[]
  timedCallId?: string
}

function live(frame: Row, sessionId: string): Interaction | undefined {
  if (frame.type !== 'waterfall' || frame.agentId !== sessionId || typeof frame.eventId !== 'string') return
  const request = obj(frame.request)
  if (frame.event === 'approval/request') {
    const { toolName, reason, callId } = request
    return { kind: 'approval', eventId: frame.eventId,
      ...(typeof toolName === 'string' && { toolName }),
      ...(typeof reason === 'string' && { reason }),
      ...(typeof callId === 'string' && { callId }) }
  }
  if (frame.event !== 'user-questions/request') return
  const questions = rows(request.questions)
  const wait = obj(request.wait)
  const approval = questions.some(q => obj(q.intent).kind === 'approval')
  return { eventId: frame.eventId, kind: approval ? 'approval' : 'question', questions,
    ...(wait.timed === true && typeof wait.callId === 'string' && { timedCallId: wait.callId }) }
}

// $events sends ready and replays still-pending waterfalls to each new owner.
// There is no "end of snapshot" marker. Subscribe only for this call, never
// settle other requests, never persist the stream's private clientId.
async function withEvents<T>(ctx: ActionContext, sessionId: string, eventId: string | undefined,
  consume: (clientId: string, events: Interaction[]) => Promise<T>) {
  const stop = new AbortController()
  const active = AbortSignal.any([ctx.signal, stop.signal])
  const events = new Map<string, Interaction>()
  let clientId = ''
  let timer = setTimeout(() => stop.abort(), 8000)
  try {
    const source = await ctx.g.open('$events', { args: {} }, active)
    for await (const item of source) {
      ctx.signal.throwIfAborted()
      const frame = obj(item)
      if (!clientId) {
        if (frame.type !== 'ready' || typeof frame.clientId !== 'string') throw new Error('INVALID_EVENT_STREAM')
        clientId = frame.clientId
        clearTimeout(timer)
        timer = setTimeout(() => stop.abort(), eventId ? 2000 : 500)
        continue
      }
      if (frame.type === 'cancel' && typeof frame.eventId === 'string') events.delete(frame.eventId)
      const entry = live(frame, sessionId)
      if (!entry) continue
      if (eventId === entry.eventId) {
        clearTimeout(timer)
        // Keep this exact stream open until its result has been dispatched.
        return await consume(clientId, [entry])
      }
      if (!eventId) events.set(entry.eventId, entry)
    }
  } catch (error) {
    ctx.signal.throwIfAborted()
    if (!stop.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
    stop.abort()
  }
  ctx.signal.throwIfAborted()
  if (!clientId) throw new Error('EVENT_STREAM_UNAVAILABLE')
  if (eventId) throw new Error('INTERACTION_NOT_PENDING')
  return consume(clientId, [...events.values()])
}

async function withClaim<T>(ctx: ActionContext, agentId: string, callId: string | undefined, send: () => Promise<T>) {
  if (!callId) return send()
  const stop = new AbortController()
  const active = AbortSignal.any([ctx.signal, stop.signal])
  try {
    const source = await ctx.g.open('userQuestions/attachWait', { args: { agentId, callId } }, active)
    for await (const frame of source) {
      const ms = obj(frame).remainingMs
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) break
      return await send()
    }
    throw new Error('INTERACTION_NOT_PENDING')
  } finally { stop.abort() }
}

function approvalResult(event: Interaction, choice: 'allowed-once' | 'rejected') {
  if (event.kind !== 'approval') throw new Error('INTERACTION_TYPE_MISMATCH')
  if (!event.questions) return choice
  const q = event.questions[0]
  const intent = obj(q?.intent)
  const label = choice === 'allowed-once' ? intent.approve : intent.reject
  if (event.questions.length !== 1 || typeof q?.id !== 'string' || typeof label !== 'string' ||
    !rows(q.options).some(o => o.label === label)) throw new Error('INVALID_APPROVAL')
  return { answers: [{ id: q.id, selected: [label] }] }
}

export const interactionActions = {
  subagents: sessionRead('List direct child agents under this session or an ancestor path.', { ancestors },
    async (ctx, args) => {
      const address = await resolveAddress(ctx, args.sessionId, args.ancestors ?? [])
      const catalog = projections(await snapshot(ctx, address)).subagentCatalog
      if (!Array.isArray(catalog)) throw new Error('SUBAGENT_CATALOG_UNAVAILABLE')
      return { subagents: rows(catalog).map(({ id: childSessionId, label, name, mode, createdAt }) =>
        ({ childSessionId, name, label, mode, createdAt })) }
    }),
  readSubagent: sessionRead('Page through visible child agent messages and read current activity and model.',
    { ...child, cursor: z.string().regex(/^\d{1,16}:\d{1,16}$/).optional() },
    async (ctx, args) => {
      const address = await childAddress(ctx, args)
      const value = await snapshot(ctx, address)
      const view = projections(value)
      let page = value
      if (args.cursor) {
        const [throughSeq, beforeSeq] = args.cursor.split(':').map(Number)
        if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq) || throughSeq < beforeSeq) {
          throw new Error('INVALID_CURSOR')
        }
        page = obj(await ctx.g.invoke({ namespace: 'session', method: 'page', signal: ctx.signal,
          args: { request: { address, throughSeq, beforeSeq, maxMessages: 20 } } }))
      }
      const records = historyRecords(page)
      const messages = records.flatMap(item => {
        const event = obj(item.event)
        const data = obj(event.data)
        const role = event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : null
        if (!role) return []
        if (role === 'user' && !['user', 'agent-message'].includes(String(obj(data.source).kind))) return []
        const content = role === 'user' ? data.content : obj(data.message).content
        const parts = rows(content)
        const text = typeof content === 'string' ? content : parts.map(p =>
          p.type === 'text' && typeof p.text === 'string' ? p.text : '').join('')
        const attachments = parts.filter(p => p.type === 'image' || p.type === 'file').map(p => ({ type: p.type }))
        const requestId = obj(data.source).rpcId
        return text || attachments.length ? [{ role, seq: event.seq, text, attachments,
          ...(typeof requestId === 'string' && { requestId }) }] : []
      })
      const through = args.cursor?.split(':')[0] ?? value.cursor
      const before = Number(obj(records[0]?.event).seq)
      return { childSessionId: args.childSessionId, messages,
        nextCursor: page.hasMore && before > 0 ? String(through) + ':' + before : null,
        timing: view.subagentTiming, model: view.modelSelection }
    }),
  interruptSubagent: sessionWrite('Ask DSH to interrupt the specified child agent.', child,
    async (ctx, args) => {
      await childAddress(ctx, args)
      const result = await ctx.dispatch('subagents/interruptByUser', { childSessionId: args.childSessionId })
      if (obj(result).accepted !== true) throw new Error('INTERRUPT_UNCONFIRMED')
      return { childSessionId: args.childSessionId, accepted: true }
    }),
  selectSubagentModel: sessionWrite('Choose a child agent model and optional reasoning effort.',
    { ...child, provider: id, model: id, reasoningEffort: id.optional() }, async (ctx, args) => {
      await childAddress(ctx, args)
      const { childSessionId, provider, model, reasoningEffort } = args
      return ctx.dispatch('subagents/selectModelByUser', {
        request: { childSessionId, provider, model, ...(reasoningEffort && { reasoningEffort }) },
      })
    }),
  sendSubagent: sessionWrite('Send text or images to a child agent as queue or steer.',
    { ...child, mode: z.enum(['queue', 'steer']), text: z.string().optional(), attachments: z.array(image).optional() },
    async (ctx, args) => {
      if (!args.text?.trim() && !args.attachments?.length) throw new Error('INVALID_REQUEST')
      await childAddress(ctx, args)
      const requestId = uuidV7()
      const content = [
        ...(args.text ? [{ type: 'text', text: args.text }] : []),
        ...(args.attachments ?? []).map(({ name, mimeType, data }) => ({ type: 'image', name, mediaType: mimeType, data })),
      ]
      const value = await ctx.dispatch('subagents/prompt', {
        request: { childSessionId: args.childSessionId, requestId, delivery: args.mode, content },
      })
      const messageId = obj(value).messageId
      if (typeof messageId !== 'string' || !messageId) throw new Error('SEND_UNCONFIRMED')
      return { requestId, messageId }
    }),
  interactions: sessionRead('List live questions and approvals by eventId plus continued questions by callId.', {},
    async (ctx, args) => {
      const later = await continued(ctx, args.sessionId)
      return withEvents(ctx, args.sessionId, undefined, async (_client, events) => ({ events, continued: later }))
    }),
  answerQuestion: sessionWrite('Answer a live question by eventId or a continued question by callId.',
    { eventId: id.optional(), callId: id.optional(), answers }, async (ctx, args) => {
      const { sessionId, eventId, callId, answers: reply } = args
      if (!!eventId === !!callId) throw new Error('INVALID_INTERACTION_ID')
      const answer = { answers: reply }
      if (callId) {
        const question = (await continued(ctx, sessionId)).find(q => q.callId === callId)
        if (!question) throw new Error('INTERACTION_NOT_PENDING')
        checkAnswers(question.questions, reply)
        const ok = await ctx.dispatch('userQuestions/answer', { agentId: sessionId, callId, answer })
        if (ok !== true) throw new Error('INTERACTION_NOT_PENDING')
        return { callId, queued: true }
      }
      return withEvents(ctx, sessionId, eventId, async (clientId, [event]) => {
        if (event.kind !== 'question' || !event.questions) throw new Error('INTERACTION_TYPE_MISMATCH')
        checkAnswers(event.questions, reply)
        await withClaim(ctx, sessionId, event.timedCallId, () =>
          ctx.dispatch('$events/result', { clientId, eventId, outcome: { kind: 'result', value: answer } }))
        return { eventId }
      })
    }),
  decideApproval: sessionWrite('Respond once to one pending native approval by eventId.',
    { eventId: id, outcome: z.enum(['allowed-once', 'rejected']) }, async (ctx, args) =>
      withEvents(ctx, args.sessionId, args.eventId, async (clientId, [event]) => {
        const value = approvalResult(event, args.outcome)
        await ctx.dispatch('$events/result', { clientId, eventId: args.eventId, outcome: { kind: 'result', value } })
        return { eventId: args.eventId, outcome: args.outcome }
      })),
}
