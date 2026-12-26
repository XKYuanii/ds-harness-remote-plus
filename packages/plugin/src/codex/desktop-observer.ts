import { isRecord } from './sanitizers.js'

const POLL_MS = 4_000
const BASELINE_BUDGET_MS = 700
const MAX_THREADS = 4
const TURN_LIMIT = 4
const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'aborted'])

interface Frame {
  method: string
  params: unknown
}

interface ObserverDeps {
  hasSubscriber(threadId: string): boolean
  authorize(threadId: string): Promise<unknown>
  liveTurn?(threadId: string, candidate: string): Promise<string | null | undefined>
  call(method: string, params: unknown): Promise<unknown>
  publish(threadId: string, frame: Frame): Promise<void>
}

interface Turn {
  id: string
  status: string
  items: unknown[]
  startedAt?: number
}

interface Head {
  id: string
  finished: boolean
  seen: Set<string>
  startedAt?: number
}

interface Watch {
  missed?: number
  timer?: ReturnType<typeof setTimeout>
  initial?: Promise<void>
  ready?: () => void
  // undefined = no baseline yet, null = confirmed empty thread.
  head?: Head | null
}

function recentTurns(page: unknown): Turn[] | undefined {
  if (!isRecord(page) || !Array.isArray(page.data) || page.data.length > TURN_LIMIT) return undefined
  const turns: Turn[] = []
  for (const turn of page.data) {
    if (!isRecord(turn) || typeof turn.id !== 'string' || !turn.id || typeof turn.status !== 'string'
      || (turn.status !== 'inProgress' && !TERMINAL.has(turn.status))
      || (turn.itemsView !== undefined && turn.itemsView !== 'full') || !Array.isArray(turn.items)
      || turns.some(previous => previous.id === turn.id)) return undefined
    turns.push({
      id: turn.id, status: turn.status, items: turn.items,
      ...(typeof turn.startedAt === 'number' && Number.isSafeInteger(turn.startedAt) ? { startedAt: turn.startedAt } : {}),
    })
  }
  return turns
}

// Mirror only visible conversation text. Never forward a whole history item
// (which can include local paths, tool results or other private metadata).
function visibleMessage(item: unknown) {
  if (!isRecord(item) || typeof item.id !== 'string' || !item.id) return undefined
  if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text) {
    return { id: item.id, type: item.type, text: item.text }
  }
  if (item.type === 'userMessage' && Array.isArray(item.content)) {
    const content = item.content.flatMap(part =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' && part.text
        ? [{ type: 'text', text: part.text }] : [])
    if (content.length > 0) return { id: item.id, type: item.type, content }
  }
  return undefined
}

/** Read-only mirror for a thread written by Desktop, never a live server subscription. */
export class CodexDesktopObserver {
  private readonly watches = new Map<string, Watch>()
  private readonly reading = new Set<string>()

  constructor(private readonly deps: ObserverDeps) {}

  watch(threadId: string): Promise<void> {
    const existing = this.watches.get(threadId)
    if (existing) return existing.initial ?? Promise.resolve()
    // Count outstanding reads of subscriptions cancelled during an await.
    if (!threadId || this.reading.has(threadId)
      || new Set([...this.watches.keys(), ...this.reading]).size >= MAX_THREADS) return Promise.resolve()
    const watch: Watch = {}
    this.watches.set(threadId, watch)
    // Get the baseline before enqueueing where possible. Slow authorization or
    // history must not tie delivery to a full RPC timeout. The same read still
    // establishes a quiet baseline when it settles. Never issue a second read.
    watch.initial = new Promise<void>(resolve => {
      const timer = setTimeout(() => watch.ready?.(), BASELINE_BUDGET_MS)
      timer.unref?.()
      watch.ready = () => {
        clearTimeout(timer)
        delete watch.ready
        resolve()
      }
    })
    void this.poll(threadId, watch)
    return watch.initial
  }

