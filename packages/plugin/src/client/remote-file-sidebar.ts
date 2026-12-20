import type { StatusFeed } from '../status-stream.js'
import type { ClientReact, RemoteStatus } from './types.js'
import {
  audio, fileInfo, fileLabels, fileUrl, mediaType, remoteDevice, remoteFile, sidebarTarget, sizeText, video,
  type RemoteFile,
} from './remote-file.js'

interface MediaRegistry {
  register(definition: {
    id: string
    title(): string
    extensions: string[]
    binaryExtensions: string[]
    loading: 'renderer'
  }): () => void
}

interface DragSource {
  kind: 'blob' | 'url'
  resourceAddress?: string
  url?: string
}
interface DragService {
  actions: { prepare(source: DragSource, signal: AbortSignal): Promise<unknown> }
}
export interface FileHost {
  React: ClientReact
  ctx: {
    get<T>(name: string): T | undefined
    locale: { getLocale(): { active: string } }
    inject(services: string[], callback: (context: {
      effect(effect: () => (() => void), label: string): void
      get<T>(name: string): T | undefined
    }) => void): void
    slots: {
      inject(name: string, factory: () => unknown): void
      register(options: Record<string, unknown>, component: unknown): unknown
    }
  }
}

interface MediaBody {
  sessionId: string
  resourceAddress: string
  content: { revision: number; loaded(version: string): void }
}

const mediaKey = 'ds-harness-remote.media'
const bodySlot = 'sidebar.right.tab.document'

interface Sessions {
  list: { getSnapshot(): {
    projectionsBySession?: Record<string, { values?: { workingDirectory?: string } }>
    byId?: Record<string, { projectionValues?: { workingDirectory?: string }; cwd?: string }>
  } }
}

