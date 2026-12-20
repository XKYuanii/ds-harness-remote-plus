import type { StatusFeed } from '../status-stream.js'
import type { ClientReact, RemoteStatus } from './types.js'
import { fileInfo, fileUrl, imageFile, remoteDevice, remoteFile, sidebarTarget, sizeText } from './remote-file.js'

const sessionPrefix = 'dsh-resource://file/session/'
const documentSlot = 'sidebar.right.tab.document'
const markdownKey = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown'

interface Source {
  session: string
  directory: string
}

interface FileImages {
  labels: { open: string; failed: string; loading: string; dialog: string; close: string }
  resourceAddress?(path: string): string
  resolve(path: string): string | undefined
}

interface Delegate extends Record<string, unknown> {
  fileImages?: FileImages
  openFile?(path: string, options?: { line?: number }): void
  getTriggerProps?(target: { kind: string; path?: string; url?: string }): unknown
}

interface ImageContext {
  get<T>(key: string): T | undefined
  slots: {
    entries?(name: string): readonly { options: { key?: string; priority?: number }; component: unknown }[]
    inject(name: string, callback: () => unknown): unknown
    register(options: Record<string, unknown>, component: unknown): unknown
  }
}

/** Never let a pending connection, including a device switch, resolve a remote image locally. */
export function imageMode(status: RemoteStatus | undefined): string {
  if (!status) return 'pending'
  if (status.mode === 'local' || (status.backend && status.backend !== 'harness')) return 'native'
  const id = remoteDevice(status)
  return id ? 'remote:' + id : 'pending'
}

function chatSource(files: FileImages): Source | undefined {
  try {
    const root = files.resourceAddress?.('')
    if (!root?.startsWith(sessionPrefix)) return
    const slash = root.indexOf('/', sessionPrefix.length)
    if (slash <= sessionPrefix.length) return
    return {
      session: decodeURIComponent(root.slice(sessionPrefix.length, slash)),
      directory: decodeURIComponent(root.slice(slash + 1)),
    }
  } catch {
    return
  }
}

