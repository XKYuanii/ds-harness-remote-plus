import { z } from 'zod'
import { id, obj, operationId } from './ai-action.js'
import { RpcError } from './safe-error.js'

const local = { hostId: z.literal('local') }
const target = { ...local, threadId: id }
const sources = ['cli', 'vscode', 'appServer', 'exec', 'unknown']

export const codexSearch = z.strictObject({
  op: z.literal('codexSearch'), ...local,
  query: z.string().trim().min(1).max(1024).optional(),
  cursor: z.string().min(1).max(4096).optional(),
})
export const codexRead = z.strictObject({ op: z.literal('codexRead'), ...target, cursor: z.string().max(80).optional() })
const message = {
  ...target, operationId,
  text: z.string().min(1).max(256 * 1024).refine(text => text.trim().length > 0),
}
const turn = id.regex(/^\S+$/u)
export const codexQueue = z.strictObject({ op: z.literal('codexQueue'), ...message })
export const codexSteer = z.strictObject({
  op: z.literal('codexSteer'), ...message, expectedTurnId: turn,
})

// The only adapter is the existing local Host peer. Callers cannot supply a
// method, arbitrary params, an account identity or a remote device address.
export type LocalCodex = (input: {
  method: 'thread/list' | 'thread/read' | 'dsh/sessionHistory' | 'dsh/desktopQueue' | 'dsh/desktopSteer'
  params: Record<string, unknown>
}) => Promise<unknown>

function root(thread: Record<string, unknown>) {
  return thread.ephemeral !== true && thread.archived !== true && thread.archivedAt == null
    && thread.parentThreadId == null && thread.attachedToThreadId == null
    && (thread.source === undefined || (typeof thread.source === 'string' && sources.includes(thread.source)))
}

export async function searchCodex(call: LocalCodex, { query, cursor }: z.output<typeof codexSearch>) {
  const page = obj(await call({ method: 'thread/list', params: {
    archived: false, modelProviders: [], sourceKinds: sources, limit: 50, sortKey: 'updated_at', sortDirection: 'desc',
    ...(query && { searchTerm: query }), ...(cursor && { cursor }),
  } }))
  if (!Array.isArray(page.data)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid thread list.')
  const threads = page.data.map(obj).filter(t => typeof t.id === 'string' && root(t)).map(t => ({
    threadId: t.id, title: typeof t.name === 'string' && t.name ? t.name : String(t.preview ?? '').slice(0, 120),
    projectId: t.projectId, cwd: t.cwd, updatedAt: t.updatedAt, status: obj(t.status).type,
  }))
  return { threads, nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null }
}

export async function readCodex(call: LocalCodex, signal: AbortSignal, threadId: string, bounds: Record<string, number>) {
  const result = obj(await call({ method: 'thread/read', params: { threadId, includeTurns: false } }))
  const thread = obj(result.thread)
  if (thread.id !== threadId || !root(thread) || !thread.source) {
    throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'Select a saved Codex root thread.')
  }
  signal.throwIfAborted()
  const page = obj(await call({ method: 'dsh/sessionHistory', params: { threadId, ...bounds, maxMessages: 20 } }))
  if (obj(page.header).id !== `codex:${threadId}` || !Number.isSafeInteger(page.cursor)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid thread history.')
  }
  const activeTurnId = turn.safeParse(page.activeTurnId).data
  return { page, activeTurnId, status: activeTurnId ? 'active' : obj(thread.status).type ?? 'unknown' }
}
