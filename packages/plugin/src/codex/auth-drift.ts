import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readSessionUpstreamFailure } from '../session-upstream-failure.js'
import { isRecord } from './sanitizers.js'

export type CodexAuthState = 'stable' | 'changed' | 'rejected'
type ReadRevision = () => Promise<string | undefined>

// A revision is a hint to recheck the host login when idle. Never open the
// credentials file, expose its metadata, or force a managed token refresh.
async function hostAuthRevision(): Promise<string | undefined> {
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  try {
    const file = await stat(join(home, 'auth.json'), { bigint: true })
    if (file.isFile()) return [file.dev, file.ino, file.size, file.mtimeNs].join(':')
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return 'missing'
  }
  return undefined
}

function isRejectedLogin(value: unknown): boolean {
  if (isRecord(value) && (
    value.code === 'refresh_token_expired' || value.code === 'refresh_token_reused'
    || value.code === 'refresh_token_invalidated' || value.code === 'token_invalidated'
  )) return true
  const message = isRecord(value) ? value.message : value
  return typeof message === 'string'
    && /^(?:Your access token could not be refreshed because\b|Encountered invalidated oauth token for user\b)/i.test(message.trim())
}

// App Server RPC errors may carry only a generic message on the public error.
export function isCodexAuthFailure(error: unknown): boolean {
  return isRejectedLogin(error) || isRejectedLogin(readSessionUpstreamFailure(error))
}

/** One instance per server generation. The caller owns idle checks and restarts. */
export class CodexAuthDrift {
  private baseline: string | undefined
  private rejected = false
  private initial?: Promise<void>

  constructor(private readonly readRevision: ReadRevision = hostAuthRevision) {}

  prime(): Promise<void> {
    return this.initial ??= this.readRevision().then(value => { this.baseline = value })
  }

  noteFailure(error: unknown): boolean {
    if (!isCodexAuthFailure(error)) return false
    this.rejected = true
    return true
  }

  observe(method: string, params: unknown): boolean {
    if (!isRecord(params)) return false
    if (method === 'error' && params.willRetry === false) return this.noteFailure(params.error)
    if (method === 'turn/completed' && isRecord(params.turn) && params.turn.status === 'failed') {
      return this.noteFailure(params.turn.error)
    }
    return false
  }

  async check(): Promise<CodexAuthState> {
    if (this.rejected) return 'rejected'
    if (this.initial) await this.initial
    const current = await this.readRevision()
    if (this.rejected) return 'rejected'
    // A temporary stat failure is not evidence of logout. Keep the last
    // known revision so an intervening sign-in can still be detected.
    if (current === undefined) return 'stable'
    this.baseline ??= current
    return this.baseline === current ? 'stable' : 'changed'
  }
}
