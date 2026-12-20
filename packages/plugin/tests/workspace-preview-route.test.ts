import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import { BINARY_WORKSPACE_READ_CAPABILITY, MAX_COMPLETE_WORKSPACE_READ_BYTES } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'

const denied = {
  ok: false,
  error: {
    code: 'WORKSPACE_PATH_DENIED',
    message: 'The requested workspace path is outside the workspace.',
    details: { reason: 'outside-root' },
  },
}
const source = { workspaceId: 'a', path: 'D:\\projects\\chat', sessionIds: ['source'] }
const owner = { workspaceId: 'b', path: 'd:\\Projects\\docs\\', sessionIds: ['archived', 'owner'] }
const baseline = { items: [source, owner], archivedSessionIds: ['archived'] }
const file = { absolutePath: 'D:\\projects\\docs\\demo.js', version: 'v1', bytes: 12 }
const request = { workspaceFileScopeId: 'source', path: 'D:/projects/DOCS/demo.js' }
const signal = new AbortController().signal

function fixture(value = baseline, desktopFiles = true) {
  const rpc = vi.fn()
  const gateway = new RemoteTypertGateway({ rpc } as unknown as RemoteClientCore, undefined, undefined, false, undefined, desktopFiles)
  const open = vi.spyOn(gateway, 'open').mockImplementation(async () => (async function* () {
    yield { type: 'baseline', value }
  })())
  return { rpc, open, gateway }
}

