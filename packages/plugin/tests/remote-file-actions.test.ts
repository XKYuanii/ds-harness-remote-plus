import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileUrl, remoteFile, sidebarTarget } from '../src/client/remote-file.js'
import { installRemoteDrag, installRemoteSidebar, remoteFolder, type FileHost } from '../src/client/remote-file-sidebar.js'
import { installWorkspaceDownload, selectedFilePath, type WorkspaceDownloadMenus } from '../src/client/workspace-download.js'
import type { RemoteStatus } from '../src/client/types.js'
import type { StatusFeed } from '../src/status-stream.js'

const file = { sessionId: 'first', path: 'D:/folder one/帧 #1.png', targetDeviceId: 'peer' }

function connection() {
  let state = { mode: 'remote', backend: 'harness', connected: true, connectedTargetDeviceId: 'peer', binaryWorkspaceDownload: true } as RemoteStatus
  const listeners = new Set<(value: RemoteStatus) => void>()
  const feed: StatusFeed<RemoteStatus> = {
    getSnapshot: () => state, close: () => listeners.clear(),
    subscribe: fn => { listeners.add(fn); fn(state); return () => listeners.delete(fn) },
  }
  return { feed, change: (next: Partial<RemoteStatus>) => {
    state = { ...state, ...next }
    for (const fn of listeners) fn(state)
  } }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('desktop remote file actions', () => {
  it('binds a Sidebar file and the preview URL to a single device and session', () => {
    vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
    const source = sidebarTarget('dsh-resource://file/session/first/D:/folder%20one/帧%20%231.png', 'first')
    expect(remoteFile(source!, 'peer')).toEqual(file)
    expect(sidebarTarget('dsh-resource://file/session/first/different.mp4', 'other')).toBeUndefined()
    expect(sidebarTarget('dsh-resource://file/absolute/media/a%20b.mp4', 'first')?.path).toBe('/media/a b.mp4')
    const url = fileUrl(file, 'full')
    expect(remoteFile({ url }, 'peer')).toEqual(file)
    expect(remoteFile({ ...file, url }, 'next')).toBeUndefined()
    expect(remoteFile({ url, sessionId: 'next' }, 'peer')).toBeUndefined()
    expect(remoteFile({ url: url.replace('dsh-app://app/', 'https://example.org/') }, 'peer')).toBeUndefined()
  })

  it('accepts one selected output path without treating commands, traversal, shares or URLs as files', () => {
    expect(selectedFilePath('"D:\\Example Work\\frame.jpg"')).toBe('D:\\Example Work\\frame.jpg')
    expect(selectedFilePath('/work/report.md')).toBe('/work/report.md')
    expect(selectedFilePath('src/code.js')).toBe('src/code.js')
    for (const text of ['type file.md', 'https://host/image.png', 'a.md\nb.md', '../config.ini', '\\\\device\\file.js']) {
      expect(selectedFilePath(text)).toBeUndefined()
    }
  })

  it('routes only to the active remote file tree and rechecks it after a session switch', () => {
    let session = 'first'
    const openTab = vi.fn()
    const tree = { mounted: { getSnapshot: () => session }, openTab }
    const sessions = { list: { getSnapshot: () => ({ byId: { first: { cwd: 'D:/work' } } }) } }
    const host = { ctx: { get: (name: string) => name === 'sidebarRight' ? tree : sessions } } as unknown as FileHost
    expect(remoteFolder(host, 'first', 'D:/workspace/')).toBeUndefined()
    const reveal = remoteFolder(host, 'first', 'D:/work/docs/')!
    reveal()
    expect(openTab).toHaveBeenCalledWith('files', { params: { path: 'D:/work/docs/' } })
    session = 'other'
    expect(reveal).toThrow()
    expect(openTab).toHaveBeenCalledTimes(1)
  })

  it('mounts a remote media source without reading the recording and cancels on teardown', async () => {
    const { feed, change } = connection()
    const fetch = vi.fn(async (_url: string) => Response.json({ absolutePath: '/clips/sample.mp4', bytes: 2 ** 31, version: 'v1' }))
    vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
    vi.stubGlobal('window', { fetch, AbortController })
    const release = vi.fn()
    const registry = { register: vi.fn(() => release) }
    const media = { src: '', pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn() }
    let dispose: (() => void) | undefined
    let render: ((props: unknown) => void) | undefined
    let run: (() => () => void) | undefined
    const host = {
      ctx: {
        locale: { getLocale: () => ({ active: 'zh' }) },
        inject: ([name]: string[], activate: (owner: unknown) => void) => {
          if (name === 'documentPreviews') activate({ get: () => registry, effect: (fn: () => () => void) => { dispose = fn() } })
        },
        slots: {
          inject: (_name: string, fn: () => void) => fn(),
          register: ({ key }: { key?: string }, body: (props: unknown) => void) => { if (key) render = body },
        },
      },
      React: {
        createElement: (tag: unknown, props: unknown) => { if (typeof tag === 'function') tag(props) },
        useRef: (value: unknown) => ({ current: value ?? media }),
        useState: () => ['', vi.fn()],
        useEffect: (effect: () => () => void) => { run = effect },
        useSyncExternalStore: (_subscribe: unknown, snapshot: () => string) => snapshot(),
      },
    } as unknown as FileHost
    installRemoteSidebar(host, feed, vi.fn())
    const loaded = vi.fn()
    render!({ sessionId: 'first', resourceAddress: 'dsh-resource://file/session/first/clips/sample.mp4', content: { revision: 1, loaded } })
    const unmount = run!()
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledWith('v1'))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('info')).toBe('1')
    expect(new URL(media.src).searchParams.get('target')).toBe('peer')
    change({ connected: false })
    expect(release).toHaveBeenCalledTimes(1)
    unmount()
    expect(media.pause).toHaveBeenCalledTimes(1)
    expect(media.removeAttribute).toHaveBeenCalledWith('src')
    dispose?.()
  })

  it('drops a pending ticket and stale menu after a disconnect and reconnect', async () => {
    const createElement = vi.fn()
    vi.stubGlobal('document', { baseURI: 'dsh-app://app/', createElement })
    const { feed, change } = connection()
    const entries: Parameters<WorkspaceDownloadMenus['register']>[0][] = []
    const control = vi.fn(async () => ({ ticket: '11111111-1111-1111-1111-111111111111' }))
    const dispose = installWorkspaceDownload({ register: entry => { entries.push(entry); return () => {} } },
      feed, control as Parameters<typeof installWorkspaceDownload>[2], key => key)
    const action = entries[0].resolve(file).find(a => a.id === 'download-original')!
    const pending = action.run()
    change({ connected: false })
    expect(entries[0].resolve(file)).toEqual([])
    change({ connected: true })
    await pending
    await action.run()
    expect(control).toHaveBeenCalledTimes(1)
    expect(createElement).not.toHaveBeenCalled()
    dispose()
  })

  it('keeps remote drag bytes without allowing a native same-name local borrow, restoring the service on unload', async () => {
    const { feed, change } = connection()
    const original = vi.fn(async (_src: unknown, _signal: AbortSignal) => ({}))
    const actions = { prepare: original }
    const restore = installRemoteDrag(actions, feed)
    const source = { kind: 'blob', blob: new Blob(['test']), resourceAddress: 'dsh-resource://file/session/first/demo.txt' }
    const { signal } = new AbortController()
    await actions.prepare(source, signal)
    expect(original).toHaveBeenLastCalledWith({ ...source, resourceAddress: undefined }, signal)
    change({ mode: 'local' })
    await actions.prepare(source, signal)
    expect(original).toHaveBeenLastCalledWith(source, signal)
    restore()
    expect(actions.prepare).toBe(original)
  })
})
