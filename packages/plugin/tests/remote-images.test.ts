import { afterEach, describe, expect, it, vi } from 'vitest'
import { imageMode, installRemoteImages, remoteImageUrl } from '../src/client/remote-images.js'
import type { ClientReact, RemoteStatus } from '../src/client/types.js'

const base = 'dsh-app://app/'
const peer: RemoteStatus = {
  mode: 'remote', backend: 'harness', connected: true, available: true, hostAuthorizationAvailable: false,
  connectedTargetDeviceId: 'peer', target: { deviceId: 'peer', name: 'Host' },
}
const source = { session: 'session/1', directory: 'E:/project/notes/' }
const react = {
  useSyncExternalStore: (_: unknown, snapshot: () => string) => snapshot(),
  useMemo: (factory: () => unknown) => factory(), useEffect: () => {}, useCallback: (fn: unknown) => fn,
  useState: () => [undefined, () => {}], createElement: (_: unknown, props: unknown, child: unknown) => child ?? props,
} as unknown as ClientReact

afterEach(() => vi.unstubAllGlobals())

describe('desktop Markdown remote image routing', () => {
  it('binds a decoded path to its source device and document, preserving cross-workspace paths for host checks', () => {
    vi.stubGlobal('document', { baseURI: base })
    const mode = imageMode(peer)
    const thumbnail = new URL(remoteImageUrl(mode, source, '../images/截图 & #1.png')!)
    expect(thumbnail.pathname).toBe('/ds-harness-remote/workspace.preview/api/file')
    expect(Object.fromEntries(thumbnail.searchParams)).toEqual({
      target: 'peer', session: 'session/1', path: 'E:/project/images/截图 & #1.png',
    })
    const opened = new URL(remoteImageUrl(mode, source, 'D:\\output\\slide.jpg', true)!)
    expect(opened.searchParams.get('path')).toBe('D:/output/slide.jpg')
    expect(opened.searchParams.get('full')).toBe('1')
    expect(remoteImageUrl(mode, source, 'https://example.org/a.png')).toBeUndefined()
    expect(remoteImageUrl(mode, source, '//share/a.png')).toBeUndefined()
    expect(remoteImageUrl(mode, source, '../../../a.png')).toBeUndefined()
  })

  it('never hands a disconnected or switching remote image to the desktop file API', () => {
    vi.stubGlobal('document', { baseURI: base })
    const renderer = {
      MarkdownDelegateProvider: (p: any) => p, MarkdownText: (p: any) => p, ImageLightbox: () => null,
    }
    const original = { ...renderer }
    let status: RemoteStatus | undefined
    const dispose = installRemoteImages(react, () => renderer, {
      getSnapshot: () => status, subscribe: () => () => {}, close: () => {},
    }, base, { get: () => undefined, slots: { inject: () => {}, register: () => {} } })
    const files = {
      resourceAddress: () => 'dsh-resource://file/session/session%2F1/E:/project/notes/',
      resolve: () => base + 'api/file?path=local.png',
    }
    const settled = () => renderer.MarkdownDelegateProvider({ fileImages: files }).fileImages.resolve('view.png')
    const streaming = () => renderer.MarkdownText({ pathImages: files }).pathImages.resolve('view.png')
    for (status of [undefined, { ...peer, connected: false }, { ...peer, connectedTargetDeviceId: 'old' }]) {
      expect(settled()).toBeUndefined()
      expect(streaming()).toBeUndefined()
    }
    status = peer
    expect(settled()).toBe(remoteImageUrl(imageMode(peer), source, 'view.png'))
    expect(streaming()).toBeUndefined()
    status = { ...peer, mode: 'local' }
    expect(settled()).toBe(files.resolve())
    expect(streaming()).toBe(files.resolve())
    dispose()
    expect(renderer).toEqual(original)
  })

  it('resolves adjacent documents through the owning tab and rejects mismatched saved sessions', () => {
    const openResource = vi.fn()
    const services: Record<string, unknown> = {
      fileDrag: { actions: {} }, locale: { bind: () => (key: string) => key }, sidebarRight: { openResource },
    }
    const ui = { MarkdownDelegateProvider: () => {}, MarkdownText: () => {}, ImageLightbox: () => {} }
    const entry = {
      options: { key: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown' }, component: () => {},
    }
    let render!: (props: unknown) => { openFile?: (path: string, options: { line: number }) => void }
    const dispose = installRemoteImages({
      ...react, createElement: (_, props) => props,
    }, () => ui, {
      getSnapshot: () => peer, subscribe: () => () => {}, close: () => {},
    }, base, {
      get: <T>(key: string) => services[key] as T,
      slots: {
        entries: () => [entry], inject: (_, register) => register(),
        register: (_, component) => { render = component as typeof render },
      },
    })
    const props = {
      sessionId: 's1', resourceAddress: 'dsh-resource://file/session/s1/docs/readme.md',
      useResource: () => ({ value: { absolutePath: '/workspace/docs/readme.md' } }), useContextMenu: () => ({}),
    }
    render(props).openFile!('../src/测试.ts', { line: 11 })
    expect(openResource).toHaveBeenCalledWith('dsh-resource://file/session/s1//workspace/src/%E6%B5%8B%E8%AF%95.ts',
      { params: { line: 11 } })
    expect(render({ ...props, sessionId: 's2' }).openFile).toBeUndefined()
    dispose()
  })
})
