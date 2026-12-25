import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startAiIpc } from '../src/ai-ipc.js'

const clientPath = '../bin/ai-client.mjs'
const { callBridge } = await import(clientPath) as {
  callBridge(request: unknown, directory: string): Promise<unknown>
}

it('passes a multi-frame payload exactly once, rejects unauthenticated clients, and rotates the endpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ai-'))
  const locator = join(directory, 'endpoint.json')
  const calls = vi.fn(async (request: unknown) => request)
  const close: Array<() => void> = []
  try {
    const stop = await startAiIpc(calls, directory)
    close.push(stop)
    const message = { text: ' 文本 \r\n🔖\n ', attachments: [{ data: 'x'.repeat(220_000) }] }
    expect(await callBridge(message, directory)).toEqual(message)
    const descriptor = JSON.parse(await readFile(locator, 'utf8'))
    await writeFile(locator, JSON.stringify({ ...descriptor, key: '00'.repeat(32) }))
    await expect(callBridge(message, directory)).rejects.toThrow('BRIDGE_UNAVAILABLE')
    expect(calls).toHaveBeenCalledTimes(1)

    const replacement = await startAiIpc(async () => { throw new Error('private data') }, directory)
    close.push(replacement)
    stop()
    await expect(callBridge(message, directory)).rejects.toThrow('BRIDGE_UNKNOWN')
    replacement()
    await expect(callBridge(message, directory)).rejects.toThrow('BRIDGE_UNAVAILABLE')
  } finally {
    for (const dispose of close) dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)
