import { z } from 'zod'
import { hostWrite, id, obj, sessionWrite, workspaceRead, workspaceWrite, type ActionContext } from './ai-action.js'
import { first, summary, workspaceRows, workspaceSessions } from './remote-session-tools.js'

const title = z.string().min(1)
const workspaceResult = z.object({ workspaceId: id, title: z.string(), path: z.string() })
const createdSession = z.object({ sessionId: id, agentPreset: z.string().nullable().optional() })
const registry = z.object({
  items: z.array(z.object({ workspaceId: id, sessionIds: z.array(id) })),
  archivedSessionIds: z.array(id),
  pinnedSessionIds: z.array(id),
})

// The host keeps archived conversations in their original workspace slots.
// Its archive and pin lists span all workspaces. Never return those sets raw.
async function catalog({ g, signal }: ActionContext, workspaceId: string) {
  const frame = await first(g, 'workspace/follow', {}, signal)
  if (frame.type !== 'baseline') throw new Error('INVALID_WORKSPACE_BASELINE')
  const state = registry.parse(frame.value)
  const workspace = state.items.find(item => item.workspaceId === workspaceId)
  if (!workspace) throw new Error('WORKSPACE_NOT_FOUND')
  const rows = await workspaceSessions(g, workspaceId, signal)
  const archived = new Set(state.archivedSessionIds)
  const pinned = new Set(state.pinnedSessionIds)
  const byId = new Map(rows.map(row => [row.sessionId, row]))
  return { workspace, state, byId, archived, pinned }
}

function memberOf(value: unknown, key: string, sessionId: string, expected: boolean) {
  const list = obj(value)[key]
  if (!Array.isArray(list) || list.includes(sessionId) !== expected) throw new Error('UNCONFIRMED_RESULT')
}

