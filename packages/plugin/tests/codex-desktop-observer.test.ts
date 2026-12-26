import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexDesktopObserver } from '../src/codex/desktop-observer.js'

const agent = (id: string) => ({ id, type: 'agentMessage', text: id })
const turn = (id: string, status: string, ...items: unknown[]) => ({ id, status, itemsView: 'full', items })
const tick = () => vi.advanceTimersByTimeAsync(4_000)

function harness(...turns: unknown[]) {
  const hasSubscriber = vi.fn(() => true)
  const authorize = vi.fn(async (id: string): Promise<unknown> => ({ thread: { id } }))
  const call = vi.fn(async (): Promise<unknown> => ({ data: turns }))
  const publish = vi.fn(async (_id: string, _frame: { method: string; params: unknown }) => undefined)
  const liveTurn = vi.fn(async (): Promise<string | null | undefined> => undefined)
  const observer = new CodexDesktopObserver({ hasSubscriber, authorize, call, publish, liveTurn })
  const frames = () => publish.mock.calls.map(([, frame]) => frame)
  return { liveTurn, observer, hasSubscriber, authorize, call, publish, frames }
}

describe('Codex desktop history observer', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('keeps the verified desktop turn running through a missed probe and ends it once', async () => {
    const h = harness(turn('a', 'interrupted'))
    h.liveTurn.mockResolvedValueOnce('a').mockResolvedValueOnce(null)
    await h.observer.watch('t')
    await tick()
    expect(h.frames()).toEqual([])
    await tick()
    await tick()
    expect(h.frames().map(frame => frame.method)).toEqual(['turn/completed'])
    h.observer.reset()
  })

  it('baselines a running turn, then reports only new messages and the actual ending', async () => {
    const previous = agent('old')
    const h = harness(turn('a', 'inProgress', previous))
    await Promise.all([h.observer.watch('t'), h.observer.watch('t')])
    expect(h.call).toHaveBeenCalledTimes(1)
    expect(h.call).toHaveBeenCalledWith('thread/turns/list', {
      threadId: 't', limit: 4, sortDirection: 'desc', itemsView: 'full',
    })
    expect(h.publish).not.toHaveBeenCalled()
    h.call.mockResolvedValue({ data: [
      turn('a', 'interrupted', previous, agent('new')), turn('older', 'completed', agent('history')),
    ] })
    await tick()
    await tick()
    expect(h.authorize).toHaveBeenCalledTimes(3)
    expect(h.frames()).toEqual([
      { method: 'item/completed', params: { threadId: 't', turnId: 'a', item: agent('new') } },
      { method: 'turn/completed', params: { threadId: 't', turn: { id: 'a', status: 'interrupted', items: [] } } },
    ])
    h.observer.reset()
  })

  it('orders multiple new turns and projects only text, never other item types or nested metadata', async () => {
    const h = harness()
    await h.observer.watch('t')
    h.call.mockResolvedValueOnce({ data: [
      turn('b', 'inProgress', { type: 'reasoning', id: 'private' }),
      {
        ...turn('a', 'completed', {
          id: 'u', type: 'userMessage',
          content: [{ type: 'text', text: 'hello', extra: 'private' }, { type: 'localImage', path: 'private' }],
        }, { type: 'commandExecution', id: 'private' }, { ...agent('answer'), extra: 'private' }),
        error: { message: 'private' },
      },
    ] })
    await tick()
    expect(h.frames()).toEqual([
      { method: 'turn/started', params: { threadId: 't', turn: { id: 'a', status: 'completed', items: [] } } },
      { method: 'item/completed', params: { threadId: 't', turnId: 'a', item: {
        id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'hello' }],
      } } },
      { method: 'item/completed', params: { threadId: 't', turnId: 'a', item: agent('answer') } },
      { method: 'turn/completed', params: { threadId: 't', turn: { id: 'a', status: 'completed', items: [] } } },
      { method: 'turn/started', params: { threadId: 't', turn: { id: 'b', status: 'inProgress', items: [] } } },
    ])
    h.observer.stop('t')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never replays older pages, missing pages or a rejected first read', async () => {
    const h = harness(turn('a', 'completed', agent('history')))
    h.call.mockRejectedValueOnce(new Error('unavailable'))
    await h.observer.watch('t')
    expect(vi.getTimerCount()).toBe(0)
    await h.observer.watch('t')
    h.call.mockResolvedValueOnce({ data: [] })
    h.call.mockResolvedValueOnce({ data: [turn('older', 'completed', agent('history'))] })
    h.call.mockResolvedValueOnce({ data: [{ id: 'a', status: 'completed', itemsView: 'summary' }] })
    await vi.advanceTimersByTimeAsync(12_000)
    expect(h.publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops after losing subscription or authorization, before another history call', async () => {
    const h = harness()
    await h.observer.watch('subscribed')
    await h.observer.watch('authorized')
    h.hasSubscriber.mockReturnValueOnce(false)
    h.authorize.mockRejectedValueOnce(new Error('denied'))
    await tick()
    expect(h.call).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds subscriptions, never overlaps reads, and discards a late response after reset', async () => {
    const h = harness()
    await Promise.all(['a', 'b', 'c', 'd', 'overflow'].map(id => h.observer.watch(id)))
    expect(h.call).toHaveBeenCalledTimes(4)
    for (const id of ['b', 'c', 'd']) h.observer.stop(id)
    let finish!: (result: unknown) => void
    h.call.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(12_000)
    expect(h.call).toHaveBeenCalledTimes(5)
    h.observer.reset()
    finish({ data: [turn('late', 'completed', agent('new'))] })
    await tick()
    expect(h.publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds the baseline wait and does not continue after cancellation or foreign authorization', async () => {
    const h = harness()
    let finish!: (result: unknown) => void
    h.authorize.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const initial = h.observer.watch('slow')
    await vi.advanceTimersByTimeAsync(750)
    await initial
    h.observer.stop('slow')
    finish({ thread: { id: 'slow' } })
    h.authorize.mockResolvedValueOnce({ thread: { id: 'other' } })
    await h.observer.watch('target')
    expect(h.call).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resumes after an entire page of newer turns without treating rollback as fresh data', async () => {
    const dated = (time: number) => ({ ...turn(String(time), 'completed'), startedAt: time })
    const h = harness(dated(9))
    await h.observer.watch('t')
    h.call.mockResolvedValueOnce({ data: [dated(8), dated(7)] })
    await tick()
    expect(h.frames()).toEqual([])
    h.call.mockResolvedValue({ data: [14, 13, 12, 11].map(dated) })
    await tick()
    await tick()
    expect(h.frames().filter(frame => frame.method === 'turn/completed')
      .map(frame => (frame.params as { turn: { id: string } }).turn.id)).toEqual(['11', '12', '13', '14'])
    h.observer.reset()
  })
})
