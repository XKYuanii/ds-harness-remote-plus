import { fileInfo, fileLabels, fileUrl, imageFile, mediaType, sizeText, type RemoteFile } from './remote-file.js'

type Picker = (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>

/** A gesture opens metadata only. Loading original pixels, playing media and writing a file each require a separate click. */
export function showFileDetails(
  file: RemoteFile,
  labels: ReturnType<typeof fileLabels>,
  downloadLabel: string,
  download: () => Promise<void>,
  current: () => boolean,
  revealFolder: (folder: string) => (() => void) | undefined,
): () => void {
  const dialog = document.createElement('dialog')
  dialog.setAttribute('aria-label', labels.file)
  dialog.style.cssText = 'box-sizing:border-box;max-width:min(90vw,620px);width:100%;max-height:85vh;padding:20px;border:1px solid #8885;border-radius:14px;color:inherit;background:var(--bg-primary,Canvas);box-shadow:0 16px 60px #0003;overflow:auto'
  const controller = new AbortController()
  const { signal } = controller
  function close() {
    if (signal.aborted) return
    controller.abort()
    dialog.close()
    dialog.remove()
    const media = dialog.querySelector<HTMLMediaElement>('audio,video')
    if (media) {
      media.pause()
      media.removeAttribute('src')
      media.load()
    }
    dialog.querySelector('img')?.removeAttribute('src')
  }
  dialog.addEventListener('close', close)
  const heading = document.createElement('div')
  heading.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px'
  const title = document.createElement('strong')
  title.textContent = labels.file
  const path = document.createElement('p')
  path.style.cssText = 'overflow-wrap:anywhere;user-select:text;font-size:14px'
  path.textContent = file.path
  const message = document.createElement('p')
  message.setAttribute('role', 'status')
  message.style.cssText = 'font-size:13px;opacity:0.85'
  message.textContent = labels.loading
  const preview = document.createElement('div')
  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px'
  const button = (container: HTMLElement, label: string, run: () => Promise<void> | void) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.textContent = label
    item.style.cssText = 'background:transparent;color:inherit;cursor:pointer;border:1px solid #8885;border-radius:8px;padding:6px 10px;font-size:13px'
    item.onclick = async () => {
      if (signal.aborted || !current()) return close()
      item.disabled = true
      try { await run() }
      catch (error) {
        if (!signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) message.textContent = labels.failed
      } finally { item.disabled = false }
    }
    container.append(item)
    return item
  }
  heading.append(title)
  button(heading, labels.close, close)
  dialog.append(heading, path, message, preview, actions)
  document.body.append(dialog)
  dialog.showModal()

  void fileInfo(file, signal).then(info => {
    if (signal.aborted || !current()) return close()
    path.textContent = info.absolutePath
    const size = sizeText(info.bytes)
    message.textContent = size
    const copy = async (text: string) => {
      try { await window.navigator.clipboard.writeText(text); message.textContent = size + ' · ' + labels.copied }
      catch { message.textContent = labels.copyFailed }
    }
    button(actions, labels.path, () => copy(info.absolutePath))
    const folder = info.absolutePath.replace(/[^/\\]+$/u, '')
    if (folder) {
      button(actions, labels.folder, () => copy(folder))
      const reveal = revealFolder(folder)
      if (reveal) button(actions, labels.reveal, () => { reveal(); close() })
    }
    button(actions, downloadLabel, download)
    const picker = (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker
    if (typeof picker === 'function') {
      button(actions, labels.save, async () => {
        const handle = await picker.call(window, { suggestedName: info.absolutePath.split(/[/\\]/u).pop() || 'download' })
        if (signal.aborted || !current()) return
        const response = await window.fetch(fileUrl(file, 'download'), { signal, cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
        if (response.status !== 200 || !response.body) throw new Error('Remote file unavailable')
        const writable = await handle.createWritable()
        await response.body.pipeTo(writable, { signal })
      })
    }
    const type = mediaType(file.path)
    if (type) {
      const media = document.createElement(type)
      media.controls = true
      media.setAttribute('controlsList', 'nodownload')
      media.preload = 'none'
      media.style.cssText = 'width:100%;max-height:48vh'
      media.onerror = () => { message.textContent = labels.unsupported }
      media.src = fileUrl(file)
      preview.append(media)
    } else if (imageFile(file.path)) {
      const load = button(actions, labels.full, () => {
        const image = document.createElement('img')
        image.alt = info.absolutePath.split(/[/\\]/u).pop() ?? ''
        image.style.cssText = 'max-width:100%;max-height:50vh;object-fit:contain'
        image.referrerPolicy = 'no-referrer'
        image.onerror = () => { message.textContent = labels.failed; image.remove(); load.hidden = false }
        image.src = fileUrl(file, 'full')
        preview.append(image)
        load.hidden = true
      })
    }
  }).catch(() => { if (!signal.aborted) message.textContent = labels.failed })
  return close
}
