import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const targetKeys = ['hostId', 'workspaceId', 'sessionId']
export const controls = createRequire(import.meta.url)('./ai-tools.json')
const addressed = new Set(['send', 'read', 'status', 'wait', 'reply',
  ...Object.keys(controls).filter(name => controls[name].scope === 'session')])
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const addressOf = ({ hostId, workspaceId, sessionId }) => ({ hostId, workspaceId, sessionId })
const filename = name => createHash('sha256').update(name).digest('hex') + '.json'

function alias(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 96 || /[\x00-\x1f\x7f]/u.test(value)) {
    throw Error('INVALID_BINDING')
  }
  return value.trim().normalize('NFC')
}

// The directory is private to the current DSH profile. An alias is data, never a path.
async function bindingStore(directory) {
  const root = join(directory, 'bindings')
  await mkdir(root, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
  for (const dir of [directory, root]) {
    const info = await lstat(dir)
    if (!info.isDirectory() || (process.platform !== 'win32' &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) throw Error('INVALID_BINDING_STORE')
  }
  async function read(file) {
    const path = join(root, file)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 8192) throw Error('INVALID_BINDING')
    const data = JSON.parse(await readFile(path, 'utf8'))
    const binding = alias(data.binding)
    if (filename(binding) !== file || !targetKeys.every(key => isId(data[key]))) throw Error('INVALID_BINDING')
    return { binding, ...addressOf(data) }
  }
  return {
    async list() {
      const bindings = []
      for (const name of await readdir(root)) {
        if (/^[a-f0-9]{64}\.json$/.test(name)) bindings.push(await read(name))
      }
      return { bindings: bindings.sort((a, b) => a.binding.localeCompare(b.binding)) }
    },
    async lookup(binding) {
      try { return await read(filename(binding)) }
      catch (e) { if (e.code === 'ENOENT') throw Error('BINDING_NOT_FOUND'); throw e }
    },
    async save(binding, target) {
      const record = { binding, ...target }
      const file = join(root, filename(binding))
      const tmp = join(root, randomUUID() + '.tmp')
      await writeFile(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      try {
        // Atomic no-clobber across CLI and MCP processes, including simultaneous binds.
        await link(tmp, file)
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        const existing = await read(filename(binding))
        if (!targetKeys.every(k => existing[k] === target[k])) throw Error('BINDING_CONFLICT')
      } finally {
        await unlink(tmp)
      }
      return record
    },
    async remove(binding) {
      try { await unlink(join(root, filename(binding))) }
      catch (e) { if (e.code === 'ENOENT') throw Error('BINDING_NOT_FOUND'); throw e }
      return { binding, removed: true }
    },
  }
}

async function * pages(call, request) {
  let cursor
  const seen = new Set()
  do {
    const page = await call(cursor ? { ...request, cursor } : request)
    yield page
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw Error('INVALID_CURSOR')
    seen.add(cursor)
  } while (cursor)
}

async function search(call, { hostId, workspaceId, query, match, cursor = '0' }) {
  if (!/^\d{1,9}$/.test(cursor)) throw Error('INVALID_CURSOR')
  const needle = query.trim().toLowerCase()
  if (!needle) throw Error('INVALID_REQUEST')
  const spaces = []
  if (workspaceId) spaces.push({ workspaceId })
  else for await (const page of pages(call, { op: 'workspaces', hostId })) spaces.push(...page.workspaces)
  const sessions = []
  let skip = Number(cursor)
  for (const space of spaces) {
    const scope = { hostId, workspaceId: space.workspaceId }
    for await (const page of pages(call, { op: 'sessions', ...scope })) {
      for (const row of page.sessions) {
        const matches = [row.sessionId, row.title].some(s => typeof s === 'string' &&
          (match === 'exact' ? s.toLowerCase() === needle : s.toLowerCase().includes(needle)))
        if (!matches) continue
        if (skip) { skip--; continue }
        if (sessions.length === 100) return { sessions, nextCursor: String(Number(cursor) + sessions.length) }
        sessions.push({ ...row, ...scope, workspaceTitle: space.title })
      }
    }
  }
  return { sessions, nextCursor: null }
}

// Bound the history scan. Never use "the last assistant message" when a prompt
// has not reached the transcript yet or its request ID is outside the window.
async function reply(call, { requestId, timeoutMs = 30000, ...args }) {
  const target = addressOf(args)
  const waited = timeoutMs > 0 ? await call({ op: 'wait', ...target, timeoutMs }) : null
  const messages = []
  let count = 0, bytes = 0, status, truncated = false
  for await (const page of pages(call, { op: 'read', ...target })) {
    status ??= page.status
    for (let i = page.messages.length - 1; i >= 0; i--) {
      const m = page.messages[i]
      if (m.role === 'user') {
        if (m.requestId === requestId) {
          return { status, timedOut: !!waited?.timedOut, found: true, userSeq: m.seq,
            messages: messages.reverse(), truncated }
        }
        messages.length = 0
        bytes = 0
        truncated = false
      } else if (m.role === 'assistant') {
        bytes += Buffer.byteLength(JSON.stringify(m))
        if (bytes > 8 * 1024 * 1024) truncated = true
        else messages.push(m)
      }
    }
    if (++count === 12 && page.nextCursor) { truncated = true; break }
  }
  return { status, timedOut: !!waited?.timedOut, found: false, messages: [], truncated }
}

export function sessionClient(call, directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'remote-ai')) {
  return async request => {
    const { op, binding, ...args } = request
    if (op === 'search') return search(call, args)
    if (op === 'bindings') return (await bindingStore(directory)).list()
    if (op === 'unbind') return (await bindingStore(directory)).remove(alias(binding))
    if (op === 'bind') {
      const name = alias(binding)
      const target = addressOf(args)
      if (!targetKeys.every(k => isId(target[k]))) throw Error('INVALID_TARGET')
      await call({ op: 'status', ...target })
      return (await bindingStore(directory)).save(name, target)
    }
    if (!addressed.has(op)) return call(request)
    if (binding !== undefined) {
      if (targetKeys.some(k => Object.hasOwn(args, k))) throw Error('INVALID_TARGET')
      const record = await (await bindingStore(directory)).lookup(alias(binding))
      Object.assign(args, addressOf(record))
    }
    if (!targetKeys.every(k => isId(args[k]))) throw Error('INVALID_TARGET')
    if (op === 'reply') return reply(call, args)
    return call({ op, ...args })
  }
}
