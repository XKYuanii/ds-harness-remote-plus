import { describe, expect, it } from 'vitest'
import { CodexAuthDrift, isCodexAuthFailure } from '../src/codex/auth-drift.js'
import { attachSessionUpstreamFailure } from '../src/session-upstream-failure.js'

const loginError = {
  message: 'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.',
}

describe('Codex login drift', () => {
  it('keeps a pending change until the next server generation', async () => {
    let revision = 'initial'
    const readRevision = async () => revision
    const drift = new CodexAuthDrift(readRevision)
    await drift.prime()
    expect(await drift.check()).toBe('stable')
    revision = 'replacement'
    expect(await drift.check()).toBe('changed')
    expect(await drift.check()).toBe('changed')
    const next = new CodexAuthDrift(readRevision)
    await next.prime()
    expect(await next.check()).toBe('stable')
  })

  it('distinguishes unavailable metadata from a missing or newly created login', async () => {
    const revisions = [undefined, 'missing', undefined, 'present']
    const drift = new CodexAuthDrift(async () => revisions.shift())
    await drift.prime()
    expect(await drift.check()).toBe('stable')
    expect(await drift.check()).toBe('stable')
    expect(await drift.check()).toBe('changed')
  })

  it('recognizes terminal login errors even when the host uses a keychain', async () => {
    const drift = new CodexAuthDrift(async () => undefined)
    expect(drift.observe('error', { willRetry: true, error: loginError })).toBe(false)
    expect(drift.observe('item/completed', { error: loginError })).toBe(false)
    expect(drift.observe('turn/completed', { turn: { status: 'completed', error: loginError } })).toBe(false)
    expect(await drift.check()).toBe('stable')
    expect(drift.observe('turn/completed', { turn: { status: 'failed', error: loginError } })).toBe(true)
    expect(await drift.check()).toBe('rejected')
  })

  it('checks attached RPC diagnostics without classifying ordinary upstream failures as logouts', async () => {
    const drift = new CodexAuthDrift(async () => 'unchanged')
    expect(drift.noteFailure({ code: 401, message: 'Unauthorized' })).toBe(false)
    expect(drift.noteFailure({ code: 429, message: 'Rate limit exceeded' })).toBe(false)
    expect(drift.noteFailure(new Error('Tool response: ' + loginError.message))).toBe(false)
    expect(await drift.check()).toBe('stable')
    const wrapped = attachSessionUpstreamFailure(new Error('App Server rejected the request.'), loginError)
    expect(drift.noteFailure(wrapped)).toBe(true)
    expect(await drift.check()).toBe('rejected')
    expect(isCodexAuthFailure(new Error(loginError.message))).toBe(true)
  })

  it('prioritizes terminal errors reported while the metadata check is in flight', async () => {
    const drift = new CodexAuthDrift(async () => 'initial')
    const checking = drift.check()
    expect(drift.observe('error', { willRetry: false, error: { code: 'refresh_token_reused' } })).toBe(true)
    expect(await checking).toBe('rejected')
  })
})
