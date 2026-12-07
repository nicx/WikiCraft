import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { CaptureUpdateAction, convertToExcalidrawElements, exportToBlob, FONT_FAMILY, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw'
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types'
import type { BinaryFileData, Collaborator, DataURL, ExcalidrawImperativeAPI, SocketId } from '@excalidraw/excalidraw/types'
import { useQueryClient } from '@tanstack/react-query'
import { StickyNote } from 'lucide-react'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { api, userColor, type Attachment, type Page, type User } from '../api'
import DrawingCanvas, { drawingIsDark } from '../editor/DrawingCanvas'
import { t } from '../i18n'
import { randomId } from '../upload'
import WhiteboardTimer from './WhiteboardTimer'

const ELEMENT = 'element:'
const FILE = 'file:'
const elementKey = (e: ExcalidrawElement) => `${e.id}:${e.versionNonce}`

function readElements(board: Y.XmlElement, local: readonly ExcalidrawElement[] = []): ExcalidrawElement[] {
  const elements: ExcalidrawElement[] = []
  const localElements = new Map(local.map((e) => [e.id, e]))
  for (const [key, raw] of Object.entries(board.getAttributes())) {
    if (!key.startsWith(ELEMENT) || typeof raw !== 'string') continue
    try {
      const e = JSON.parse(raw)
      if (!e || e.id !== key.slice(ELEMENT.length) || typeof e.type !== 'string') continue
      if (!e.isDeleted) elements.push(e)
      else {
        const previous = localElements.get(e.id)
        if (previous) elements.push({ ...previous, version: e.version, versionNonce: e.versionNonce, updated: e.updated, isDeleted: true })
      }
    } catch { /* ignore invalid data */ }
  }
  return elements.sort((a, b) => {
    const left = a.index ?? ''
    const right = b.index ?? ''
    return left < right ? -1 : left > right ? 1 : a.id < b.id ? -1 : Number(a.id > b.id)
  })
}

function readDataUrl(blob: Blob): Promise<DataURL> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as DataURL)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export default function Whiteboard({ page, user, editing }: { page: Page; user: User | null; editing: boolean }) {
  const qc = useQueryClient()
  const [canvas, setCanvas] = useState<ExcalidrawImperativeAPI | null>(null)
  const [ready, setReady] = useState(false)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editable = useRef(editing)
  editable.current = editing
  const change = useRef<() => void>(() => {})
  const pointer = useRef<ComponentProps<typeof DrawingCanvas>['onPointerUpdate']>(undefined)
  const clearPointer = useRef<() => void>(() => {})
  const userName = user?.name ?? t('Guest')
  const color = userColor(user?.id ?? 'guest')
  const previewUrl = page.content.content?.[0]?.attrs?.preview
  const showPreview = !ready && typeof previewUrl === 'string' && previewUrl.startsWith('data:image/png;base64,')

  useEffect(() => {
    if (!canvas) return
    const doc = new Y.Doc()
    const fragment = doc.getXmlFragment('default')
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    const provider = new WebsocketProvider(`${protocol}://${location.host}/api/pages/${page.id}`, 'collab', doc, { disableBc: true, maxBackoffTime: 5000 })
    const awareness = provider.awareness
    awareness.setLocalStateField('user', { name: userName, color })
    const local = Symbol('whiteboard')
    const loading = new Set<string>()
    const uploading = new Set<FileId>()
    const failedUploads = new Set<FileId>()
    const knownFiles = new Map<FileId, string>()
    const abort = new AbortController()
    let board: Y.XmlElement | undefined
    let seen = new Map<string, number>()
    let previewTimer: number | undefined
    let applying = false
    let lastPointerAt = 0
    let initialized = false
    let remotePending = false

    const loadFiles = async (current: Y.XmlElement, elements: ExcalidrawElement[]) => {
      const missing = new Map<FileId, string>()
      for (const e of elements) {
        if (e.type !== 'image' || e.isDeleted || !e.fileId || canvas.getFiles()[e.fileId]) continue
        const name = current.getAttribute(`${FILE}${e.fileId}`)
        if (typeof name === 'string' && !loading.has(name)) missing.set(e.fileId, name)
      }
      if (!missing.size) return
      missing.forEach((name) => loading.add(name))
      try {
        const attachments = await api.get<Attachment[]>(`/pages/${page.id}/attachments`)
        await Promise.all(Array.from(missing, async ([id, name]) => {
          const file = attachments.find((a) => a.filename === name && /^image\/(png|jpeg|gif|webp)$/.test(a.mediaType))
          if (!file) throw new Error('Missing whiteboard image attachment')
          const response = await fetch(`/api/attachments/${file.id}/content`, { signal: abort.signal })
          if (!response.ok) throw new Error('Could not fetch whiteboard image attachment')
          const dataURL = await readDataUrl(await response.blob())
          if (!abort.signal.aborted && board === current && current.getAttribute(`${FILE}${id}`) === name) {
            canvas.addFiles([{ id, mimeType: file.mediaType as BinaryFileData['mimeType'], dataURL, created: Date.now() }])
            if (editable.current) preview(current)
          }
        }))
      } catch {
        if (!abort.signal.aborted) setError(t('Could not load a whiteboard image.'))
      } finally {
        missing.forEach((name) => loading.delete(name))
      }
    }

    const refresh = () => {
      const next = fragment.get(0)
      if (!(next instanceof Y.XmlElement) || next.nodeName !== 'drawing') return
      const replaced = board !== next
      const { newElement, resizingElement, selectedElementsAreBeingDragged, editingTextElement } = canvas.getAppState()
      if (!replaced && editable.current && (newElement || resizingElement || selectedElementsAreBeingDragged || editingTextElement)) {
        remotePending = true
        return
      }
      remotePending = false
      board = next
      const shared = readElements(next, replaced ? [] : canvas.getSceneElementsIncludingDeleted())
      // A just-pasted image can still be uploading when an unrelated edit arrives.
      const pending = replaced ? [] : canvas.getSceneElementsIncludingDeleted().filter((e) => e.type === 'image' && e.fileId && uploading.has(e.fileId))
      const remote = shared.filter((e) => !pending.some((p) => p.id === e.id))
      applying = true
      canvas.updateScene({ elements: [...remote, ...pending], captureUpdate: CaptureUpdateAction.NEVER })
      if (replaced) canvas.history.clear()
      // Excalidraw can repair equal fractional indices after a concurrent insert. Do not
      // send the repaired scene back as a local edit until a user actually changes it.
      const pendingIds = new Set(pending.map((e) => e.id))
      seen = new Map(canvas.getSceneElementsIncludingDeleted().filter((e) => !pendingIds.has(e.id)).map((e) => [e.id, e.versionNonce]))
      applying = false
      void loadFiles(next, shared)
      if (editable.current) preview(next)
      if (!initialized && shared.some((e) => !e.isDeleted)) canvas.scrollToContent(undefined, { fitToContent: true })
      initialized = true
    }

    const preview = (current: Y.XmlElement) => {
      window.clearTimeout(previewTimer)
      previewTimer = window.setTimeout(async () => {
        if (board !== current || abort.signal.aborted) return
        const elements = canvas.getSceneElements().filter((e) => current.getAttribute(`${ELEMENT}${e.id}`))
        const stamp = elements.map(elementKey).sort().join(',')
        if (!elements.length || current.getAttribute('previewStamp') === stamp) return
        if (elements.some((e) => e.type === 'image' && (!e.fileId || !canvas.getFiles()[e.fileId]))) return
        try {
          const renderPreview = (maxWidthOrHeight: number) => exportToBlob({
            elements,
            files: canvas.getFiles(),
            mimeType: 'image/png',
            appState: { exportBackground: true, exportWithDarkMode: false, viewBackgroundColor: '#ffffff' },
            maxWidthOrHeight,
          })
          // busy boards (photos, many colours) compress badly: shrink in steps rather than
          // dropping straight to a thumbnail that is too small for exports
          let png: Blob | null = null
          for (const size of [640, 480, 360, 240]) {
            const candidate = await renderPreview(size)
            if (candidate.size <= 180_000) {
              png = candidate
              break
            }
          }
          if (!png) return
          const url = await readDataUrl(png)
          if (abort.signal.aborted || board !== current || current.getAttribute('previewStamp') === stamp) return
          if (readElements(current).map(elementKey).sort().join(',') !== stamp) return
          doc.transact(() => {
            current.setAttribute('preview', url)
            current.setAttribute('previewStamp', stamp)
          }, local)
        } catch { /* the board stays editable if a preview could not be generated */ }
      }, 1500)
    }

    const upload = async (current: Y.XmlElement, file: BinaryFileData) => {
      uploading.add(file.id)
      let saved = false
      try {
        const [, extension, data] = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(file.dataURL) ?? []
        if (!extension || !data) throw new Error('Unsupported image')
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
        const blob = new Blob([bytes], { type: `image/${extension}` })
        const form = new FormData()
        form.append('file', blob, `whiteboard-image-${randomId()}.${extension}`)
        const [attachment] = await api.upload<Attachment[]>(`/pages/${page.id}/attachments`, form)
        if (abort.signal.aborted || board !== current) return
        knownFiles.set(file.id, attachment.filename)
        void qc.invalidateQueries({ queryKey: ['attachments', page.id] })
        setError(null)
        saved = true
      } catch {
        failedUploads.add(file.id)
        if (!abort.signal.aborted) setError(t('Could not upload a whiteboard image.'))
      } finally {
        uploading.delete(file.id)
      }
      if (saved) syncChanges(file.id)
    }

    const syncChanges = (uploaded?: FileId) => {
      const current = board
      if ((!editable.current && !uploaded) || applying || !current) return
      const changed: ExcalidrawElement[] = []
      for (const e of canvas.getSceneElementsIncludingDeleted()) {
        if (seen.get(e.id) === e.versionNonce) continue
        if (uploaded && (e.type !== 'image' || e.fileId !== uploaded)) continue
        if (!e.isDeleted && e.type === 'image') {
          if (!e.fileId) continue
          if (!current.getAttribute(`${FILE}${e.fileId}`) && !knownFiles.has(e.fileId)) {
            const file = canvas.getFiles()[e.fileId]
            if (file && !uploading.has(e.fileId) && !failedUploads.has(e.fileId)) void upload(current, file)
            continue
          }
        }
        seen.set(e.id, e.versionNonce)
        changed.push(e)
      }
      if (changed.length) doc.transact(() => {
        for (const e of changed) {
          if (e.type === 'image' && e.fileId) {
            const name = knownFiles.get(e.fileId)
            if (name) current.setAttribute(`${FILE}${e.fileId}`, name)
          }
          // Keep a small deletion marker for sync; geometry and text stay only in local undo history.
          const value = e.isDeleted ? { id: e.id, type: e.type, version: e.version, versionNonce: e.versionNonce, updated: e.updated, isDeleted: true } : e
          current.setAttribute(`${ELEMENT}${e.id}`, JSON.stringify(value))
        }
      }, local)
      if (changed.length) preview(current)
      if (remotePending) refresh()
    }
    change.current = syncChanges

    const onScene = (events: Y.YEvent<Y.AbstractType<unknown>>[], txn: Y.Transaction) => {
      if (events.every((e) => e.target === board && e instanceof Y.YXmlEvent && !e.delta.length && [...e.attributesChanged].every((key) => key === 'preview' || key === 'previewStamp'))) return
      if (txn.origin !== local && !abort.signal.aborted) refresh()
    }
    const onSync = (synced: boolean) => {
      setConnected(synced)
      if (synced) {
        failedUploads.clear()
        syncChanges()
        refresh()
        setReady(true)
      }
    }
    const onAwareness = () => {
      const collaborators = new Map<SocketId, Collaborator>()
      for (const [id, state] of awareness.getStates()) {
        if (id === doc.clientID || !state.user) continue
        const p = state.pointer
        const pointer = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: Number(p.x), y: Number(p.y), tool: 'pointer' as const } : undefined
        collaborators.set(String(id) as SocketId, {
          username: state.user.name,
          color: { background: state.user.color, stroke: state.user.color },
          pointer,
          button: state.button === 'down' ? 'down' : 'up',
        })
      }
      canvas.updateScene({ collaborators })
    }
    pointer.current = ({ pointer: position, button }) => {
      if (!editable.current || performance.now() - lastPointerAt < 35) return
      lastPointerAt = performance.now()
      awareness.setLocalState({ user: { name: userName, color }, pointer: position, button })
    }
    clearPointer.current = () => awareness.setLocalStateField('pointer', null)
    fragment.observeDeep(onScene)
    provider.on('sync', onSync)
    awareness.on('change', onAwareness)
    return () => {
      abort.abort()
      window.clearTimeout(previewTimer)
      change.current = () => {}
      pointer.current = undefined
      clearPointer.current = () => {}
      fragment.unobserveDeep(onScene)
      provider.off('sync', onSync)
      awareness.off('change', onAwareness)
      provider.destroy()
      doc.destroy()
    }
  }, [canvas, page.id, userName, color, qc])

  useEffect(() => {
    if (!editing) clearPointer.current()
  }, [editing])

  const addStickyNote = () => {
    if (!canvas || !editing || !ready) return
    const state = canvas.getAppState()
    const { x, y } = viewportCoordsToSceneCoords({
      clientX: state.offsetLeft + state.width / 2,
      clientY: state.offsetTop + state.height / 2,
    }, state)
    const width = 180
    const height = 120
    const placed = canvas.getSceneElementsIncludingDeleted()
    let left = x - width / 2
    let top = y - height / 2
    // Keep successive notes at the same viewport position individually reachable.
    while (placed.some((element) => !element.isDeleted && element.type === 'rectangle' && element.x === left && element.y === top)) {
      left += 24
      top += 24
    }
    const note = convertToExcalidrawElements([{
      type: 'rectangle', x: left, y: top, width, height,
      backgroundColor: '#e7ae28', strokeColor: '#201704', fillStyle: 'solid', opacity: 100, roughness: 0,
      label: {
        text: t('New sticky note'), strokeColor: '#000000', fontFamily: FONT_FAMILY['Liberation Sans'],
        textAlign: 'center', verticalAlign: 'middle',
      },
    }])
    canvas.setActiveTool({ type: 'selection' })
    canvas.updateScene({
      // Unset the new indices so Excalidraw appends the note above existing elements.
      elements: [...placed, ...note.map((element) => ({ ...element, index: null }))],
      appState: { selectedElementIds: { [note[0].id]: true } },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    })
  }

  return (
    <section aria-label={t('Whiteboard')}>
      <div className="whiteboard-actions">
        {editing && <button type="button" className="btn" disabled={!ready} onClick={addStickyNote}><StickyNote size={16} />{' '}{t('Add sticky note')}</button>}
        {(!connected || error) && <span role="status">{error ?? (ready ? t('Reconnecting…') : t('Connecting…'))}</span>}
        <WhiteboardTimer key={page.id} pageId={page.id} editing={editing} />
      </div>
      <div className="whiteboard-canvas" onPointerLeave={() => clearPointer.current()}>
        <DrawingCanvas excalidrawAPI={setCanvas} theme={drawingIsDark() ? 'dark' : 'light'} viewModeEnabled={!editing || !ready}
          onChange={() => change.current()} onPointerUpdate={(event) => pointer.current?.(event)} validateEmbeddable={false} />
        {showPreview && <img className="whiteboard-preview" src={previewUrl} alt={page.title} />}
      </div>
    </section>
  )
}
