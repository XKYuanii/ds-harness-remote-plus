import type { RemoteTypertGatewayTarget } from './typert-gateway-contract.js'

export const PREVIEW_ENDPOINTS: ReadonlySet<string> = new Set([
  'workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes',
  'workspaceFiles/readAll', 'workspaceFiles/readRelated',
  'officeKit/render', 'officeToPdf/render',
])

type RecordValue = Record<string, unknown>

function previewRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function safeSegments(path: string, windows: boolean): boolean {
  return path.split('/').every(part => part && part !== '.' && part !== '..'
    && !/[\\\x00-\x1f\x7f]/u.test(part)
    && !(windows && (/[:<>"|?*]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part))))
}

// Parse the peer's paths, independently of the controller OS. Never resolve
// against process.cwd(), a local drive, a UNC share or a device namespace.
function absolute(input: unknown) {
  if (typeof input !== 'string' || input.length > 4096) return
  const windows = /^[a-z]:[\\/]/iu.test(input)
  if (!windows && !input.startsWith('/')) return
  const path = windows ? input.replaceAll('\\', '/') : input
  if (!safeSegments(path.slice(windows ? 3 : 1), windows)) return
  return { path, windows, key: windows ? path.toLowerCase() : path }
}

export function samePreviewFile(requested: string, returned: unknown): boolean {
  const expected = absolute(requested)
  return expected !== undefined && expected.key === absolute(returned)?.key
}

// Only the authenticated peer's live, permission-filtered Workspace baseline
// supplies candidate sessions. Do not cache them across target/access changes.
async function baseline(gateway: Pick<RemoteTypertGatewayTarget, 'open'>, signal: AbortSignal) {
  const lookup = new AbortController()
  const active = AbortSignal.any([signal, lookup.signal, AbortSignal.timeout(5000)])
  let iterator: AsyncIterator<unknown> | undefined
  try {
    const stream = await gateway.open('workspace/follow', { args: {} }, active)
    iterator = stream[Symbol.asyncIterator]()
    const frame = await iterator.next()
    if (!frame.done && previewRecord(frame.value) && frame.value.type === 'baseline') return frame.value.value
  } catch {
    // A failed lookup cannot confer authority. Keep the source Host's error.
  } finally {
    lookup.abort()
    await iterator?.return?.().catch(() => undefined)
    signal.throwIfAborted()
  }
}

function findOwner(value: unknown, source: string, target: NonNullable<ReturnType<typeof absolute>>) {
  if (!previewRecord(value) || !Array.isArray(value.items) || !Array.isArray(value.archivedSessionIds)) return
  const archived = new Set(value.archivedSessionIds)
  if (archived.has(source)) return
  const rows = value.items.flatMap((row: unknown) => {
    if (!previewRecord(row) || !validId(row.workspaceId) || typeof row.path !== 'string' || !Array.isArray(row.sessionIds)) return []
    const root = absolute(row.path.replace(/[\\/]+$/u, ''))
    return root ? [{ id: row.workspaceId, root, sessions: row.sessionIds.filter(validId) }] : []
  })
  const sources = rows.filter(row => row.sessions.includes(source))
  const owners = rows.filter(row => target.key.startsWith(row.root.key + '/'))
    .sort((a, b) => b.root.key.length - a.root.key.length)
  const owner = owners[0]
  // A nested owner with no eligible sessions is a denial, not an invitation
  // to try progressively broader parents or another workspace with that name.
  if (sources.length !== 1 || !owner || owner.id === sources[0].id
    || owners[1]?.root.key === owner.root.key || owners.includes(sources[0])) return
  const sessionId = owner.sessions.find(id => id !== source && !archived.has(id))
  if (!sessionId || rows.some(row => row !== owner && row.sessions.includes(sessionId))) return
  const path = target.path.split('/').slice(owner.root.path.split('/').length).join('/')
  return { sessionId, path }
}

/** Resolve one retry, never an expansion of the Host's filesystem policy. */
export async function workspacePreviewRoute(
  gateway: Pick<RemoteTypertGatewayTarget, 'open'>,
  endpoint: string,
  payload: unknown,
  failure: unknown,
  signal: AbortSignal,
) {
  // 'outside-root' alone also covers protected files and unavailable attachments.
  if (!previewRecord(failure) || failure.code !== 'WORKSPACE_PATH_DENIED'
    || failure.message !== 'The requested workspace path is outside the workspace.'
    || (previewRecord(failure.details) && failure.details.reason !== undefined && failure.details.reason !== 'outside-root')) return
  if (!previewRecord(payload) || Object.keys(payload).length !== 1 || !previewRecord(payload.args)) return
  const args = payload.args
  const scopes = ['workspaceFileScopeId', 'sessionId', 'agentId'].filter(key => Object.hasOwn(args, key))
  const source = args[scopes[0]]
  if (scopes.length !== 1 || !validId(source) || typeof args.path !== 'string') return
  const allowed = [scopes[0], 'path', 'range', 'offset', 'length', 'limit', 'options', 'baseFile', 'priority']
  if (Object.keys(args).some(key => !allowed.includes(key))) return
  const options = args.options === undefined ? {} : args.options
  if (!previewRecord(options) || Object.keys(options).some(key => key !== 'range' && key !== 'baseFile')) return
  if (args.baseFile !== undefined && options.baseFile !== undefined) return
  const base = args.baseFile === undefined ? options.baseFile : args.baseFile
  const target = absolute(base === undefined ? args.path : base)
  if (!target) return
  let expected = target.path
  if (base !== undefined) {
    if (endpoint !== 'workspaceFiles/readBytes') return
    const relative = target.windows ? args.path.replaceAll('\\', '/') : args.path
    if (/^[a-z][a-z\d+.-]*:/iu.test(relative) || !safeSegments(relative, target.windows)) return
    expected = target.path.slice(0, target.path.lastIndexOf('/') + 1) + relative
  }
  signal.throwIfAborted()
  const owner = findOwner(await baseline(gateway, signal), source, target)
  if (!owner) return
  const next: RecordValue = { ...args, [scopes[0]]: owner.sessionId }
  if (base === undefined) next.path = owner.path
  else if (args.baseFile !== undefined) next.baseFile = owner.path
  else next.options = { ...options, baseFile: owner.path }
  return { ...owner, expected, payload: { args: next } }
}
