import { Buffer } from 'node:buffer'
import type { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import { spawnCommandAsync } from '../acp/windows-spawn.js'
import type { SafeLogger } from '../logging.js'
import { CodexAppServerClient, type CodexAppServerLike, type ConnectCodexFrames } from './app-server.js'

/**
 * The official proxy relays raw control-socket bytes, including the WebSocket
 * upgrade. The URL supplies only the Host header. The connection is always
 * the proxy's stdio, never a TCP listener, a network proxy or a second server.
 */
const connectProxy: ConnectCodexFrames = (child, maxPayload, receive, disconnected) => {
  const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin })
  // ws types createConnection as net.connect, but accepts a Duplex transport.
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => pipe as Socket,
    perMessageDeflate: false,
    followRedirects: false,
    maxPayload,
  })
  pipe.on('error', disconnected)
  ws.on('error', disconnected)
  ws.on('close', disconnected)
  ws.on('message', (frame, binary) => {
    if (binary || !Buffer.isBuffer(frame)) return disconnected()
    receive(frame)
  })
  return {
    send(json) {
      const write = () => ws.send(json, error => { if (error) disconnected() })
      // Only initialize can be pending here. Its normal RPC deadline also
      // bounds the upgrade, and a lost connection never replays a request.
      if (ws.readyState === WebSocket.CONNECTING) ws.once('open', write)
      else if (ws.readyState === WebSocket.OPEN) write()
      else disconnected()
    },
    close() {
      ws.terminate()
      pipe.destroy()
    },
  }
}

/** Attach only to the user's existing local daemon. We own just the proxy. */
export function createDaemonClient(binary: string, logger?: SafeLogger): CodexAppServerLike {
  return new CodexAppServerClient(binary, logger, (command, signal) =>
    spawnCommandAsync(command, ['app-server', 'proxy'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }, { signal }), connectProxy)
}
