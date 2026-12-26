import { createHash } from 'node:crypto'
import { z } from 'zod'
import { uuidV7 } from './ids.js'
import { id, obj, operationId, type Action, type ActionContext } from './ai-action.js'
import { actions } from './ai-registry.js'
import { codexQueue, codexRead, codexSearch, codexSteer, type LocalCodex, readCodex, searchCodex } from './ai-codex.js'
import { interactionPeerOps } from './ai-interactions.js'
import { first, historyRecords, ObservedState, summary, workspaceRows, workspaceSessions, type SessionRow } from './remote-session-tools.js'
import type { RemoteTypertGatewayTarget as Gateway } from './typert-gateway-contract.js'

interface Access {
  codex?: LocalCodex
  hosts(signal: AbortSignal): Promise<{ hostId: string; name: string; platform?: string }[]>
  withGateway<T>(hostId: string, signal: AbortSignal, fn: (gateway: Gateway, active: AbortSignal) => Promise<T>,
    interactions?: 'answer' | 'none'): Promise<T>
}

const attachment = z.strictObject({
  type: z.enum(['image', 'file']),
  name: z.string().min(1).max(220).refine(name => !/[\\/:\x00-\x1f\x7f]/u.test(name) && name !== '.' && name !== '..'),
  mimeType: z.string().min(1).max(255),
  data: z.string().min(1).refine(data => Buffer.from(data, 'base64').toString('base64') === data),
}).refine(a => a.type === 'file' || ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(a.mimeType))

const host = { hostId: id }
const workspace = { ...host, workspaceId: id }
const target = { ...workspace, sessionId: id }
const cursor = z.string().max(80).optional()
const send = z.strictObject({
  op: z.literal('send'), ...target, operationId,
  mode: z.enum(['normal', 'queue', 'steer']).default('normal'),
  text: z.string().optional(), attachments: z.array(attachment).default([]),
}).refine(x => !!x.text?.trim() || x.attachments.length > 0)
const schema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('hosts') }),
  z.strictObject({ op: z.literal('workspaces'), ...host, cursor }),
  z.strictObject({ op: z.literal('sessions'), ...workspace, cursor }),
  z.strictObject({ op: z.literal('read'), ...target, cursor }),
  z.strictObject({ op: z.literal('status'), ...target }),
  z.strictObject({ op: z.literal('wait'), ...target, timeoutMs: z.number().int().min(0).max(60000).default(30000) }),
  z.strictObject({ op: z.literal('receipt'), ...host, operationId }),
  codexSearch, codexRead, codexQueue, codexSteer,
  send,
])
type Send = z.output<typeof send>
type Receipt = Pick<Send, 'operationId' | 'hostId'> & Partial<Pick<Send, 'workspaceId' | 'sessionId' | 'mode'>> & {
  op?: string
  requestId?: string
  threadId?: string
  turnId?: string
  queueId?: string
  result?: unknown
  createdSessionId?: string
  childSessionId?: string
  status: 'pending' | 'accepted' | 'busy' | 'rejected' | 'unknown'
  reason?: string
}
type Entry = { fingerprint: string; receipt: Receipt; pending: Promise<Receipt> }
function reason(error: unknown) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)) return error.message
  return undefined
}
const refused = new Set(['FEEDBACK_VERSION_CONFLICT', 'ASSISTANT_MESSAGE_NOT_FOUND', 'FEEDBACK_NOTE_BLANK',
  'FEEDBACK_NOTE_TOO_LARGE', 'SCHEDULE_CONFLICT', 'SCHEDULE_NOT_FOUND', 'SCHEDULE_EXECUTION_PENDING',
  'PERMISSION_SWITCH_FAILED', 'COMMAND_NOT_FOUND', 'INTERACTION_NOT_PENDING'])

function failure(code: string) {
  const safe = /^[a-zA-Z][a-zA-Z0-9_/-]{1,62}$/.test(code) ? code.toUpperCase().replace(/[-/]/g, '_') : 'HOST_REJECTED'
  return Object.assign(new Error(safe), { code: safe })
}
const address = (sessionId: string) => ({ kind: 'session', sessionId })