describe('Desktop workspace preview routing', () => {
  it('resolves downloads via stat only and closes the filtered baseline stream', async () => {
    const { gateway, rpc, open } = fixture()
    rpc.mockRejectedValueOnce(Object.assign(new Error(), denied.error)).mockResolvedValueOnce({ ok: true, value: file })
    await expect(gateway.resolveWorkspaceFile('source', request.path, signal)).resolves.toEqual({
      sessionId: 'owner', path: 'demo.js', ...file,
    })
    expect(rpc.mock.calls.map(call => call[1])).toEqual([
      { endpoint: 'workspaceFiles/stat', payload: { args: request } },
      { endpoint: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: 'owner', path: 'demo.js' } } },
    ])
    expect(open).toHaveBeenCalledWith('workspace/follow', { args: {} }, expect.any(AbortSignal))
    expect(open.mock.calls[0][2].aborted).toBe(true)
  })

  it('keeps the native session on success and leaves background tools scoped', async () => {
    const { gateway, rpc, open } = fixture()
    rpc.mockResolvedValue({ ok: true, value: file })
    await expect(gateway.resolveWorkspaceFile('source', request.path, signal)).resolves.toEqual({
      sessionId: 'source', path: request.path, ...file,
    })
    expect(open).not.toHaveBeenCalled()
    const tool = fixture(baseline, false)
    tool.rpc.mockResolvedValue(denied)
    await expect(tool.gateway.dispatch('workspaceFiles/read', { args: request }, signal)).resolves.toEqual(denied)
    expect(tool.open).not.toHaveBeenCalled()
  })

  it('preserves page, byte window and Office arguments while resolving an absolute link', async () => {
    for (const [endpoint, extra] of [
      ['workspaceFiles/read', { range: { offset: 8, limit: 40 } }],
      ['workspaceFiles/readBytes', { options: { range: { offset: 2, length: 3 } } }],
      ['officeKit/render', { priority: 'background' }],
      ['officeToPdf/render', { priority: 'background' }],
      ['workspaceFiles/readAll', {}],
      ['workspaceFiles/readRelated', {}],
    ] as const) {
      const { gateway, rpc } = fixture()
      rpc.mockResolvedValueOnce(denied).mockResolvedValueOnce({ ok: true, value: file })
      await expect(gateway.dispatch(endpoint, { args: { ...request, ...extra } }, signal)).resolves.toEqual({ ok: true, value: file })
      expect(rpc.mock.calls[1][1]).toEqual({ endpoint, payload: { args: {
        workspaceFileScopeId: 'owner', path: 'demo.js', ...extra,
      } } })
    }
  })

  it('uses the native binary reader for trace images and resolves a relative resource against its base document', async () => {
    const { gateway, rpc } = fixture()
    const image = { ...file, absolutePath: 'D:/projects/docs/img/image.png', data: 'AQI=' }
    rpc.mockResolvedValueOnce({ capabilities: [BINARY_WORKSPACE_READ_CAPABILITY] })
      .mockRejectedValueOnce(Object.assign(new Error(), denied.error))
      .mockResolvedValueOnce({ kind: 'inline', response: { ok: true, value: image } })
    const args = { ...request, path: image.absolutePath, options: {} }
    await expect(gateway.dispatch('workspaceFiles/readBytes', { args }, signal))
      .resolves.toMatchObject({ ok: true, value: { data: new Uint8Array([1, 2]) } })
    expect(rpc.mock.calls[2].slice(0, 2)).toEqual(['workspace.read.binary.open', { payload: {
      args: { workspaceFileScopeId: 'owner', path: 'img/image.png', options: {} },
    } }])
    const range = { offset: 0, length: 2 }
    rpc.mockResolvedValueOnce(denied).mockResolvedValueOnce({ ok: true, value: image })
    await expect(gateway.dispatch('workspaceFiles/readBytes', { args: {
      ...request, path: 'img/image.png', options: { range, baseFile: 'D:/projects/docs/index.html' },
    } }, signal)).resolves.toMatchObject({ ok: true })
    expect(rpc.mock.calls[4][1].payload.args).toEqual({
      workspaceFileScopeId: 'owner', path: 'img/image.png', options: { range, baseFile: 'index.html' },
    })
  })

  it('rejects unsafe arguments, protected paths, other errors and non-read endpoints without querying other sessions', async () => {
    const { gateway, rpc, open } = fixture()
    const paths = ['demo.js', 'D:/projects/docs/../demo.js', 'D:demo.js', 'D:/projects/docs/a:b',
      '//host/share/file', '\\\\?\\D:\\projects\\docs\\f', 'D:/projects/docs/con.txt']
    for (const args of [...paths.map(path => ({ ...request, path })), { ...request, sessionId: 'other' },
      { ...request, request: {} }, { ...request, baseFile: request.path }]) {
      rpc.mockResolvedValueOnce(denied)
      await expect(gateway.dispatch('workspaceFiles/read', { args }, signal)).resolves.toEqual(denied)
    }
    for (const error of [
      { ...denied.error, details: { reason: 'symlink' } },
      { ...denied.error, message: 'The requested workspace path is protected.' },
      { ...denied.error, code: 'WORKSPACE_UNAVAILABLE' },
    ]) {
      rpc.mockResolvedValueOnce({ ok: false, error })
      await expect(gateway.dispatch('workspaceFiles/stat', { args: request }, signal)).resolves.toEqual({ ok: false, error })
    }
    rpc.mockResolvedValueOnce(denied)
    await expect(gateway.dispatch('workspaceFiles/list', { args: request }, signal)).resolves.toEqual(denied)
    expect(open).not.toHaveBeenCalled()
  })

  it('never falls back to an ancestor or a different target after a missing, ambiguous or ineligible owner', async () => {
    for (const items of [
      [owner], [source, { ...owner, path: 'D:/projects/doc' }], [source, { ...owner, path: 'D:/' }],
      [source, owner, { ...owner, workspaceId: 'duplicate' }],
      [source, { ...owner, path: 'D:/projects' }, { ...owner, workspaceId: 'c', sessionIds: ['archived'] }],
    ]) {
      const { gateway, rpc } = fixture({ ...baseline, items })
      rpc.mockResolvedValue(denied)
      await expect(gateway.dispatch('workspaceFiles/stat', { args: request }, signal)).resolves.toEqual(denied)
      expect(rpc).toHaveBeenCalledTimes(1)
    }
    const { gateway, rpc } = fixture()
    rpc.mockResolvedValueOnce(denied).mockResolvedValueOnce({ ok: true, value: { ...file, absolutePath: 'D:/elsewhere/demo.js' } })
    await expect(gateway.dispatch('workspaceFiles/stat', { args: request }, signal)).resolves.toEqual(denied)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('honors cancellation and limits inline full reads without blocking byte windows', async () => {
    const { gateway, rpc, open } = fixture()
    const controller = new AbortController()
    open.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('closed')
    })
    rpc.mockResolvedValueOnce(denied)
    await expect(gateway.dispatch('workspaceFiles/stat', { args: request }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(rpc).toHaveBeenCalledTimes(1)
    const large = { ok: true, value: { ...file, bytes: MAX_COMPLETE_WORKSPACE_READ_BYTES + 1 } }
    rpc.mockResolvedValueOnce({ capabilities: [] }).mockResolvedValue(large)
    await expect(gateway.dispatch('workspaceFiles/readBytes', { args: request }, signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'WORKSPACE_TOO_LARGE' } })
    await expect(gateway.dispatch('workspaceFiles/readBytes', { args: { ...request, range: { offset: 1, length: 3 } } }, signal))
      .resolves.toEqual(large)
  })
})
