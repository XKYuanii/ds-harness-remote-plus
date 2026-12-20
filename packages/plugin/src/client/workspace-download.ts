import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type { RemoteStatus } from './types.js'
import { fileInfo, fileLabels, fileUrl, mediaType, remoteDevice, remoteFile, type FileTarget, type RemoteFile } from './remote-file.js'
import { showFileDetails } from './remote-file-dialog.js'
import { installRemoteSidebar, remoteFolder, type FileHost } from './remote-file-sidebar.js'

interface MenuAction {
  id: string
  label: string
  icon: { key: string }
  failureLabel: string
  run(): Promise<void>
}

export interface WorkspaceDownloadMenus {
  register(contribution: {
    id: string
    target: 'file' | 'image'
    order: number
    resolve(target: FileTarget): MenuAction[]
  }): () => void
  open?(target: { kind: 'file'; value: { sessionId: string; path: string } }, point: { x: number; y: number }): void
  close?(): void
  notify?(text: string, success?: boolean): void
}

// A shell transcript is untrusted text. Read only the user's explicit single-path
// selection, never scan command output or launch a command, URI or local application.
export function selectedFilePath(text: string): string | undefined {
  let path = text.trim()
  if (/^(['"]).+\1$/u.test(path)) path = path.slice(1, -1)
  if (!path || path.length > 4096 || /[\x00-\x1f\x7f<>"|?*]/u.test(path)) return
  const normalized = path.replaceAll('\\', '/')
  const rest = normalized.replace(/^[a-z]:\//iu, '/')
  if (rest.includes(':') || rest.includes('//') || rest.split('/').includes('..')) return
  if (!/\.[\p{L}\d_-]{1,16}$/u.test(rest) || (!rest.startsWith('/') && /\s/u.test(rest))) return
  return path
}

export function installWorkspaceDownload(
  menus: WorkspaceDownloadMenus,
  status: StatusFeed<RemoteStatus>,
  control: <T>(endpoint: string, payload: unknown) => Promise<T>,
  t: Translate,
  host?: FileHost,
): () => void {
  const desktop = typeof document !== 'undefined' && document.baseURI?.startsWith('dsh-app://app/')
  const labels = () => fileLabels(host?.ctx.locale.getLocale().active === 'zh')
  let device = remoteDevice(status.getSnapshot())
  let lifetime = new AbortController()
  let dismiss: (() => void) | undefined
  const unsubscribe = status.subscribe(state => {
    const next = remoteDevice(state)
    if (next === device) return
    device = next
    lifetime.abort()
    lifetime = new AbortController()
    dismiss?.()
    dismiss = undefined
    menus.close?.()
  })
  const current = (file: RemoteFile, signal: AbortSignal) => !signal.aborted && remoteDevice(status.getSnapshot()) === file.targetDeviceId
  async function download(file: RemoteFile, signal: AbortSignal) {
    if (!current(file, signal)) return
    let href: string
    if (status.getSnapshot()?.binaryWorkspaceDownload) {
      const { ticket } = await control<{ ticket: string }>('workspace.download.ticket', file)
      if (!current(file, signal)) return
      if (!/^[0-9a-f-]{36}$/u.test(ticket)) throw new Error(t('downloadRemoteOriginalFailed'))
      href = new URL('ds-harness-remote/workspace.download/' + ticket, document.baseURI).href
    } else if (desktop) {
      href = fileUrl(file, 'download')
    } else throw new Error(t('downloadRemoteOriginalFailed'))
    const a = document.createElement('a')
    a.href = href
    a.download = ''
    a.referrerPolicy = 'no-referrer'
    document.body.append(a)
    try { a.click() } finally { a.remove() }
  }
  const details = (file: RemoteFile) => {
    const { signal } = lifetime
    if (!current(file, signal)) return
    dismiss?.()
    dismiss = showFileDetails(file, labels(), t('downloadRemoteOriginal'), () => download(file, signal),
      () => current(file, signal), folder => remoteFolder(host, file.sessionId, folder))
  }
  if (desktop && host) installRemoteSidebar(host, status, details)

  const onSelection = (event: MouseEvent) => {
    if (event.defaultPrevented || !remoteDevice(status.getSnapshot()) || !(event.target instanceof Element)) return
    const target = event.target
    if (target.closest('input,textarea,button,a,[contenteditable="true"]')) return
    const owner = target.closest<HTMLElement>('[data-conversation-session]')
    const sessionId = owner?.dataset.conversationSession
    const selection = document.getSelection()
    if (!sessionId || !selection || selection.isCollapsed || selection.rangeCount !== 1
      || !owner?.contains(selection.anchorNode) || !owner.contains(selection.focusNode)
      || !selection.containsNode(target, true)) return
    const path = selectedFilePath(selection.toString())
    if (!path) return
    event.preventDefault()
    menus.open?.({ kind: 'file', value: { sessionId, path } }, { x: event.clientX, y: event.clientY })
  }
  if (desktop && menus.open) document.addEventListener('contextmenu', onSelection)

  const disposers = (['file', 'image'] as const).map(target => menus.register({
    id: 'ds-harness-remote.workspace-download.' + target,
    target,
    order: 190,
    resolve: source => {
      const file = remoteFile(source, remoteDevice(status.getSnapshot()))
      if (!file || (!desktop && !status.getSnapshot()?.binaryWorkspaceDownload)) return []
      const { signal } = lifetime
      const actions: MenuAction[] = [{
        id: 'download-original',
        icon: { key: 'file-actions.download' },
        label: t('downloadRemoteOriginal'),
        failureLabel: t('downloadRemoteOriginalFailed'),
        run: () => download(file, signal),
      }]
      if (desktop) {
        const l = labels()
        actions.push({
          id: 'remote-path', icon: { key: 'open-in-app.copy' }, label: l.path, failureLabel: l.copyFailed,
          run: async () => {
            if (!current(file, signal)) return
            const info = await fileInfo(file, signal)
            if (!current(file, signal)) return
            await window.navigator.clipboard.writeText(info.absolutePath)
            if (current(file, signal)) menus.notify?.(l.copied, true)
          },
        }, {
          id: 'remote-info', icon: { key: 'open-in-app.sidebar' },
          label: mediaType(file.path) ? l.media : l.file, failureLabel: l.failed,
          run: async () => { if (current(file, signal)) details(file) },
        })
      }
      return actions
    },
  }))
  return () => {
    lifetime.abort()
    dismiss?.()
    unsubscribe()
    if (desktop && menus.open) document.removeEventListener('contextmenu', onSelection)
    for (const dispose of disposers) dispose()
  }
}