function listPage<T>(items: T[], cursor?: string) {
  if (cursor !== undefined && !/^\d{1,9}$/.test(cursor)) throw new Error('INVALID_CURSOR')
  const offset = Number(cursor ?? 0)
  return { items: items.slice(offset, offset + 100), nextCursor: items.length > offset + 100 ? String(offset + 100) : null }
}

async function current(g: Gateway, row: SessionRow, signal: AbortSignal) {
  const value = await first(g, 'session/follow', { request: { address: address(row.sessionId), maxMessages: 20 } }, signal)
  if (value.type !== 'snapshot') throw new Error('INVALID_SNAPSHOT')
  const observed = new ObservedState(row)
  observed.snapshot(value)
  return { status: observed.status, cursor: value.cursor, value }
}

function historyBounds(cursor: string): Record<string, number> {
  if (!/^\d{1,16}:\d{1,16}$/.test(cursor)) throw new Error('INVALID_CURSOR')
  const [throughSeq, beforeSeq] = cursor.split(':').map(Number)
  if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq) || beforeSeq! > throughSeq!) {
    throw new Error('INVALID_CURSOR')
  }
  return { throughSeq: throughSeq!, beforeSeq: beforeSeq! }
}

async function read(g: Gateway, row: SessionRow, signal: AbortSignal, cursor?: string) {
  const snapshot = await current(g, row, signal)
  let page = snapshot.value
  if (cursor !== undefined) {
    page = obj(await g.invoke({ namespace: 'session', method: 'page', signal,
      args: { request: { address: address(row.sessionId), ...historyBounds(cursor), maxMessages: 20 } } }))
  }
  return visibleHistory(page, snapshot.status, cursor?.split(':')[0] ?? snapshot.cursor)
}

function visibleHistory(page: Record<string, unknown>, status: unknown, through: unknown) {
  const records = historyRecords(page)
  const messages = []
  let budget = 2_000_000
  let before = 0
  let more = page.hasMore === true
  for (const item of records.reverse()) {
    const event = obj(item.event)
    const data = obj(event.data)
    // A native Retry has its own request ID but no prompt text. It still
    // delimits replies. Runtime context and reminders are not user turns.
    const retry = obj(data.source).kind === 'retry' && typeof obj(data.source).rpcId === 'string'
    const role = event.type === 'user/message' && (obj(data.source).kind === 'user' || retry)
      ? 'user' : event.type === 'assistant/message' ? 'assistant' : null
    if (role) {
      const content = role === 'user' ? data.content : obj(data.message).content
      const parts = Array.isArray(content) ? content.map(obj) : []
      const text = typeof content === 'string' ? content : parts.map(p => p.type === 'text' && typeof p.text === 'string' ? p.text : '').join('')
      const attachments = parts.filter(p => p.type === 'image' || p.type === 'file').map(p => ({ type: p.type }))
      if (text || attachments.length || retry) {
        if (budget <= 0 || (messages.length && text.length > budget)) { more = true; break }
        const requestId = obj(data.source).rpcId
        messages.unshift({ seq: event.seq, role, text: text.slice(0, budget), attachments, ...(retry && { kind: 'retry' }),
          ...(typeof requestId === 'string' && { requestId }), ...(text.length > budget && { truncated: true }) })
        budget -= text.length
      }
    }
    before = Number(event.seq)
  }
  return { status, messages, nextCursor: more && before > 0 ? String(through) + ':' + before : null }
}

async function wait(g: Gateway, row: SessionRow, signal: AbortSignal, ms: number) {
  if (!ms) return { status: (await current(g, row, signal)).status, timedOut: false }
  const stop = new AbortController()
  const active = AbortSignal.any([signal, stop.signal])
  const observed = new ObservedState(row)
  const timer = setTimeout(() => stop.abort(), ms)
  try {
    const stream = await g.open('session/follow', { args: { request: { address: address(row.sessionId), maxMessages: 20 } } }, active)
    let firstFrame = true
    for await (const frame of stream) {
      active.throwIfAborted()
      if (firstFrame && obj(frame).type !== 'snapshot') throw new Error('INVALID_SNAPSHOT')
      if (firstFrame) observed.snapshot(obj(frame))
      else observed.frame(obj(frame))
      firstFrame = false
      if (observed.status !== 'running') {
        stop.abort()
        return { status: observed.status, timedOut: false }
      }
    }
    throw new Error('SESSION_STREAM_CLOSED')
  } catch (error) {
    signal.throwIfAborted()
    if (stop.signal.aborted) return { status: observed.status, timedOut: true }
    throw error
  } finally {
    clearTimeout(timer)
    stop.abort()
  }
}

