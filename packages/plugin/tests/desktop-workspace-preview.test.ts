import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'
import { registerControlRoute, type HostWebServerLike } from '../src/control-route.js'
import { DesktopWorkspacePreview, desktopFileAction } from '../src/desktop-workspace-preview.js'
import { createPluginRouteFetch } from '../src/plugin-route-client.js'
import type { TypertGatewayRequest } from '../src/typert-gateway-contract.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const release of cleanup.splice(0)) await release() })

async function fixture(bytes = 14, extension = 'mp4', binaryWorkspaceDownload = true) {
  const remote = {
    target: { deviceId: 'peer' }, features: { binaryWorkspaceDownload }, client: { getStats: () => ({ mode: 'Relay' }) },
  } as unknown as ConnectedRemote
  const file = { bytes, sessionId: 'owner', path: 'clip.' + extension, version: 'v1', absolutePath: '/project/clip.' + extension }
  const selected = vi.fn((): ConnectedRemote | undefined => remote)
  const resolveWorkspaceFile = vi.fn(async () => file)
  const invoke = vi.fn(async (request: TypertGatewayRequest) => {
    const { offset, length } = (request.args.options as { range: { offset: number; length: number } }).range
    return { ...file, offset, data: new Uint8Array(length).fill(17), eof: offset + length === bytes }
  })
  const downloads = { issue: vi.fn(() => ({ ticket: 'once' })), serve: vi.fn(async () => {}) }
  const service = new DesktopWorkspacePreview(selected, () => ({ resolveWorkspaceFile, invoke }), downloads)
  const routes: Parameters<HostWebServerLike['register']>[0][] = []
  const dispose = registerControlRoute({ rpc: { handle: () => { throw new Error('no RPC fallback') } } },
    async () => ({ ok: true, value: {} }), { register(route) { routes.push(route); return () => {} } },
    undefined, undefined, (req, res) => service.serve(req, res))
  const server = createServer((req, res) => { void routes[0].handler(req, res, { principal: String(req.headers['x-role'] || 'owner') }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await dispose()
  })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    + '/ds-harness-remote/workspace.preview/api/file?target=peer&session=source&path=' + encodeURIComponent(file.absolutePath)
  return { url, service, downloads, resolveWorkspaceFile, invoke, file, selected }
}

describe('authenticated desktop preview', () => {
  it('rejects non-owners and stale targets before resolving file metadata', async () => {
    const { url, resolveWorkspaceFile, invoke } = await fixture()
    expect((await fetch(url, { headers: { 'x-role': 'guest' } })).status).toBe(403)
    expect((await fetch(url.replace('target=peer', 'target=other'))).status).toBe(409)
    expect(resolveWorkspaceFile).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('streams just the requested window from the owning workspace, including suffix seeks', async () => {
    const { url, invoke } = await fixture()
    const result = await fetch(url, { headers: { range: 'bytes=3-6' } })
    expect(result.status).toBe(206)
    expect(result.headers.get('content-range')).toBe('bytes 3-6/14')
    expect(result.headers.get('content-type')).toBe('video/mp4')
    expect([...new Uint8Array(await result.arrayBuffer())]).toEqual([17, 17, 17, 17])
    expect(invoke.mock.calls[0][0].args).toEqual({ workspaceFileScopeId: 'owner', path: 'clip.mp4', options: { range: { offset: 3, length: 4 } } })
    const suffix = await fetch(url, { headers: { range: 'bytes=-2' } })
    expect(suffix.headers.get('content-range')).toBe('bytes 12-13/14')
    expect((await suffix.arrayBuffer()).byteLength).toBe(2)
    expect((await fetch(url, { headers: { range: 'bytes=14-' } })).status).toBe(416)
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('keeps HEAD, file information and large automatic image loads free of content reads', async () => {
    const { url, file, invoke, downloads, service } = await fixture(15 * 1024 * 1024, 'png')
    expect((await fetch(url + '&full=1', { method: 'HEAD' })).headers.get('content-length')).toBe(String(file.bytes))
    expect(await (await fetch(url + '&info=1')).json()).toMatchObject({ bytes: file.bytes, absolutePath: file.absolutePath })
    expect((await fetch(url)).status).toBe(413)
    expect(invoke).not.toHaveBeenCalled()
    await service.issue({ targetDeviceId: 'peer', sessionId: 'source', path: file.absolutePath }, new AbortController().signal)
    expect(downloads.issue).toHaveBeenCalledWith({ targetDeviceId: 'peer', sessionId: 'owner', path: file.path })
  })

  it('preserves the connection quota for an older peer without binary download tickets', async () => {
    const { url, invoke } = await fixture(21 * 1024 * 1024, 'zip', false)
    expect((await fetch(url + '&download=1')).status).toBe(413)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('does not serve active content and abandons a lookup when the connection changes', async () => {
    const { url, resolveWorkspaceFile, selected, file, invoke } = await fixture(100, 'html')
    expect((await fetch(url)).status).toBe(415)
    resolveWorkspaceFile.mockImplementationOnce(async () => { selected.mockReturnValue(undefined); return file })
    expect((await fetch(url + '&info=1')).status).toBe(409)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('prevents a stale version from being combined with a newly fetched range', async () => {
    const { url, invoke, file } = await fixture()
    invoke.mockResolvedValueOnce({ ...file, version: 'v2', offset: 0, data: new Uint8Array(file.bytes), eof: true })
    await expect(fetch(url).then(response => response.arrayBuffer())).rejects.toThrow()
  })

  it('keeps desktop file actions local only when the selected target is local', async () => {
    let mode = 'remote'
    const local = vi.fn(() => Response.json({ available: true }))
    const filtered = createPluginRouteFetch(async (input, init) => {
      if (!String(input).endsWith('/ds-harness-remote/status')) return local()
      const { rpcId } = JSON.parse(String(init?.body))
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { mode } } })
    }, 'dsh-app://app/')
    expect(await (await filtered('api/present.host')).json()).toMatchObject({ available: false })
    expect((await filtered('api/present.open', { method: 'POST' })).status).toBe(422)
    expect((await filtered('api/file?path=clip.png')).status).toBe(422)
    expect(local).not.toHaveBeenCalled()
    expect(desktopFileAction('desktopFiles/canOpen')).toEqual({ ok: true, value: false })
    expect(desktopFileAction('session/openWorkspacePath')?.ok).toBe(false)
    expect(desktopFileAction('workspaceFiles/read')).toBeUndefined()
    mode = 'local'
    expect(await (await filtered('api/present.host')).json()).toMatchObject({ available: true })
    expect(local).toHaveBeenCalledOnce()
  })
})
