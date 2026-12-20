import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable as PreviewStream } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { ConnectedRemote } from './client-runtime-contract.js'
import type { DesktopWorkspaceDownload } from './desktop-workspace-download.js'
import type { RemoteTypertGateway } from './remote-typert-gateway.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { workspaceDownloadFileSchema } from './workspace-download-peer.js'

type PreviewGateway = Pick<RemoteTypertGateway, 'resolveWorkspaceFile' | 'invoke'>
type FileInfo = Awaited<ReturnType<PreviewGateway['resolveWorkspaceFile']>>
const requestFile = workspaceDownloadFileSchema.extend({ targetDeviceId: z.string().min(1).max(512) })
const block = z.object({
  absolutePath: z.string(), version: z.string(), bytes: z.number(), offset: z.number(),
  data: z.instanceof(Uint8Array), eof: z.boolean(),
})
const inlineTypes = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon', apng: 'image/apng',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', webm: 'video/webm', mp4: 'video/mp4',
  m4v: 'video/mp4', ogv: 'video/ogg', mov: 'video/quicktime', mkv: 'video/x-matroska',
}))
const imageLimit = 10 * 1024 * 1024
const blockBytes = 256 * 1024

export function desktopFileAction(endpoint: string): TypertRpcResult | undefined {
  switch (endpoint) {
    case 'session/canOpenWorkspacePath':
    case 'desktopFiles/canOpen': return { ok: true, value: false }
    case 'session/workspacePathApplications':
    case 'desktopFiles/applications': return { ok: true, value: [] }
    case 'session/openWorkspacePath':
    case 'desktopFiles/open':
    case 'desktopFiles/reveal':
      return { ok: false, error: { code: 'unavailable', message: 'Use the remote preview or download a local copy.', details: {} } }
    default: return undefined
  }
}

// A single inclusive HTTP range. Multi-range bodies are not needed by Chromium media elements.
function byteRange(header: string | undefined, size: number) {
  if (header === undefined) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim())
  if (!match || size === 0 || (!match[1] && !match[2])) return
  const left = Number(match[1])
  const right = Number(match[2])
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return
  const start = match[1] ? left : Math.max(0, size - right)
  const end = match[1] && match[2] ? Math.min(size - 1, right) : size - 1
  if (start <= end) return { start, end }
}

async function* readBlocks(gateway: PreviewGateway, file: FileInfo, start: number, end: number,
  signal: AbortSignal, check: () => void) {
  for (let offset = start; offset <= end;) {
    check()
    const length = Math.min(blockBytes, end - offset + 1)
    const chunk = block.parse(await gateway.invoke({
      namespace: 'workspaceFiles', method: 'readBytes', signal,
      args: { workspaceFileScopeId: file.sessionId, path: file.path, options: { range: { offset, length } } },
    }))
    check()
    if (chunk.absolutePath !== file.absolutePath || chunk.version !== file.version || chunk.bytes !== file.bytes
      || chunk.offset !== offset || chunk.data.length !== length || chunk.eof !== (offset + length === file.bytes)) {
      throw new Error('Remote file changed during preview.')
    }
    offset += length
    yield chunk.data
  }
}

/** Controller-only, behind the existing owner-authenticated control route. Never resolves local paths. */
export class DesktopWorkspacePreview {
  constructor(
    private readonly selected: () => ConnectedRemote | undefined,
    private readonly gateway: (remote: ConnectedRemote) => PreviewGateway,
    private readonly downloads: Pick<DesktopWorkspaceDownload, 'issue' | 'serve'>,
  ) {}

  async issue(input: unknown, signal: AbortSignal) {
    const spec = requestFile.parse(input)
    const remote = this.selected()
    if (!remote || remote.target.deviceId !== spec.targetDeviceId) throw new Error('Remote selection changed.')
    if (!/^(?:[a-z]:[\\/]|\/)/iu.test(spec.path)) {
      return this.downloads.issue(spec)
    }
    const file = await this.gateway(remote).resolveWorkspaceFile(spec.sessionId, spec.path, signal)
    signal.throwIfAborted()
    if (remote !== this.selected()) throw new Error('Remote selection changed.')
    return this.downloads.issue({ targetDeviceId: spec.targetDeviceId, sessionId: file.sessionId, path: file.path })
  }

  async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    const params = new URL(req.url ?? '/', 'http://dsh.internal').searchParams
    const spec = requestFile.safeParse({ targetDeviceId: params.get('target'), sessionId: params.get('session'), path: params.get('path') })
    if (!spec.success) { res.writeHead(400).end(); return }
    const remote = this.selected()
    if (!remote || remote.target.deviceId !== spec.data.targetDeviceId) { res.writeHead(409).end(); return }
    const controller = new AbortController()
    const abort = () => controller.abort()
    const check = () => {
      controller.signal.throwIfAborted()
      if (remote !== this.selected()) throw new Error('Remote selection changed.')
    }
    res.once('close', abort)
    try {
      const gateway = this.gateway(remote)
      const file = await gateway.resolveWorkspaceFile(spec.data.sessionId, spec.data.path, controller.signal)
      check()
      const { bytes, absolutePath, version } = file
      if (params.get('info') === '1') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ bytes, absolutePath, version }))
        return
      }
      const download = params.get('download') === '1'
      if (download && remote.features.binaryWorkspaceDownload && req.method === 'GET') {
        const { ticket } = this.downloads.issue({ targetDeviceId: spec.data.targetDeviceId, sessionId: file.sessionId, path: file.path })
        await this.downloads.serve(ticket, res)
        return
      }
      const name = absolutePath.split(/[\\/]/u).pop() ?? ''
      const type = download ? 'application/octet-stream' : inlineTypes.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase())
      if (!type) { res.writeHead(415).end(); return }
      if (type.startsWith('image/') && bytes > imageLimit && params.get('full') !== '1') { res.writeHead(413).end(); return }
      // Ranged streaming does not grant an unlimited whole-file download on older peers.
      const withinLimit = () => (!download && !type.startsWith('image/'))
        || bytes <= workspaceUploadMaxBytes(remote.client.getStats().mode, remote.features.memberRelayUpload)
      if (!withinLimit()) { res.writeHead(413).end(); return }
      if (download) {
        const encoded = encodeURIComponent(name || 'download').replace(/['()*]/gu, c => '%' + c.charCodeAt(0).toString(16))
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encoded)
      }
      res.setHeader('Accept-Ranges', 'bytes')
      const range = byteRange(req.headers.range, bytes)
      if (!range) { res.writeHead(416, { 'Content-Range': 'bytes */' + bytes }).end(); return }
      const { start, end } = range
      if (req.headers.range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes)
      res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type': type, 'Content-Length': end - start + 1 })
      if (req.method === 'HEAD' || !bytes) { res.end(); return }
      const blocks = readBlocks(gateway, file, start, end, controller.signal, () => {
        check()
        if (!withinLimit()) throw new Error('Remote transfer limit changed.')
      })
      await pipeline(PreviewStream.from(blocks, { objectMode: false, highWaterMark: 1 }), res, { signal: controller.signal })
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(remote !== this.selected() ? 409 : 404).end()
      else if (!res.destroyed) res.destroy()
    } finally {
      res.off('close', abort)
    }
  }
}
