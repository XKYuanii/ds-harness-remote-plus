import { randomUUID } from 'node:crypto'
import type { CodexConnection } from '../config.js'
import { RpcError } from '../safe-error.js'
import type { CodexDesktopObserver } from './desktop-observer.js'
import { dispatchCodexRpcCall, type CodexRpcContext } from './rpc-handlers.js'
import { CodexExternalWriterError, sanitizeCodexThreadReadResult } from './sanitizers.js'

type ParsedCall = Parameters<typeof dispatchCodexRpcCall>[2]

/**
 * Existing mobile clients do resume -> turn/start. If (and only if) their
 * resume positively identified an external writer, send the *next* message
 * via the native queue instead. Never retry a failed turn/start or steer.
 */
export class CodexContinuity {
  private readonly desktopTargets = new Map<string, Set<string>>()
  private readonly yielding = new Set<string>()
  private readonly handedOff = new Set<string>()
  private readonly needsResume = new Set<string>()

  constructor(
    private readonly mode: () => CodexConnection,
    private readonly observer: CodexDesktopObserver,
  ) {}

  disconnect(connectionId: string): void { this.desktopTargets.delete(connectionId) }
  reset(preservedThreads?: ReadonlySet<string>): void {
    if (preservedThreads === undefined) this.desktopTargets.clear()
    this.needsResume.clear()
    for (const id of preservedThreads ?? []) this.needsResume.add(id)
    this.yielding.clear()
    this.handedOff.clear()
    this.observer.reset()
  }

  retainsSubscriber(threadId: string): boolean {
    return !this.yielding.has(threadId)
  }

  observeSavedThread(threadId: string): void {
    if (this.mode() !== 'dedicated') void this.observer.watch(threadId).catch(() => undefined)
  }

  // A peer may continue to read the conversation while the private writer
  // goes away. Drafts, active goals and outstanding approvals still retain it.
  yieldAfterTurn(ctx: CodexRpcContext, threadId: string): void {
    if (this.mode() === 'dedicated' || this.mode() === 'daemon') return
    if (this.yielding.has(threadId) || this.handedOff.has(threadId) || ctx.threadLifecycle.isActive(threadId)) return
    this.yielding.add(threadId)
    void ctx.releaseThread(threadId).catch(() => { this.yielding.delete(threadId) })
  }

  released(threadId: string, subscribed: boolean): void {
    if (this.yielding.delete(threadId) && subscribed) {
      this.handedOff.add(threadId)
      void this.observer.watch(threadId).catch(() => undefined)
    }
  }

  detachedWriter(threadId: string, subscribed: boolean): boolean {
    if (!subscribed) this.observer.stop(threadId)
    if (!this.handedOff.has(threadId)) return false
    if (!subscribed) {
      this.handedOff.delete(threadId)
    }
    return true
  }

  localWriter(threadId: string): void {
    this.needsResume.delete(threadId)
    this.yielding.delete(threadId)
    this.handedOff.delete(threadId)
    this.observer.stop(threadId)
  }

  async dispatch(
    ctx: CodexRpcContext,
    connectionId: string,
    call: ParsedCall,
    assertCurrent: () => void,
    scope: { authorized: boolean },
  ): Promise<unknown> {
    const run = (next: ParsedCall) => dispatchCodexRpcCall(ctx, connectionId, next, assertCurrent, scope)
    const { method, params } = call
    const threadId = params.threadId
    if (typeof threadId !== 'string') return run(call)
    const targets = this.desktopTargets.get(connectionId)
    const desktopOnly = this.mode() === 'desktop' && !ctx.threadLifecycle.isDraft(threadId)
    if (method === 'thread/unsubscribe' || method === 'thread/archive') targets?.delete(threadId)
    if (method === 'thread/resume' && params.permissionPreset === undefined) {
      targets?.delete(threadId)
      if (!desktopOnly) {
        try {
          const result = await run(call)
          this.localWriter(threadId)
          return result
        } catch (error) {
          if (this.mode() !== 'auto' || !(error instanceof CodexExternalWriterError) || !scope.authorized) throw error
        }
      }
      // Never act on a failed or ambiguous resume. A separate authorized read
      // confirms the target. The queue handler checks it again at submission.
      const { thread } = await ctx.workspaceAuthority.readKnownThread(threadId)
      assertCurrent()
      scope.authorized = true
      ctx.rememberThread(connectionId, threadId)
      const pending = this.desktopTargets.get(connectionId) ?? new Set<string>()
      if (pending.size >= 128) throw new RpcError('RATE_LIMITED', 'Too many pending Codex thread selections.')
      pending.add(threadId)
      this.desktopTargets.set(connectionId, pending)
      return sanitizeCodexThreadReadResult({ thread, delivery: 'desktopQueue' })
    }
    // Login can change between the client's resume and its first submission.
    // Reattach only to the validated thread, without replaying the prompt.
    if (method === 'turn/start' && this.needsResume.has(threadId) && !desktopOnly && !targets?.has(threadId)) {
      await this.dispatch(ctx, connectionId, { method: 'thread/resume', params: { threadId } }, assertCurrent, scope)
      assertCurrent()
    }
    const pending = this.desktopTargets.get(connectionId)
    if (method === 'dsh/desktopQueue' || (method === 'turn/start' && (desktopOnly || pending?.has(threadId)))) {
      pending?.delete(threadId)
      if (ctx.hasSubscriber(threadId)) await this.observer.watch(threadId).catch(() => undefined)
      assertCurrent()
      return run(method === 'dsh/desktopQueue' ? call : {
        method: 'dsh/desktopQueue',
        params: { threadId, input: params.input, clientUserMessageId: randomUUID() },
      })
    }
    return run(call)
  }
}