/** Only DSH's mounted session owns its file tree. Outside that tree, offer copy-path only. */
export function remoteFolder(host: FileHost | undefined, session: string, folder: string): (() => void) | undefined {
  const tree = host?.ctx.get<{ mounted: { getSnapshot(): string | undefined }; openTab(name: string, options: unknown): void }>('sidebarRight')
  const sessions = host?.ctx.get<Sessions>('sessions')
  if (!tree?.mounted || !tree.openTab || !sessions?.list) return
  const path = folder.replaceAll('\\', '/')
  if (path.startsWith('//') || path.split('/').includes('..')) return
  const available = () => {
    if (tree.mounted.getSnapshot() !== session) return false
    const state = sessions.list.getSnapshot()
    const row = state.byId?.[session]
    const cwd = state.projectionsBySession?.[session]?.values?.workingDirectory ?? row?.projectionValues?.workingDirectory ?? row?.cwd
    if (!cwd || typeof cwd !== 'string') return false
    const root = cwd.replaceAll('\\', '/').replace(/\/*$/u, '/')
    return /^[a-z]:\//iu.test(root) ? path.toLowerCase().startsWith(root.toLowerCase()) : path.startsWith(root)
  }
  if (!available()) return
  return () => {
    if (!available()) throw new Error('Session changed')
    tree.openTab('files', { params: { path } })
  }
}

/** Native drag can try to borrow a local file by address. Keep the rendered bytes as the only source. */
export function installRemoteDrag(actions: DragService['actions'], status: StatusFeed<RemoteStatus>): () => void {
  const original = actions.prepare
  const prepare = async (source: DragSource, signal: AbortSignal) => {
    const snapshot = status.getSnapshot()
    if (snapshot?.mode === 'remote' && snapshot.backend === 'harness' && source.resourceAddress?.startsWith('dsh-resource://file/')) {
      const device = remoteDevice(snapshot)
      if (!device || (source.kind === 'url' && !source.url?.startsWith('blob:') && !remoteFile({ url: source.url }, device))) {
        throw new Error('Remote drag source unavailable')
      }
      return original.call(actions, { ...source, resourceAddress: undefined }, signal)
    }
    return original.call(actions, source, signal)
  }
  actions.prepare = prepare
  return () => { if (actions.prepare === prepare) actions.prepare = original }
}

export function installRemoteSidebar(
  { ctx, React }: FileHost,
  status: StatusFeed<RemoteStatus>,
  details: (file: RemoteFile) => void,
): void {
  const labels = () => fileLabels(ctx.locale.getLocale().active === 'zh')
  const h = React.createElement
  const useDevice = () => React.useSyncExternalStore(status.subscribe, () => remoteDevice(status.getSnapshot()))

  ctx.inject(['fileDrag'], owner => {
    const actions = owner.get<DragService>('fileDrag')?.actions
    if (typeof actions?.prepare === 'function' && !Object.isFrozen(actions)) {
      owner.effect(() => installRemoteDrag(actions, status), 'ds-harness-remote: use remote bytes for file drag')
    }
  })

  // Keep this implementation absent from local viewer choices and old hosts.
  ctx.inject(['documentPreviews'], owner => {
    const registry = owner.get<MediaRegistry>('documentPreviews')
    if (typeof registry?.register !== 'function') return
    owner.effect(() => {
      let release: (() => void) | undefined
      const extensions = [...audio, ...video]
      const unsubscribe = status.subscribe(state => {
        if (!remoteDevice(state)) {
          release?.()
          release = undefined
        } else {
          release ??= registry.register({
            id: mediaKey, title: () => labels().media,
            extensions, binaryExtensions: extensions, loading: 'renderer',
          })
        }
      })
      return () => { unsubscribe(); release?.() }
    }, 'ds-harness-remote: on-demand media preview')
  })

  // One entry point remains available when DSH refuses a whole-file read, e.g. a large PDF.
  const actionName = bodySlot + '.actions'
  ctx.slots.inject(actionName, () => ctx.slots.register({ name: actionName, id: 'ds-harness-remote.file-info' },
    function FileAction(props: { sessionId: string; absolutePath: string }) {
      const file = remoteFile({ sessionId: props.sessionId, path: props.absolutePath }, useDevice())
      if (!file) return null
      return h('button', {
        type: 'button', title: labels().file, 'aria-label': labels().file, onClick: () => details(file),
        style: { color: 'inherit', cursor: 'pointer', padding: '4px', background: 'none', border: 0 },
      }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M12 11v6M12 7v2' })))
    }))

  ctx.slots.inject(bodySlot, () => ctx.slots.register({ name: bodySlot, key: mediaKey },
    function MediaPreview(props: MediaBody) {
      const device = useDevice()
      const target = sidebarTarget(props.resourceAddress, props.sessionId)
      const file = target && remoteFile(target, device)
      if (!file || !mediaType(file.path)) return h('p', { role: 'alert' }, labels().failed)
      return h(Player, { key: JSON.stringify([file, props.content.revision]), file, content: props.content })
    }))

  function Player({ file, content }: { file: RemoteFile; content: MediaBody['content'] }) {
    const [line, setLine] = React.useState(labels().loading)
    const element = React.useRef<HTMLMediaElement | null>(null)
    const { targetDeviceId, path, sessionId } = file
    const loaded = React.useRef(content.loaded)
    loaded.current = content.loaded
    React.useEffect(() => {
      const source = { targetDeviceId, path, sessionId }
      const controller = new window.AbortController()
      const media = element.current!
      // The native media element decides the byte ranges. Do not prefetch the recording.
      void fileInfo(source, controller.signal).then(info => {
        if (controller.signal.aborted || remoteDevice(status.getSnapshot()) !== targetDeviceId) return
        setLine(sizeText(info.bytes))
        loaded.current(info.version ?? String(info.bytes))
        media.src = fileUrl(source)
      }).catch(() => { if (!controller.signal.aborted) setLine(labels().failed) })
      return () => {
        controller.abort()
        media.pause()
        media.removeAttribute('src')
        media.load()
      }
    }, [targetDeviceId, path, sessionId, content.revision])
    return h('div', { style: { padding: '16px', textAlign: 'center' } },
      h(mediaType(file.path), {
        ref: element, controls: true, controlsList: 'nodownload', preload: 'none', playsInline: true,
        style: { width: '100%', maxHeight: '65vh' }, onError: () => setLine(labels().unsupported),
      }),
      h('p', { role: 'status', style: { fontSize: '13px', opacity: 0.8 } }, line),
      h('button', { type: 'button', onClick: () => details(file), style: { cursor: 'pointer', color: 'inherit' } }, labels().file))
  }
}
