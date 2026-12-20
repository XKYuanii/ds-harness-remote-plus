import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import { createRpcRequest, decodeMessage, encodeMessage, type EventPayload, type RpcMethod, type RpcResponsePayload } from '@ds-harness-remote/protocol'
import { expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import { RpcRouter } from '../src/rpc-router.js'
import { createWorkspaceFixture } from './workspace-fixture.js'

it('routes a trace image through the stock Host RPC router and file policy, including a ranged read', async () => {
  const base = await createWorkspaceFixture('.remote-preview-')
  const chat = join(base, 'chat')
  const docs = join(base, 'docs')
  const image = join(docs, 'trace.png')
  await mkdir(chat)
  await mkdir(docs)
  await writeFile(image, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))
  await writeFile(join(chat, 'trace.png'), 'wrong file')
  // Outside the Host's ordinary home-file read grant on all platforms.
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', chat)
  const items = [
    { workspaceId: 'chat', title: 'Chat', path: chat, sessionIds: ['s1'] },
    { workspaceId: 'docs', title: 'Docs', path: docs, sessionIds: ['s2'] },
  ]
  const listeners = new Set<(event: EventPayload) => void>()
  const bridge = new HarnessRemoteBridge({
    supportsCarrier: true,
    invoke: async () => undefined,
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    open: async endpoint => (async function* () {
      expect(endpoint).toBe('workspace/follow')
      yield { type: 'baseline', value: { items, archivedSessionIds: [], pinnedSessionIds: [] } }
    })(),
    dispatch: async (endpoint, payload) => {
      const { args } = payload as { args: {
        workspaceFileScopeId: string; path: string; options?: { range?: { offset: number; length: number } }
      } }
      expect(args.workspaceFileScopeId).toBe('s2')
      expect(args.path).toBe('trace.png')
      const identity = { absolutePath: image, version: 'v1', bytes: 8 }
      if (endpoint === 'workspaceFiles/stat') return { ok: true, value: identity }
      expect(endpoint).toBe('workspaceFiles/readBytes')
      const { offset, length } = args.options?.range ?? { offset: 0, length: identity.bytes }
      const data = (await readFile(image)).subarray(offset, offset + length)
      return {
        ok: true, value: { ...identity, offset, eof: offset + length === identity.bytes, data },
        attachments: [{ path: ['data'], bytes: data }],
      }
    },
  }, async (event, data) => {
    for (const listener of listeners) listener({ event, data })
  }, undefined, '0.3.0-rc.3', undefined, undefined, async id => items.find(row => row.sessionIds.includes(id))?.path)
  const router = new RpcRouter(undefined, undefined, undefined, bridge)
  const client = {
    onEvent: (listener: (event: EventPayload) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onClose: () => () => undefined,
    rpc: async (method: RpcMethod, params: unknown) => {
      const response = decodeMessage(encodeMessage(await router.handle(createRpcRequest(method, params))))
      if (response.type === 'rpc.error') throw Object.assign(new Error(), response.payload)
      return (response.payload as RpcResponsePayload).result
    },
  } as unknown as RemoteClientCore
  try {
    const signal = new AbortController().signal
    const plain = new RemoteTypertGateway(client)
    const args = { workspaceFileScopeId: 's1', path: image }
    await expect(plain.invoke({ namespace: 'workspaceFiles', method: 'stat', args, signal }))
      .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    const desktop = new RemoteTypertGateway(client, undefined, undefined, true, undefined, true)
    await expect(desktop.resolveWorkspaceFile('s1', image, signal)).resolves.toMatchObject({
      sessionId: 's2', path: 'trace.png', absolutePath: image, bytes: 8,
    })
    await expect(desktop.invoke({ namespace: 'workspaceFiles', method: 'readBytes', signal,
      args: { ...args, options: { range: { offset: 1, length: 3 } } },
    })).resolves.toMatchObject({ data: new Uint8Array([80, 78, 71]), offset: 1, eof: false })
    await expect(desktop.invoke({ namespace: 'workspaceFiles', method: 'readBytes', signal,
      args: { ...args, options: {} },
    })).resolves.toMatchObject({ data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), eof: true })
    expect(listeners.size).toBe(0)
  } finally {
    vi.unstubAllEnvs()
    await bridge.closeAll()
  }
})
