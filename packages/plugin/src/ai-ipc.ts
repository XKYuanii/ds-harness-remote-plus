import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const maxBytes = 32 * 1024 * 1024
const windows = process.platform === 'win32'
const run = promisify(execFile)
const publicErrors = new Set([
  'INVALID_CURSOR', 'INVALID_REQUEST', 'INVALID_SNAPSHOT', 'OPERATION_CONFLICT',
  'SESSION_NOT_IN_WORKSPACE', 'SESSION_STREAM_CLOSED', 'WORKSPACE_NOT_FOUND', 'UPLOAD_FAILED',
])
type Handler = (input: unknown, signal: AbortSignal) => Promise<unknown>

// Node's mode bits alone cannot create a private Windows directory.
async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const stat = await lstat(directory)
  if (!stat.isDirectory()) throw new Error('BRIDGE_DIRECTORY')
  if (!windows) {
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error('BRIDGE_DIRECTORY')
    return
  }
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const options = { windowsHide: true, timeout: 5000 }
  const { stdout } = await run(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
  const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('BRIDGE_DIRECTORY')
  await run(join(system, 'icacls.exe'), [directory, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'], options)
}

function read(socket: Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function finish(value?: Buffer) {
      socket.off('readable', check)
      socket.off('close', closed)
      socket.off('end', closed)
      if (value) resolve(value)
      else reject(new Error('BRIDGE_CLOSED'))
    }
    function closed() { finish() }
    function check() {
      const chunk: Buffer | null = socket.read(size)
      if (chunk) finish(chunk)
      else if (socket.destroyed || socket.readableEnded) closed()
    }
    socket.on('readable', check).once('close', closed).once('end', closed)
    check()
  })
}

// Exactly one operation per socket. The client checks the host's proof before
// sending content. Neither the locator key nor a reusable proof leaves the user.
async function serve(socket: Socket, key: Buffer, handle: Handler, signal: AbortSignal): Promise<void> {
  const client = await read(socket, 32)
  const server = randomBytes(32)
  const proof = (role: string) => createHmac('sha256', key).update(role).update(client).update(server).digest()
  socket.write(Buffer.concat([server, proof('host')]))
  const header = await read(socket, 36)
  const size = header.readUInt32BE(32)
  if (!timingSafeEqual(header.subarray(0, 32), proof('client')) || !size || size > maxBytes) {
    socket.destroy()
    return
  }
  socket.setTimeout(90_000)
  const request: unknown = JSON.parse((await read(socket, size)).toString('utf8'))
  signal.throwIfAborted()
  let response: string
  try {
    const value = await handle(request, signal)
    response = JSON.stringify({ ok: true, value })
  } catch (error: unknown) {
    // Never forward exception text, which may contain local paths or user data.
    const code = error instanceof Error && publicErrors.has(error.message) ? error.message
      : error instanceof Error && 'code' in error ? error.code : undefined
    response = JSON.stringify({
      ok: false,
      code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'BRIDGE_UNKNOWN',
    })
  }
  if (Buffer.byteLength(response) > maxBytes) response = '{"ok":false,"code":"BRIDGE_RESPONSE_TOO_LARGE"}'
  if (!signal.aborted) socket.end(response)
}

export async function startAiIpc(
  handler: Handler,
  directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'remote-ai'),
): Promise<() => void> {
  await privateDirectory(directory).catch(() => { throw new Error('BRIDGE_DIRECTORY') })
  const id = randomBytes(16).toString('hex')
  const key = randomBytes(32)
  const address = windows ? '\\\\.\\pipe\\dsh-ai-' + id : join(directory, id.slice(0, 16) + '.sock')
  if (!windows && Buffer.byteLength(address) > 103) throw new Error('BRIDGE_DIRECTORY_TOO_LONG')
  const locator = join(directory, 'endpoint.json')
  const temporary = join(directory, id + '.tmp')
  const record = JSON.stringify({ id, key: key.toString('hex') })
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    const abort = new AbortController()
    const timer = setTimeout(() => socket.destroy(), 95_000)
    timer.unref()
    socket.once('close', () => {
      clearTimeout(timer)
      sockets.delete(socket)
      abort.abort()
    })
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    void serve(socket, key, handler, abort.signal).catch(() => socket.destroy())
  })
  server.maxConnections = 16
  let disposed = false
  function stop() {
    if (disposed) return
    disposed = true
    server.close()
    for (const socket of sockets) socket.destroy()
    try {
      if (readFileSync(locator, 'utf8') === record) unlinkSync(locator)
    } catch { /* already removed or superseded */ }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ path: address }, () => {
        server.off('error', reject)
        server.on('error', stop)
        resolve()
      })
    })
    server.unref()
    await writeFile(temporary, record, { mode: 0o600, flag: 'wx' })
    await rename(temporary, locator)
    return stop
  } catch {
    stop()
    await unlink(temporary).catch(() => {})
    throw new Error('BRIDGE_UNAVAILABLE')
  }
}