// Only explicit attachment bytes are used. A path or @mention inside text stays literal.
async function prepare(g: Gateway, args: Send, signal: AbortSignal) {
  const content: object[] = []
  if (args.text !== undefined && args.text !== '') content.push({ type: 'text', text: args.text })
  for (const item of args.attachments) {
    signal.throwIfAborted()
    const { data, name } = item
    if (item.type === 'image') {
      content.push({ type: 'image', name, mediaType: item.mimeType, data })
    } else {
      const result = await g.dispatch('fileUploads/upload', { args: { agentId: args.sessionId, request: { data, name } } }, signal)
      const receiptId = result.ok && obj(result.value).receiptId
      if (typeof receiptId !== 'string' || !receiptId) throw new Error('UPLOAD_FAILED')
      content.push({ type: 'file', receiptId })
    }
  }
  return content
}

export class AiBridge {
  private readonly operations = new Map<string, Entry>()
  constructor(private readonly access: Access) {}

  async call(input: unknown, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const { op, ...fields } = obj(input)
    if (typeof op === 'string' && Object.hasOwn(actions, op)) return this.control(op, actions[op]!, fields, signal)
    const parsed = schema.safeParse(input)
    if (!parsed.success) throw new Error('INVALID_REQUEST')
    const args = parsed.data
    if (args.op === 'hosts') {
      const local = { hostId: 'local', name: 'Local', platform: process.platform }
      try { return { hosts: [local, ...await this.access.hosts(signal)] } }
      catch {
        signal.throwIfAborted()
        return { hosts: [local], remoteUnavailable: true }
      }
    }
    if (args.op === 'receipt') {
      const entry = this.operations.get(args.operationId)
      if (!entry || entry.receipt.hostId !== args.hostId) return { operationId: args.operationId, status: 'unknown' }
      return { ...entry.receipt }
    }
    if (args.op === 'send') return this.submit(args, signal)
    if (args.op === 'codexSearch' || args.op === 'codexRead' || args.op === 'codexQueue' || args.op === 'codexSteer') {
      const call = this.access.codex
      if (!call) throw failure('CODEX_UNAVAILABLE')
      if (args.op === 'codexSearch') return searchCodex(call, args)
      if (args.op === 'codexRead') {
        const bounds = args.cursor === undefined ? {} : historyBounds(args.cursor)
        const { page, status, activeTurnId } = await readCodex(call, signal, args.threadId, bounds)
        return { threadId: args.threadId, ...(activeTurnId && { activeTurnId }),
          ...visibleHistory(page, status, bounds.throughSeq ?? page.cursor) }
      }
      return this.submitCodex(call, args, signal)
    }
    return this.access.withGateway(args.hostId, signal, async (g, active): Promise<unknown> => {
      if (args.op === 'workspaces') {
        const { items, nextCursor } = listPage(await workspaceRows(g, active), args.cursor)
        return { workspaces: items.map(({ workspaceId, title, path }) => ({ workspaceId, title, path })), nextCursor }
      }
      const rows = await workspaceSessions(g, args.workspaceId, active)
      if (args.op === 'sessions') {
        const { items, nextCursor } = listPage(rows.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId)), args.cursor)
        return { sessions: items.map(summary), nextCursor }
      }
      const row = rows.find(r => r.sessionId === args.sessionId)
      if (!row) throw new Error('SESSION_NOT_IN_WORKSPACE')
      switch (args.op) {
        case 'read': return read(g, row, active, args.cursor)
        case 'wait': return wait(g, row, active, args.timeoutMs)
        case 'status': return { status: (await current(g, row, active)).status }
      }
    })
  }

  private async control(op: string, action: Action, fields: Record<string, unknown>, signal: AbortSignal) {
    const parsed = action.schema.safeParse(fields)
    if (!parsed.success) throw new Error('INVALID_REQUEST')
    const args = parsed.data
    const { hostId, workspaceId, sessionId, operationId } = args as Record<string, string>
    const execute = (receipt?: Receipt) => this.access.withGateway(hostId, signal, async (g, active) => {
      const ctx: ActionContext = { g, signal: active }
      if (action.scope === 'workspace') {
        if (!(await workspaceRows(g, active)).some(w => w.workspaceId === workspaceId)) throw new Error('WORKSPACE_NOT_FOUND')
      } else if (action.scope === 'session') {
        ctx.row = (await workspaceSessions(g, workspaceId, active)).find(r => r.sessionId === sessionId)
        if (!ctx.row) throw new Error('SESSION_NOT_IN_WORKSPACE')
      }
      if (receipt) {
        ctx.dispatch = async (endpoint, params) => {
          // A lost acknowledgement is not a negative acknowledgement. Reserve
          // this ID before dispatch and never replay a possibly delivered write.
          active.throwIfAborted()
          if (receipt.status !== 'pending') throw new Error('OPERATION_CONFLICT')
          receipt.status = 'unknown'
          const response = await g.dispatch(endpoint, { args: params }, active)
          if (!response.ok) {
            const { code, details } = response.error
            // These errors mean that the host has already made a change, or
            // cannot confirm whether the change was durably persisted.
            if (code === 'session/workspace-attach-failed') {
              const created = id.safeParse(obj(details).sessionId)
              if (created.success) receipt.createdSessionId = created.data
            } else if (code === 'subagent/model-selection-unconfirmed') {
              const child = id.safeParse(obj(details).childSessionId)
              if (child.success) receipt.childSessionId = child.data
            } else receipt.status = 'rejected'
            throw failure(code)
          }
          return response.value
        }
      }
      const result = await action.run(ctx, args)
      if (receipt) {
        receipt.status = 'accepted'
        receipt.result = result
      }
      return result
    }, interactionPeerOps.has(op) ? 'answer' : 'none')
    if (!action.write) {
      try { return await execute() }
      catch (error) {
        if (reason(error)) throw failure(reason(error)!)
        throw error
      }
    }
    const receipt: Receipt = { op, hostId, operationId, status: 'pending',
      ...(workspaceId && { workspaceId }), ...(sessionId && { sessionId }) }
    return this.once({ op, ...args }, receipt, async () => {
      try { await execute(receipt) }
      catch (error) {
        if (receipt.status === 'accepted') return
        receipt.reason = reason(error)
        if (receipt.status === 'pending' || refused.has(receipt.reason ?? '')) receipt.status = 'rejected'
      }
    })
  }

  private async once(args: object, receipt: Receipt, execute: () => Promise<void>): Promise<Receipt> {
    const { operationId } = receipt
    const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex')
    const old = this.operations.get(operationId)
    if (old) {
      if (old.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT')
      return old.pending
    }
    const entry: Entry = { fingerprint, receipt, pending: Promise.resolve().then(execute).then(() => {
      const reply = { ...receipt }
      // Only the original caller needs the native result. Keep the receipt
      // queryable without retaining command output, questions or message data.
      if (receipt.op && receipt.result !== undefined) {
        const created = obj(receipt.result)
        if (typeof created.requestId === 'string') receipt.requestId = reply.requestId = created.requestId
        if (typeof created.sessionId === 'string') receipt.result = { sessionId: created.sessionId }
        else delete receipt.result
        entry.pending = Promise.resolve({ ...receipt })
      }
      return reply
    }) }
    this.operations.set(operationId, entry)
    return entry.pending
  }

  private submitCodex(call: LocalCodex, args: z.output<typeof codexQueue | typeof codexSteer>, signal: AbortSignal): Promise<Receipt> {
    const { op, hostId, operationId, threadId, text } = args
    const receipt: Receipt = { op, hostId, operationId, threadId, status: 'pending',
      ...(op === 'codexQueue' && { requestId: uuidV7() }) }
    return this.once(args, receipt, async () => {
      try {
        signal.throwIfAborted()
        receipt.status = 'unknown'
        const input = [{ type: 'text', text }]
        if (args.op === 'codexSteer') {
          const { expectedTurnId } = args
          const result = obj(await call({ method: 'dsh/desktopSteer', params: { threadId, input, expectedTurnId } }))
            if (result.turnId === expectedTurnId && result.queued !== true) {
            receipt.turnId = expectedTurnId
            receipt.status = 'accepted'
          } else receipt.reason = 'CODEX_STEER_UNCONFIRMED'
          return
        }
        const result = obj(await call({ method: 'dsh/desktopQueue', params: {
          threadId, input, clientUserMessageId: receipt.requestId,
        } }))
        if (result.queued === true && id.safeParse(result.queueId).success) {
          receipt.queueId = result.queueId as string
          receipt.status = 'accepted'
        }
      } catch (error) {
        const code = obj(error).code
        if (typeof code === 'string' && /^CODEX_[A-Z0-9_]{1,56}$/.test(code)) receipt.reason = code
        // A connection lost after submitting can report CODEX_UNAVAILABLE.
        // Without a definite refusal keep unknown, never submit a second time.
        if (receipt.status === 'pending' || code === 'CODEX_THREAD_NOT_ALLOWED' || code === 'CODEX_PATH_NOT_ALLOWED'
          || code === 'CODEX_DESKTOP_REQUIRED' || code === 'CODEX_DESKTOP_CHECK_BUSY'
          || (op === 'codexSteer' && (code === 'CODEX_STEER_UNAVAILABLE' || code === 'CODEX_TURN_CHANGED' || code === 'CODEX_TURN_OWNED'))
          || code === 'METHOD_NOT_ALLOWED') receipt.status = 'rejected'
        if (op === 'codexSteer' && receipt.status === 'unknown') receipt.reason = 'CODEX_STEER_UNCONFIRMED'
      }
    })
  }

  private async submit(args: Send, signal: AbortSignal): Promise<Receipt> {
    const { operationId, hostId, workspaceId, sessionId, mode } = args
    const receipt: Receipt = { operationId, hostId, workspaceId, sessionId, mode, requestId: uuidV7(), status: 'pending' }
    let dispatched = false
    return this.once(args, receipt, () => this.access.withGateway(hostId, signal, async (g, active) => {
      const row = (await workspaceSessions(g, workspaceId, active)).find(r => r.sessionId === sessionId)
      if (!row) throw new Error('SESSION_NOT_IN_WORKSPACE')
      const isBusy = async () => {
        const { status } = await current(g, row, active)
        return status !== 'idle' && status !== 'failed'
      }
      // A normal send must never stage files in an already busy session.
      const uploads = args.attachments.some(part => part.type === 'file')
      if (mode === 'normal' && uploads && await isBusy()) {
        receipt.status = 'busy'
        return
      }
      const content = await prepare(g, args, active)
      // Check again after uploads. The native prompt API has no atomic idle-only mode.
      const busy = mode !== 'queue' && await isBusy()
      if (mode === 'normal' && busy) {
        receipt.status = 'busy'
        return
      }
      const request = { sessionId, requestId: receipt.requestId, mode: mode === 'steer' && busy ? 'steer' : 'queue', content }
      active.throwIfAborted()
      dispatched = true
      const result = await g.dispatch('session/prompt', { args: { request } }, active)
      receipt.status = !result.ok ? 'rejected' : obj(result.value).accepted === true ? 'accepted' : 'unknown'
    }).catch(error => {
      if (receipt.status !== 'pending') return
      receipt.status = dispatched ? 'unknown' : 'rejected'
      if (error instanceof Error && ['SESSION_NOT_IN_WORKSPACE', 'WORKSPACE_NOT_FOUND', 'UPLOAD_FAILED'].includes(error.message)) {
        receipt.reason = error.message
      }
    }))
  }
}
