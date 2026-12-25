import { createHash } from 'node:crypto'
import { z } from 'zod'
import { uuidV7 } from './ids.js'
import { first, historyRecords, ObservedState, summary, workspaceRows, workspaceSessions, type SessionRow } from './remote-session-tools.js'
import type { RemoteTypertGatewayTarget as Gateway } from './typert-gateway-contract.js'

interface Access {
  hosts(signal: AbortSignal): Promise<{ hostId: string; name: string; platform?: string }[]>
  withGateway<T>(hostId: string, signal: AbortSignal, fn: (gateway: Gateway, active: AbortSignal) => Promise<T>): Promise<T>
}

const id = z.string().min(1).max(256)
const operationId = z.string().regex(/^[0-9a-f]{32}$/)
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
  send,
])
type Send = z.output<typeof send>
type Receipt = Pick<Send, 'operationId' | 'hostId' | 'workspaceId' | 'sessionId' | 'mode'> & {
  requestId: string
  status: 'pending' | 'accepted' | 'busy' | 'rejected' | 'unknown'
  reason?: string
}
type Entry = { fingerprint: string; receipt: Receipt; pending: Promise<Receipt> }
const obj = (x: unknown): Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : {}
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

async function read(g: Gateway, row: SessionRow, signal: AbortSignal, cursor?: string) {
  const snapshot = await current(g, row, signal)
  let page = snapshot.value
  if (cursor !== undefined) {
    if (!/^\d{1,16}:\d{1,16}$/.test(cursor)) throw new Error('INVALID_CURSOR')
    const [throughSeq, beforeSeq] = cursor.split(':').map(Number)
    if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq) || beforeSeq! > throughSeq!) {
      throw new Error('INVALID_CURSOR')
    }
    page = obj(await g.invoke({ namespace: 'session', method: 'page', signal,
      args: { request: { address: address(row.sessionId), throughSeq, beforeSeq, maxMessages: 20 } } }))
  }
  const records = historyRecords(page)
  const messages = []
  let budget = 2_000_000
  let before = 0
  let more = page.hasMore === true
  for (const item of records.reverse()) {
    const event = obj(item.event)
    const data = obj(event.data)
    // DSH also stores runtime-context, reminders and retries as user/message.
    const role = event.type === 'user/message' && obj(data.source).kind === 'user'
      ? 'user' : event.type === 'assistant/message' ? 'assistant' : null
    if (role) {
      const content = role === 'user' ? data.content : obj(data.message).content
      const parts = Array.isArray(content) ? content.map(obj) : []
      const text = typeof content === 'string' ? content : parts.map(p => p.type === 'text' && typeof p.text === 'string' ? p.text : '').join('')
      const attachments = parts.filter(p => p.type === 'image' || p.type === 'file').map(p => ({ type: p.type }))
      if (text || attachments.length) {
        if (budget <= 0 || (messages.length && text.length > budget)) { more = true; break }
        const requestId = obj(data.source).rpcId
        messages.unshift({ seq: event.seq, role, text: text.slice(0, budget), attachments,
          ...(typeof requestId === 'string' && { requestId }), ...(text.length > budget && { truncated: true }) })
        budget -= text.length
      }
    }
    before = Number(event.seq)
  }
  const through = cursor?.split(':')[0] ?? snapshot.cursor
  return { status: snapshot.status, messages, nextCursor: more && before > 0 ? String(through) + ':' + before : null }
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

  private async submit(args: Send, signal: AbortSignal): Promise<Receipt> {
    const { operationId, hostId, workspaceId, sessionId, mode } = args
    const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex')
    const old = this.operations.get(operationId)
    if (old) {
      if (old.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT')
      return old.pending
    }
    const receipt: Receipt = { operationId, hostId, workspaceId, sessionId, mode, requestId: uuidV7(), status: 'pending' }
    let dispatched = false
    const pending = Promise.resolve().then(() => this.access.withGateway(hostId, signal, async (g, active) => {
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
    })).catch(error => {
      if (receipt.status !== 'pending') return
      receipt.status = dispatched ? 'unknown' : 'rejected'
      if (error instanceof Error && ['SESSION_NOT_IN_WORKSPACE', 'WORKSPACE_NOT_FOUND', 'UPLOAD_FAILED'].includes(error.message)) {
        receipt.reason = error.message
      }
    }).then(() => ({ ...receipt }))
    this.operations.set(operationId, { fingerprint, receipt, pending })
    return pending
  }
}
