import { z } from 'zod'
import { id, obj, sessionRead, sessionWrite } from './ai-action.js'
import { first } from './remote-session-tools.js'
import { uuidV7 } from './ids.js'

const itemId = id.describe('Exact pending item ID from queue, not a position or request ID.')
const mutation = z.enum(['edit', 'remove', 'steer'])
const goalRef = { goalId: id, revision: z.number().int().positive() }
const rounds = z.number().int().positive().optional()
const objective = z.string().refine(s => !!s.trim())
const queueKinds = new Set(['user', 'schedule', 'user-question-reply'])

function acknowledged(result: unknown) {
  if (obj(result).accepted !== true) throw new Error('NOT_CONFIRMED')
  return { accepted: true }
}

export const controlActions = {
  retry: sessionWrite('Use the native retry button on a failed generation, with no added user text.', {},
    async ({ dispatch }, { sessionId }) => {
      const requestId = uuidV7()
      acknowledged(await dispatch('session/prompt', { request: { sessionId, requestId, mode: 'queue', content: [] } }))
      return { requestId }
    }),

  jobs: sessionRead('List background jobs visible from this conversation.', {}, async ({ g, signal }, { sessionId }) => {
    const frame = await first(g, 'job/list', { request: { sessionId } }, signal)
    if (frame.type !== 'rows' || !Array.isArray(frame.jobs)) throw new Error('INVALID_JOB_SNAPSHOT')
    return { jobs: frame.jobs }
  }),

  stopJob: sessionWrite('Stop a specified DSH background job, independently of stopping a turn.', { jobId: id },
    async ({ dispatch }, { sessionId, jobId }) => {
      const { outcome } = obj(await dispatch('job/kill', { request: { sessionId, jobId } }))
      if (outcome !== 'requested' && outcome !== 'already-finished') throw new Error('NOT_CONFIRMED')
      return { jobId, outcome }
    }),

  jobOutput: sessionRead('Read available job output. Pass next as from for another page.', {
    jobId: id, from: z.number().int().nonnegative().optional(),
  }, async ({ g, signal }, { sessionId, jobId, from }) => {
    const reader = new AbortController()
    const active = AbortSignal.any([reader.signal, signal])
    const chunks: unknown[] = []
    let next = from ?? 0, lossy = false
    let total = 0, status: unknown
    try {
      const stream = await g.open('job/follow', { args: { request: { sessionId, jobId, ...(from !== undefined && { from }) } } }, active)
      let opened = false
      for await (const item of stream) {
        active.throwIfAborted()
        const frame = obj(item)
        if (frame.type === 'opened') {
          const job = obj(frame.job)
          if (job.id !== jobId || !Number.isSafeInteger(frame.from)) throw new Error('INVALID_JOB_SNAPSHOT')
          next = Number(frame.from)
          total = Number(obj(job.output).total)
          if (!Number.isSafeInteger(total)) throw new Error('INVALID_JOB_SNAPSHOT')
          status = job.status
          opened = true
        } else if (frame.type === 'output' && opened && Array.isArray(frame.chunks) && Number.isSafeInteger(frame.next)) {
          chunks.push(...frame.chunks)
          next = Number(frame.next)
          lossy ||= frame.lossy === true
          // Each frame is bounded by the host. One complete frame per page.
          break
        } else if (opened && frame.type === 'status') {
          status = obj(frame.job).status
          break
        } else throw new Error('INVALID_JOB_SNAPSHOT')
        if (next >= total) break
      }
      if (!opened) throw new Error('INVALID_JOB_SNAPSHOT')
      return { jobId, status, chunks, next, hasMore: next < total, lossy }
    } finally { reader.abort() }
  }),
  stop: sessionWrite('Stop the current turn using DSH Cancel. Pending messages stay in the inbox.', {},
    async ({ dispatch }, { sessionId }) => acknowledged(await dispatch('session/cancel', { request: { sessionId } }))),

  queue: sessionRead('List pending messages in display order, with item IDs, text and attachment metadata.', {},
    async ({ g, signal, row }, { sessionId }) => {
      const snapshot = obj(await g.invoke({ namespace: 'session', method: 'projections', args: { request: { sessionId } }, signal }))
      if (!snapshot.values || snapshot.kind === 'migration-required') throw new Error('INVALID_SNAPSHOT')
      const inbox = obj(obj(snapshot.values).inbox)
      const items = []
      for (const lane of ['next-turn', 'next-step'] as const) {
        const messages = inbox[lane]
        if (!Array.isArray(messages)) continue
        for (const message of messages.map(obj)) {
          const source = obj(message.source)
          if (typeof message.id !== 'string' || typeof source.kind !== 'string' || !queueKinds.has(source.kind)) continue
          const parts = Array.isArray(message.content) ? message.content.map(obj) : []
          items.push({
            itemId: message.id, lane, kind: source.kind,
            ...(typeof source.rpcId === 'string' && { requestId: source.rpcId }),
            text: parts.filter(p => p.type === 'text').map(p => p.text).join(''),
            attachments: parts.filter(p => p.type === 'image' || p.type === 'file')
              .map(p => ({ type: p.type, name: p.name, mediaType: p.mediaType })),
          })
        }
      }
      return { executing: row.running, items }
    }),

  updateQueue: sessionWrite('Edit (replace with text), remove, or move a queued item into the running turn (steer).',
    { itemId, action: mutation, text: z.string().optional() }, async ({ dispatch }, args) => {
      if (args.action === 'edit' ? !args.text?.trim() : args.text !== undefined) throw new Error('INVALID_QUEUE_EDIT')
      const action = args.action === 'edit'
        ? { kind: 'edit', content: [{ type: 'text', text: args.text }] } : { kind: args.action }
      return acknowledged(await dispatch('session/updateQueue', {
        request: { sessionId: args.sessionId, itemId: args.itemId, action },
      }))
    }),

  goal: sessionRead('Get the native session goal, including ID, revision, phase and round budget.', {},
    async ({ g, signal }, { sessionId }) => ({ goal: await g.invoke({
      namespace: 'goals', method: 'get', args: { agentId: sessionId }, signal,
    }) ?? null })),

  createGoal: sessionWrite('Set a native DSH goal and optionally specify the total number of goal rounds.',
    { objective, maxGoalRounds: rounds }, async ({ dispatch }, { sessionId, objective, maxGoalRounds }) =>
      dispatch('goals/create', { agentId: sessionId, request: { objective, maxGoalRounds } })),

  editGoal: sessionWrite('Edit the objective and/or total round budget for the specified goal revision.',
    { ...goalRef, objective: objective.optional(), maxGoalRounds: rounds },
    async ({ dispatch }, { sessionId, goalId, revision, objective, maxGoalRounds }) => {
      if (objective === undefined && maxGoalRounds === undefined) throw new Error('INVALID_GOAL_EDIT')
      const updated = await dispatch('goals/edit', { agentId: sessionId, ref: { id: goalId, revision }, request: { objective, maxGoalRounds } })
      return goalResult(updated)
    }),

  updateGoal: sessionWrite('Pause or resume automatic goal rounds, complete or clear a goal. Does not freeze the current turn.',
    { ...goalRef, action: z.enum(['pause', 'resume', 'complete', 'clear']) },
    async ({ dispatch }, { sessionId, goalId, revision, action }) => goalResult(await dispatch(
      'goals/' + action, { agentId: sessionId, ref: { id: goalId, revision } }))),

  commands: sessionRead('List native slash commands for this session.', {},
    async ({ g, signal }, { sessionId }) => ({
      commands: await g.invoke({ namespace: 'commands', method: 'list', args: { agentId: sessionId }, signal }),
    })),
  command: sessionWrite('Run a native DSH slash command as written, without a model message.',
    { line: z.string().regex(/^\/\S/) }, async ({ dispatch }, { sessionId, line }) => {
      const response = obj(await dispatch('commands/execute', { agentId: sessionId, line, submittedAttachments: [] }))
      if (!response.result) throw new Error('COMMAND_NOT_FOUND')
      const result = obj(response.result)
      return { kind: result.kind, text: result.text }
    }),
  skills: sessionRead('List available user-invocable skills in this session.', {},
    async ({ g, signal }, { sessionId }) => {
      const result = obj(await g.invoke({ namespace: 'skills', method: 'list', args: { request: { sessionId } }, signal }))
      return { skills: Array.isArray(result.skills) ? result.skills.map(obj).map(({ name, description, modelInvocable }) =>
        ({ name, description, modelInvocable })) : [] }
    }),
}

function goalResult(value: unknown) {
  const { id, revision, phase } = obj(value)
  return { id, revision, phase }
}
