import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Duplex, PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import * as windows from '../src/acp/windows-spawn.js'
import { createDaemonClient } from '../src/codex/daemon-client.js'

afterEach(() => { vi.restoreAllMocks() })

function mockProxy() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const process = Object.assign(new EventEmitter(), {
    pid: 1212, stdin, stdout, stderr: new PassThrough(),
    kill: vi.fn(() => process.emit('exit', 0, null)),
  })
  const spawn = vi.spyOn(windows, 'spawnCommandAsync').mockResolvedValue(process as unknown as ChildProcessWithoutNullStreams)
  const stream = Duplex.from({ readable: stdin, writable: stdout })
  // Our mock peer observes an abort when a client terminates mid-upgrade.
  stream.on('error', error => {
    if ((error as NodeJS.ErrnoException).code !== 'ABORT_ERR') throw error
  })
  return { spawn, process, stream }
}

describe('Codex daemon transport', () => {
  it('upgrades the proxy pipes, correlates RPC and stops only the proxy on disconnect', async () => {
    const { process, spawn, stream } = mockProxy()
    // The server gets a pair of in-memory pipes, never a listening port.
    const server = createServer()
    const frames = new WebSocketServer({ server })
    const outbound: Array<{ id?: number; method: string; params: unknown }> = []
    frames.on('connection', ws => {
      ws.on('message', data => {
        const msg = JSON.parse(data.toString())
        outbound.push(msg)
        if (msg.method === 'initialize') ws.send(JSON.stringify({ id: msg.id, result: {} }))
        if (msg.method === 'thread/loaded/list') {
          ws.send(JSON.stringify({ method: 'turn/started', params: { threadId: 't' } }))
          ws.send(JSON.stringify({ id: msg.id, result: { data: ['t'] } }))
        }
        if (msg.method === 'turn/start') ws.terminate()
      })
    })
    server.emit('connection', stream)
    const client = createDaemonClient('custom-codex')
    const inbound = vi.fn()
    const disconnected = vi.fn()
    client.onInbound(inbound)
    client.onUnavailable(disconnected)
    try {
      await client.start()
      expect(spawn).toHaveBeenCalledWith('custom-codex', ['app-server', 'proxy'], expect.objectContaining({ windowsHide: true }), expect.anything())
      await expect(client.call('thread/loaded/list', {})).resolves.toEqual({ data: ['t'] })
      expect(outbound[0]).toMatchObject({ method: 'initialize', params: { capabilities: { experimentalApi: true } } })
      expect(outbound[1].method).toBe('initialized')
      expect(inbound).toHaveBeenCalledWith({ kind: 'notification', method: 'turn/started', params: { threadId: 't' } })
      await expect(client.call('turn/start', { threadId: 't' })).rejects.toMatchObject({ code: 'CODEX_APP_SERVER_EXITED' })
      expect(disconnected).toHaveBeenCalledTimes(1)
      expect(client.isReady()).toBe(false)
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(process.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      await client.close()
      frames.close()
      stream.destroy()
    }
  })

  it('fails closed when the existing daemon is absent during the upgrade', async () => {
    const { process, spawn, stream } = mockProxy()
    stream.once('data', () => {
      process.stderr.write('private path')
      process.emit('exit', 1, null)
    })
    const client = createDaemonClient('codex')
    try {
      await expect(client.start()).rejects.toMatchObject({ code: 'CODEX_APP_SERVER_EXITED' })
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(client.isReady()).toBe(false)
      expect(process.kill).not.toHaveBeenCalled()
    } finally {
      await client.close()
      stream.destroy()
    }
  })
})
