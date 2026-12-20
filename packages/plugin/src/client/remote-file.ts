import type { RemoteStatus } from './types.js'

export interface RemoteFile {
  sessionId: string
  path: string
  targetDeviceId: string
}
export interface FileTarget {
  sessionId?: string
  path?: string
  url?: string
}
export interface RemoteInfo {
  absolutePath: string
  bytes: number
  version?: string
}

export const audio = ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac']
export const video = ['webm', 'mp4', 'm4v', 'ogv', 'mov', 'mkv']
const previewRoute = 'ds-harness-remote/workspace.preview/api/file'

export function remoteDevice(status?: RemoteStatus): string | undefined {
  if (status?.mode !== 'remote' || status.backend !== 'harness' || !status.connected) return
  if (status.target && status.target.deviceId !== status.connectedTargetDeviceId) return
  return status.connectedTargetDeviceId || undefined
}

export function fileUrl(file: RemoteFile, mode?: 'info' | 'download' | 'full'): string {
  const url = new URL(previewRoute, document.baseURI)
  url.searchParams.set('target', file.targetDeviceId)
  url.searchParams.set('session', file.sessionId)
  url.searchParams.set('path', file.path)
  if (mode) url.searchParams.set(mode, '1')
  return url.href
}

/** Image targets can carry only the authenticated preview URL. Reject stale URLs, even when a path is also present. */
export function remoteFile(target: FileTarget, device?: string): RemoteFile | undefined {
  if (!device) return
  let { path, sessionId } = target
  if (target.url) {
    const route = new URL(previewRoute, document.baseURI)
    if (!URL.canParse(target.url, document.baseURI)) return
    const url = new URL(target.url, document.baseURI)
    if (url.protocol === route.protocol && url.host === route.host && url.pathname === route.pathname) {
      if (url.searchParams.get('target') !== device) return
      const session = url.searchParams.get('session')
      if (!session || (sessionId && sessionId !== session)) return
      sessionId = session
      path = url.searchParams.get('path') ?? undefined
    }
  }
  if (!sessionId || !path || path.includes('\0') || (/^[a-z][\w+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path))) return
  return { path, sessionId, targetDeviceId: device }
}

/** Decode DSH file addresses without resolving the path on the controller. */
export function sidebarTarget(address: string, sessionId: string): FileTarget | undefined {
  const match = /^dsh-resource:\/\/file\/(absolute|session)\/([^?#]+)/u.exec(address)
  if (!match) return
  try {
    const segments = match[2].split('/').map(decodeURIComponent)
    if (match[1] === 'session') {
      if (segments.shift() !== sessionId) return
    } else if (!/^[a-z]:$/iu.test(segments[0])) {
      segments.unshift('')
    }
    return { path: segments.join('/'), sessionId }
  } catch { return }
}

export function mediaType(path: string): 'audio' | 'video' | undefined {
  const ext = /\.([a-z0-9]+)$/iu.exec(path)?.[1].toLowerCase()
  return ext && audio.includes(ext) ? 'audio' : ext && video.includes(ext) ? 'video' : undefined
}

export function imageFile(path: string): boolean {
  return /\.(?:a?png|jpe?g|gif|webp|bmp|ico|avif)$/iu.test(path)
}

export function sizeText(bytes: number): string {
  const n = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10))
  return (bytes / 1024 ** n).toFixed(n ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][n]
}

export async function fileInfo(file: RemoteFile, signal: AbortSignal): Promise<RemoteInfo> {
  const response = await window.fetch(fileUrl(file, 'info'), {
    cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  })
  if (!response.ok) throw new Error('Remote file unavailable')
  const info = await response.json() as RemoteInfo
  if (!info || !Number.isSafeInteger(info.bytes) || info.bytes < 0 || typeof info.absolutePath !== 'string' || !info.absolutePath) {
    throw new Error('Invalid remote file metadata')
  }
  return info
}

export function fileLabels(zh: boolean) {
  return zh ? {
    file: '远程文件详情', path: '复制远程路径', folder: '复制远程文件夹路径', media: '远程播放',
    full: '加载原图', reveal: '在远程文件树中定位', copied: '已复制', failed: '无法访问远程文件，请检查连接和工作区权限。',
    copyFailed: '无法复制远程路径。', unsupported: '无法播放此格式或读取远程媒体，可下载原文件后在本机打开。',
    save: '在本机另存为…', close: '关闭', loading: '正在读取远程文件信息…',
  } : {
    file: 'Remote file details', path: 'Copy remote path', folder: 'Copy remote folder path', media: 'Play remote media',
    full: 'Load full image', reveal: 'Show in remote file tree', copied: 'Copied', failed: 'Cannot access the remote file. Check the connection and workspace permissions.',
    copyFailed: 'Could not copy the remote path.', unsupported: 'Cannot stream this file. Download the original to open it locally.',
    save: 'Save as on this device…', close: 'Close', loading: 'Reading remote file information…',
  }
}
