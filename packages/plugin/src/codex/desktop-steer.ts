import { RpcError } from '../safe-error.js'
import type { CodexRpcContext } from './rpc-handlers.js'
import { errorCode, isRecord, mapCodexImageInputs } from './sanitizers.js'

export function unconfirmedSteer(): RpcError {
  return new RpcError('CODEX_STEER_UNCONFIRMED', 'Codex may have received this message. Check the conversation before sending again.')
}

export function steerUnavailable(): RpcError {
  return new RpcError('CODEX_STEER_UNAVAILABLE', 'The running Codex turn is not accessible here. No message was sent.')
}

export function turnChanged(): RpcError {
  return new RpcError('CODEX_TURN_CHANGED', 'The selected Codex turn has ended or changed. No message was sent.')
}

// Saved history can describe an active turn held by a different process.
// Only thread/loaded/list proves that this server has the thread in memory.
async function requireLoaded(ctx: CodexRpcContext, threadId: string, assertCurrent: () => void): Promise<void> {
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 16; page++) {
    const result = await ctx.callUpstream('thread/loaded/list', {
      limit: 100, ...(cursor === undefined ? {} : { cursor }),
    }, 3_000).catch(() => undefined)
    assertCurrent()
    if (!isRecord(result) || !Array.isArray(result.data)) break
    if (result.data.includes(threadId)) return
    const next = result.nextCursor
    if (typeof next !== 'string' || !next || next.length > 4096 || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  throw steerUnavailable()
}

/** Append to the verified live turn without taking over its approval or tool stream. */
export async function steerLoadedTurn(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
): Promise<{ turnId: string }> {
  const { threadId, expectedTurnId, input } = params
  if (typeof threadId !== 'string' || !threadId || typeof expectedTurnId !== 'string' || !expectedTurnId) {
    throw steerUnavailable()
  }
  const checkOwner = () => {
    assertCurrent()
    const owner = ctx.approvalsAndTurns.getTurnOwner(threadId)
    if (owner && owner.connectionId !== connectionId && owner.peerDeviceId !== ctx.getPeerDeviceId(connectionId)) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    if (owner?.turnId !== undefined && owner.turnId !== expectedTurnId) throw turnChanged()
  }
  checkOwner()
  await requireLoaded(ctx, threadId, assertCurrent)
  checkOwner()
  const latest = await ctx.callUpstream('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary',
  }, 3_000).catch(() => undefined)
  checkOwner()
  if (!isRecord(latest) || !Array.isArray(latest.data) || latest.data.length > 1) throw steerUnavailable()
  if (!latest.data.length) throw turnChanged()
  const turn = latest.data[0]
  if (!isRecord(turn) || typeof turn.id !== 'string' || typeof turn.status !== 'string') throw steerUnavailable()
  if (turn.id !== expectedTurnId || turn.status !== 'inProgress') throw turnChanged()

  // expectedTurnId also guards the race between the read and the one write.
  const submission = mapCodexImageInputs({ threadId, expectedTurnId, input })
  let result: unknown
  try {
    result = await ctx.callUpstream('turn/steer', submission, 10_000)
  } catch (error) {
    if (errorCode(error) === 'CODEX_TURN_CHANGED') throw turnChanged()
    if (errorCode(error) === 'CODEX_STEER_UNAVAILABLE') throw steerUnavailable()
    throw unconfirmedSteer()
  }
  try {
    assertCurrent()
  } catch {
    throw unconfirmedSteer()
  }
  if (!isRecord(result) || result.turnId !== expectedTurnId || result.queued === true) throw unconfirmedSteer()
  return { turnId: expectedTurnId }
}