export const catalogActions = {
  catalog: workspaceRead('List conversations in manual workspace order, with archive and pin state. Pinned view uses pin order.', {
    view: z.enum(['all', 'active', 'archived', 'pinned']).optional(),
    cursor: z.string().regex(/^\d{1,9}$/).optional(),
  }, async (ctx, { workspaceId, view, cursor }) => {
    const { workspace, state, byId, archived, pinned } = await catalog(ctx, workspaceId)
    const order = view === 'pinned' ? state.pinnedSessionIds : workspace.sessionIds
    const ids = order.filter(key => byId.has(key)
      && (view !== 'archived' || archived.has(key)) && (view !== 'active' || !archived.has(key)))
    const offset = Number(cursor ?? 0)
    const sessions = ids.slice(offset, offset + 100).map(sessionId => {
      const row = byId.get(sessionId)!
      const projectedTitle = obj(obj(row.projections).values).title
      const item = summary(row)
      if (!item.title && typeof projectedTitle === 'string') item.title = projectedTitle.slice(0, 500)
      return { ...item, archived: archived.has(sessionId), pinned: pinned.has(sessionId) }
    })
    return { sessions, nextCursor: offset + sessions.length < ids.length ? String(offset + sessions.length) : null }
  }),
  searchMessages: workspaceRead('Search visible message content in a workspace. The host bounds matches before workspace filtering.', {
    query: z.string().min(1).max(500),
  }, async ({ g, signal }, { workspaceId, query }) => {
    const allowed = new Set((await workspaceSessions(g, workspaceId, signal)).map(row => row.sessionId))
    const raw = await g.invoke({ namespace: 'session', method: 'search', args: { request: { query } }, signal })
    const result = z.object({
      items: z.array(z.object({ sessionId: id, snippet: z.string() })), hasMore: z.boolean(),
    }).parse(raw)
    return { items: result.items.filter(item => allowed.has(item.sessionId)), hasMore: result.hasMore }
  }),
  create: workspaceWrite('Create a new conversation in the workspace, optionally selecting an agent preset.', {
    agentPreset: z.string().min(1).max(128).optional(),
  }, async (ctx, { workspaceId, agentPreset }) => {
    const request = agentPreset === undefined ? { workspaceId } : { workspaceId, agentPreset }
    return createdSession.parse(await ctx.dispatch('session/create', { request }))
  }),
  rename: sessionWrite('Rename this conversation.', { title }, async (ctx, { sessionId, title }) => {
    const result = await ctx.dispatch('session/rename', { request: { sessionId, title } })
    return z.object({ title: z.string(), seq: z.number().optional() }).parse(result)
  }),
  fork: sessionWrite('Fork a conversation at an inclusive event sequence, or at the last completed turn if omitted.', {
    atSeq: z.number().int().nonnegative().optional(),
  }, async (ctx, { sessionId, atSeq }) => {
    const request = atSeq === undefined ? { sessionId } : { sessionId, atSeq }
    return createdSession.parse(await ctx.dispatch('session/fork', { request }))
  }),
  pin: sessionWrite('Pin a conversation.', {}, async (ctx, { sessionId }) => {
    const result = await ctx.dispatch('workspace/pinSession', { request: { sessionId } })
    memberOf(result, 'pinnedSessionIds', sessionId, true)
    return { pinned: true }
  }),
  unpin: sessionWrite('Unpin a conversation.', {}, async (ctx, { sessionId }) => {
    const result = await ctx.dispatch('workspace/unpinSession', { request: { sessionId } })
    memberOf(result, 'pinnedSessionIds', sessionId, false)
    return { pinned: false }
  }),
  archive: sessionWrite('Archive a conversation. Set stopActivity to stop its running work as part of archiving.', {
    stopActivity: z.boolean().optional(),
  }, async (ctx, { sessionId, stopActivity }) => {
    const request = stopActivity ? { sessionId, stopActivity } : { sessionId }
    const result = await ctx.dispatch('workspace/archiveSession', { request })
    memberOf(result, 'archivedSessionIds', sessionId, true)
    return { archived: true }
  }),
  unarchive: workspaceWrite('Restore an archived conversation to its workspace. Use the ID from catalog.', {
    archivedSessionId: id,
  }, async (ctx, { workspaceId, archivedSessionId }) => {
    const { archived, byId } = await catalog(ctx, workspaceId)
    if (!archived.has(archivedSessionId) || !byId.has(archivedSessionId)) throw new Error('ARCHIVED_SESSION_NOT_FOUND')
    const result = await ctx.dispatch('workspace/unarchiveSession', { request: { sessionId: archivedSessionId } })
    memberOf(result, 'archivedSessionIds', archivedSessionId, false)
    return { sessionId: archivedSessionId, archived: false }
  }),
  moveSession: sessionWrite('Move within the workspace before another conversation. Omit beforeSessionId to append.', {
    beforeSessionId: id.optional(),
  }, async (ctx, { workspaceId, sessionId, beforeSessionId }) => {
    const request = beforeSessionId === undefined ? { workspaceId, sessionId } : { workspaceId, sessionId, beforeSessionId }
    const result = await ctx.dispatch('workspace/insertSessionBefore', { request })
    const workspace = obj(obj(result).workspace)
    if (workspace.workspaceId !== workspaceId) throw new Error('UNCONFIRMED_RESULT')
    memberOf(workspace, 'sessionIds', sessionId, true)
    return { sessionId, beforeSessionId: beforeSessionId ?? null }
  }),
  createWorkspace: hostWrite('Register a workspace at an absolute directory path on the selected device.', {
    path: z.string().min(1).regex(/^(?:[a-zA-Z]:[\\/]|\/|\\\\)[^\0]*$/),
  }, async (ctx, { path }) => {
    const result = await ctx.dispatch('workspace/create', { request: { path } })
    return z.object({ workspace: workspaceResult, created: z.boolean() }).parse(result)
  }),
  renameWorkspace: workspaceWrite('Rename a workspace without renaming its directory.', { title },
    async (ctx, { workspaceId, title }) => {
      const result = await ctx.dispatch('workspace/rename', { request: { workspaceId, title } })
      const workspace = workspaceResult.parse(obj(result).workspace)
      if (workspace.workspaceId !== workspaceId) throw new Error('UNCONFIRMED_RESULT')
      return { workspace }
    }),
  moveWorkspace: workspaceWrite('Move a workspace before another workspace. Omit beforeWorkspaceId to append.', {
    beforeWorkspaceId: id.optional(),
  }, async (ctx, { workspaceId, beforeWorkspaceId }) => {
    if (beforeWorkspaceId !== undefined
      && !(await workspaceRows(ctx.g, ctx.signal)).some(row => row.workspaceId === beforeWorkspaceId)) {
      throw new Error('WORKSPACE_NOT_FOUND')
    }
    const request = beforeWorkspaceId === undefined ? { workspaceId } : { workspaceId, beforeWorkspaceId }
    const result = await ctx.dispatch('workspace/insertBefore', { request })
    memberOf(result, 'workspaceIds', workspaceId, true)
    return { workspaceId, beforeWorkspaceId: beforeWorkspaceId ?? null }
  }),
  removeWorkspace: workspaceWrite('Remove the workspace registration, retaining its directory and sessions.', {},
    async (ctx, { workspaceId }) => {
      const result = await ctx.dispatch('workspace/delete', { request: { workspaceId } })
      if (obj(result).deleted !== true) throw new Error('UNCONFIRMED_RESULT')
      return { deleted: true }
    }),
}