  stop(threadId: string): void {
    const watch = this.watches.get(threadId)
    if (watch?.timer !== undefined) clearTimeout(watch.timer)
    watch?.ready?.()
    this.watches.delete(threadId)
  }

  reset(): void {
    for (const threadId of this.watches.keys()) this.stop(threadId)
  }

  private current(threadId: string, watch: Watch): boolean {
    if (this.watches.get(threadId) !== watch) return false
    if (this.deps.hasSubscriber(threadId)) return true
    this.stop(threadId)
    return false
  }

  private async poll(threadId: string, watch: Watch): Promise<void> {
    this.reading.add(threadId)
    try {
      if (!this.current(threadId, watch)) return
      const authorized = await this.deps.authorize(threadId)
      if (!this.current(threadId, watch)) return
      if (authorized !== true && !(isRecord(authorized) && isRecord(authorized.thread)
        && authorized.thread.id === threadId)) return this.stop(threadId)
      const page = await this.deps.call('thread/turns/list', {
        threadId, limit: TURN_LIMIT, sortDirection: 'desc', itemsView: 'full',
      })
      if (!this.current(threadId, watch)) return
      const turns = recentTurns(page)
      if (!turns) return this.stop(threadId)
      const last = turns[0]
      if (last?.status === 'interrupted' && this.deps.liveTurn) {
        const live = await this.deps.liveTurn(threadId, last.id)
        if (!this.current(threadId, watch)) return
        watch.missed = live === null ? (watch.missed ?? 0) + 1 : 0
        if (live === last.id || (live === null && watch.missed <= 2 && watch.head?.id === last.id && !watch.head.finished)) {
          last.status = 'inProgress'
        }
      }
      for (const frame of this.changes(threadId, watch, turns)) {
        if (!this.current(threadId, watch)) return
        await this.deps.publish(threadId, frame)
      }
      if (!this.current(threadId, watch)) return
      watch.timer = setTimeout(() => { void this.poll(threadId, watch) }, POLL_MS)
      watch.timer.unref?.()
    } catch {
      // Observation is optional. Never block delivery or retry a failed read
      // as if a previously populated thread had been empty.
      if (this.watches.get(threadId) === watch) this.stop(threadId)
    } finally {
      this.reading.delete(threadId)
      watch.ready?.()
    }
  }

  private *changes(threadId: string, watch: Watch, turns: Turn[]): Generator<Frame> {
    const baseline = watch.head === undefined
    const latest = turns[0]
    if (!latest) {
      if (baseline) watch.head = null
      return
    }
    // Only the previous head and turns newer than it can have new events.
    // A burst can push the previous head off this bounded page. Only cross
    // that gap if even the oldest returned turn has a provably newer start.
    let start = baseline ? 0 : watch.head === null ? turns.length - 1
      : turns.findIndex(turn => turn.id === watch.head?.id)
    const previousStart = watch.head?.startedAt
    if (start < 0 && previousStart !== undefined
      && turns.every(turn => turn.startedAt !== undefined && turn.startedAt > previousStart)) {
      start = turns.length - 1
    }
    for (let index = start; index >= 0; index--) {
      const turn = turns[index]!
      const existing = watch.head?.id === turn.id ? watch.head : undefined
      const head = existing ?? {
        id: turn.id, seen: new Set<string>(), finished: false,
        ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
      }
      const params = { threadId, turn: { id: turn.id, status: turn.status, items: [] } }
      if ((!baseline && !existing) || (existing?.finished && turn.status === 'inProgress')) {
        head.finished = false
        yield { method: 'turn/started', params }
      }
      for (const raw of turn.items) {
        const item = visibleMessage(raw)
        if (!item || head.seen.has(item.id)) continue
        head.seen.add(item.id)
        if (!baseline) yield { method: 'item/completed', params: { threadId, turnId: turn.id, item } }
      }
      if (!head.finished && TERMINAL.has(turn.status)) {
        head.finished = true
        if (!baseline) yield { method: 'turn/completed', params }
      }
      watch.head = head
    }
  }
}
