import { RpcError } from '../safe-error.js'
import { requireActiveDesktop } from './desktop-writer.js'
import type { CodexRpcContext } from './rpc-handlers.js'
import { isRecord, mapCodexImageInputs } from './sanitizers.js'

export function unconfirmedQueueWrite(): RpcError {
  return new RpcError('CODEX_QUEUE_UNCONFIRMED',
    'Codex may already have queued this message. Check the conversation and queue before sending again.')
}

function allowsQueue(thread: Record<string, unknown>, threadId: string): boolean {
  return thread.id === threadId
    && thread.ephemeral !== true
    && thread.archived !== true
    && thread.archivedAt == null
    && thread.parentThreadId == null
    && thread.attachedToThreadId == null
    && thread.canAcceptDirectInput !== false
    && (thread.source === undefined
      || (typeof thread.source === 'string' && ['cli', 'vscode', 'appServer', 'exec', 'unknown'].includes(thread.source)))
}

// A read can return archived threads and live drafts. An indexed non-archived
// lookup verifies the exact persisted target without ever resuming its writer.
export async function requireSavedRoot(
  ctx: CodexRpcContext,
  thread: Record<string, unknown>,
  threadId: string,
  assertCurrent: () => void,
): Promise<void> {
  const unavailable = () => new RpcError('CODEX_THREAD_NOT_ALLOWED', 'Select a saved, unarchived Codex root thread.')
  if (!allowsQueue(thread, threadId) || ctx.threadLifecycle.isDraft(threadId)) throw unavailable()
  const page = await ctx.callUpstream('thread/list', {
    includedThreadIds: [threadId],
    limit: 1,
    modelProviders: [],
    archived: false,
  })
  assertCurrent()
  const saved = isRecord(page) && Array.isArray(page.data) && page.data.length === 1 ? page.data[0] : undefined
  // readKnownThread can return a sparse, sanitized list entry if a different
  // writer holds the thread. Require complete root evidence on the raw lookup.
  if (!isRecord(saved) || !allowsQueue(saved, threadId)
    || saved.source === undefined || saved.ephemeral !== false) throw unavailable()
  if (saved.cwd !== thread.cwd || saved.projectId !== thread.projectId) {
    await ctx.workspaceAuthority.assertResultThreadAllowed({ thread: saved })
    assertCurrent()
  }
}

export async function enqueueDesktopMessage(
  ctx: CodexRpcContext,
  thread: Record<string, unknown>,
  params: Record<string, unknown>,
  assertCurrent: () => void,
): Promise<{ queued: true; queueId: string }> {
  const threadId = params.threadId as string
  await requireSavedRoot(ctx, thread, threadId, assertCurrent)
  assertCurrent()
  const { clientUserMessageId, input } = params
  const submission = mapCodexImageInputs({ threadId, input, clientUserMessageId })
  if (ctx.requiresActiveDesktop()) {
    await requireActiveDesktop(threadId)
    assertCurrent()
  }
  let result: unknown
  try {
    result = await ctx.callUpstream('thread/queue/add', submission)
    assertCurrent()
  } catch {
    // Once dispatched, a transport failure is not proof of a rejected write.
    throw unconfirmedQueueWrite()
  }
  const item = isRecord(result) ? result.queuedSubmission : undefined
  if (!isRecord(item) || item.clientUserMessageId !== clientUserMessageId
    || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 256) {
    throw unconfirmedQueueWrite()
  }
  return { queued: true, queueId: item.id }
}
