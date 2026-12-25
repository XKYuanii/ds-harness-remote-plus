import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const maxBytes = 32 * 1024 * 1024

async function endpoint(directory) {
  const file = join(directory, 'endpoint.json')
  const [dir, stat] = await Promise.all([lstat(directory), lstat(file)])
  const windows = process.platform === 'win32'
  if (!dir.isDirectory() || !stat.isFile() || stat.size > 1024 ||
      (!windows && [dir, stat].some(s => s.uid !== process.getuid() || (s.mode & 0o077) !== 0))) {
    throw new Error('BRIDGE_UNAVAILABLE')
  }
  const { id, key } = JSON.parse(await readFile(file, 'utf8'))
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
      typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('BRIDGE_UNAVAILABLE')
  const address = windows ? '\\\\.\\pipe\\dsh-ai-' + id : join(directory, id.slice(0, 16) + '.sock')
  if (!windows && Buffer.byteLength(address) > 103) throw new Error('BRIDGE_UNAVAILABLE')
  return { address, key: Buffer.from(key, 'hex') }
}

// One call, one connection, no retries. A disconnect after the authenticated
// request leaves its outcome unknown; callers can query the original receipt.
export async function callBridge(request, directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'remote-ai')) {
  let payload
  try {
    payload = Buffer.from(JSON.stringify(request))
  } catch {
    throw new Error('BRIDGE_INVALID_REQUEST')
  }
  if (payload.length > maxBytes) throw new Error('BRIDGE_TOO_LARGE')
  let socket, timer, response
  let sent = false
  try {
    const { address, key } = await endpoint(directory)
    socket = createConnection(address)
    timer = setTimeout(() => socket.destroy(), 95_000)
    timer.unref()
    socket.setTimeout(5000, () => socket.destroy())
    const client = randomBytes(32)
    socket.write(client)
    const chunks = []
    let length = 0
    for await (const chunk of socket) {
      length += chunk.length
      if (length > (sent ? maxBytes : 64)) throw new Error()
      chunks.push(chunk)
      if (sent || length !== 64) continue
      const hello = Buffer.concat(chunks)
      const proof = role => createHmac('sha256', key).update(role).update(client).update(hello.subarray(0, 32)).digest()
      if (!timingSafeEqual(hello.subarray(32), proof('host'))) throw new Error()
      const header = Buffer.alloc(36)
      proof('client').copy(header)
      header.writeUInt32BE(payload.length, 32)
      chunks.length = length = 0
      socket.setTimeout(90_000)
      sent = true
      socket.write(header)
      socket.write(payload)
    }
    response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!sent || typeof response?.ok !== 'boolean') throw new Error()
  } catch {
    throw new Error(sent ? 'BRIDGE_UNKNOWN' : 'BRIDGE_UNAVAILABLE')
  } finally {
    clearTimeout(timer)
    socket?.destroy()
  }
  if (!response.ok) {
    const code = response.code
    throw new Error(typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'BRIDGE_UNKNOWN')
  }
  return response.value
}