/** Files in Markdown documents are relative to the document, not to the current chat. */
export function resolveImagePath(directory: string, path: string): string | undefined {
  const relative = path.replace(/\\/g, '/')
  const absolute = /^(?:[a-z]:)?\//i
  if (!relative || /^\/\//.test(relative) || /[\x00-\x1f\x7f:]/.test(relative.replace(/^[a-z]:\//i, ''))) return
  const base = directory.replace(/\\/g, '/').replace(/\/+$/, '')
  const candidate = absolute.test(relative) || !directory ? relative : base + '/' + relative
  const root = candidate.match(absolute)?.[0] ?? ''
  const parts: string[] = []
  for (const part of candidate.slice(root.length).split('/')) {
    if (!part || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (!parts.pop()) return
  }
  if (!parts.length || candidate.startsWith('//')) return
  return root + parts.join('/')
}

export function remoteImageUrl(mode: string, source: Source | undefined, path: string, full = false): string | undefined {
  if (!source?.session || !mode.startsWith('remote:') || !imageFile(path)) return
  const resolved = resolveImagePath(source.directory, path)
  if (!resolved) return
  return fileUrl({ sessionId: source.session, path: resolved, targetDeviceId: mode.slice('remote:'.length) },
    full ? 'full' : undefined)
}

// The native inline renderer normally replaces a failed thumbnail with inert text.
// Keep its button for an explicit full-size request, never retry the bytes automatically.
function largeImageAction(
  mode: string, session: string, labels: FileImages['labels'],
  open: (src: string, alt: string) => void,
): () => void {
  const abort = new window.AbortController()
  const { signal } = abort
  const failed = (event: Event) => {
    if (event.cancelBubble || !(event.target instanceof window.HTMLImageElement)) return
    const img = event.target
    const button = img.closest('button')
    if (!button || !img.src) return
    const src = img.src
    const file = remoteFile({ url: src, sessionId: session }, mode.slice('remote:'.length))
    if (!file || !imageFile(file.path) || new URL(src).searchParams.has('full')) return
    event.stopPropagation()
    const description = img.alt || file.path
    img.alt = labels.failed + ' · ' + description
    button.disabled = true
    void fileInfo(file, signal).then(({ bytes }) => {
      if (signal.aborted || !img.isConnected || img.src !== src || bytes <= 10 * 1024 * 1024) return
      button.disabled = false
      img.alt = button.title = `${labels.open} · ${sizeText(bytes)} · ${description}`
      button.addEventListener('click', e => {
        e.stopPropagation()
        open(fileUrl(file, 'full'), description)
      }, { signal, capture: true })
    }).catch(() => { /* Keep the localized failure label. */ })
  }
  document.addEventListener('error', failed, { signal, capture: true })
  return () => abort.abort()
}

/** Decorate the native Markdown delegates; DSH still owns rendering, file navigation and the lightbox. */
export function installRemoteImages(
  React: ClientReact, require: (id: string) => unknown, feed: StatusFeed<RemoteStatus>, base: string, ctx: ImageContext,
): () => void {
  if (!base.startsWith('dsh-app://app/')) return () => {}
  let ui: { MarkdownDelegateProvider: unknown; MarkdownText: unknown; ImageLightbox: unknown }
  try {
    ui = require('@deepseek-ai/dsh-client-ui-primitives/client') as typeof ui
  } catch {
    return () => {}
  }
  if (!ui) return () => {}
  const { MarkdownDelegateProvider: Provider, MarkdownText, ImageLightbox } = ui
  if (typeof Provider !== 'function' || !MarkdownText || !ImageLightbox) return () => {}
  const snapshot = () => imageMode(feed.getSnapshot())
  const useMode = () => React.useSyncExternalStore(feed.subscribe, snapshot, snapshot)

  function RemoteMarkdown(props: Delegate) {
    const mode = useMode()
    const files = props.fileImages
    const source = React.useMemo(() => files && chatSource(files), [files])
    const preview = React.useMemo(() => mode === 'native' || !files?.resourceAddress ? undefined : {
      ...files, resolve: (path: string) => remoteImageUrl(mode, source, path),
    }, [mode, source, files])
    const [opened, show] = React.useState<{ preview: FileImages; src: string; alt: string } | undefined>(undefined)
    const close = React.useCallback(() => show(undefined), [])
    React.useEffect(() => {
      if (!preview || !source || !mode.startsWith('remote:')) return
      return largeImageAction(mode, source.session, preview.labels, (src, alt) => {
        if (snapshot() === mode) show({ preview, src, alt })
      })
    }, [mode, preview, source])
    const openFile = React.useCallback((path: string, options?: { line?: number }) => {
      if (mode === 'pending' || snapshot() !== mode) return
      if (preview && options?.line === undefined && imageFile(path)) {
        const src = remoteImageUrl(mode, source, path, true)
        if (src) show({ preview, src, alt: path })
        return
      }
      props.openFile?.(path, options)
    }, [preview, mode, source, props.openFile])
    const body = React.createElement(Provider, preview
      ? { ...props, fileImages: preview, openFile: props.openFile ? openFile : undefined }
      : props)
    return React.createElement(React.Fragment, null, body,
      preview && opened?.preview === preview ? React.createElement(ImageLightbox, {
        src: opened.src, alt: opened.alt, labels: preview.labels, onClose: close,
        contextMenuProps: props.getTriggerProps?.({
          kind: 'image', url: opened.src, path: new URL(opened.src).searchParams.get('path') ?? undefined,
        }),
      }) : null)
  }

  // DSH's secondary image vocabulary can fall back to the local desktop file
  // API when the session delegate cannot resolve a destination.
  function RemoteText(props: { pathImages?: { resolve(path: string): string | undefined } }) {
    const mode = useMode()
    const images = props.pathImages
    const pathImages = React.useMemo(() => !images || mode === 'native' ? images : {
      resolve(path: string) {
        const src = images.resolve(path)
        return src?.startsWith('dsh-app://app/api/file?') ? undefined : src
      },
    }, [images, mode])
    return React.createElement(MarkdownText, { ...props, pathImages })
  }

  // Sidebar Markdown lacks a file delegate. Use its own slot scope and actual
  // resource path; retained tabs can belong to sessions other than the active chat.
  function DocumentMarkdown(props: {
    sessionId: string
    resourceAddress: string
    useResource(address: string): { value?: { absolutePath?: string } }
    useContextMenu(): { getTriggerProps(target: unknown): unknown }
  }) {
    const original = ctx.slots.entries?.(documentSlot).find(entry => entry.options.key === markdownKey
      && !entry.options.priority)?.component
    const mode = useMode()
    const { sessionId } = props
    const path = props.useResource(props.resourceAddress).value?.absolutePath?.replace(/\\/g, '/')
    const { getTriggerProps } = props.useContextMenu()
    const directory = path?.slice(0, path.lastIndexOf('/') + 1)
    const files = React.useMemo(() => {
      if (!directory || !sessionId || mode === 'native' || !sidebarTarget(props.resourceAddress, sessionId)) return
      const fileDrag = ctx.get<{ actions: unknown }>('fileDrag')?.actions
      const t = ctx.get<{ bind(name: string): (key: string) => string }>('locale')?.bind('chat')
      if (!fileDrag || !t) return
      return {
        fileDrag,
        resolve: () => undefined,
        resourceAddress: (path: string) => {
          const file = path ? resolveImagePath(directory, path) : directory
          if (!file) return ''
          return sessionPrefix + encodeURIComponent(sessionId) + '/' + file.split('/').map(encodeURIComponent).join('/')
        },
        labels: { open: t('image.open'), failed: t('image.failed'), loading: t('image.loading'),
          dialog: t('image.dialog'), close: t('image.close') },
      }
    }, [directory, sessionId, props.resourceAddress, mode])
    if (!original) return null
    const body = React.createElement(original, props)
    if (!files || !directory) return body
    return React.createElement(RemoteMarkdown, {
      fileImages: files,
      openFile(path: string, options?: { line?: number }) {
        const address = files.resourceAddress(path)
        if (address && snapshot() === mode) {
          ctx.get<{ openResource(address: string, options?: unknown): void }>('sidebarRight')
            ?.openResource(address, options ? { params: options } : undefined)
        }
      },
      getTriggerProps({ kind, path, ...other }: { kind: string; path?: string }) {
        return getTriggerProps({ kind, value: { ...other, sessionId, path: path && resolveImagePath(directory, path) } })
      },
    }, body)
  }

  let dispose: unknown
  const cleanup = () => {
    if (ui.MarkdownDelegateProvider === RemoteMarkdown) ui.MarkdownDelegateProvider = Provider
    if (ui.MarkdownText === RemoteText) ui.MarkdownText = MarkdownText
    if (typeof dispose === 'function') dispose()
  }
  try {
    ui.MarkdownText = RemoteText
    ui.MarkdownDelegateProvider = RemoteMarkdown
    if (ctx.slots.entries) dispose = ctx.slots.inject(documentSlot, () => {
      if (ctx.slots.entries?.(documentSlot).some(entry =>
        entry.options.key === markdownKey && (entry.options.priority ?? 0) < 0)) return () => {}
      return ctx.slots.register({
        name: documentSlot, key: markdownKey, priority: -1, locale: 'documentMarkdown',
      }, DocumentMarkdown)
    })
  } catch {
    cleanup()
  }
  return cleanup
}
