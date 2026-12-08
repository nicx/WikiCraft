import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { CaptureUpdateAction, exportToBlob, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw'
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types'
import type { AppState, BinaryFileData, Collaborator, DataURL, ExcalidrawImperativeAPI, SocketId } from '@excalidraw/excalidraw/types'
import { useQueryClient } from '@tanstack/react-query'
import { Lock, StickyNote } from 'lucide-react'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { api, userColor, type Attachment, type Page, type User } from '../api'
import DrawingCanvas, { drawingIsDark } from '../editor/DrawingCanvas'
import { t } from '../i18n'
import { randomId } from '../upload'
import WhiteboardTimer from './WhiteboardTimer'
import { PrivateNotesControls, usePrivateNotes } from './WhiteboardPrivateNotes'
import { nativeNotes, noteBadges, privateElementIds, privateSelection, splitStickyScene, stickyElements, stickyPreviewAuthors, STICKY_HEIGHT, STICKY_WIDTH, type NotePosition } from './nativeWhiteboardNotes'

const ELEMENT = 'element:'
const FILE = 'file:'
const elementKey = (e: ExcalidrawElement) => `${e.id}:${e.versionNonce}`

function newStickyPosition(canvas: ExcalidrawImperativeAPI, occupied: readonly NotePosition[]): NotePosition {
  const state = canvas.getAppState()
  const center = viewportCoordsToSceneCoords({ clientX: state.offsetLeft + state.width / 2, clientY: state.offsetTop + state.height / 2 }, state)
  let x = center.x - STICKY_WIDTH / 2
  let y = center.y - STICKY_HEIGHT / 2
  // Keep successive notes at the same viewport position individually reachable.
  while (occupied.some((position) => position.x === x && position.y === y)) {
    x += 24
    y += 24
  }
  return { x, y }
}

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
  const privateNotes = usePrivateNotes(page.id, user?.id, editing)
  const refreshPrivateNotes = privateNotes.refresh
  const privateRound = privateNotes.round?.status === 'open' ? privateNotes.round : null
  const revealedIds = privateNotes.round?.revealedIds ?? []
  const privateIds = useRef(new Set<string>())
  const roundOpen = useRef(false)
  roundOpen.current = !!privateRound
  const [badges, setBadges] = useState<ReturnType<typeof noteBadges>>([])
  const hasLocks = badges.some((badge) => !badge.author)
  const saveDrafts = useRef<(elements: readonly ExcalidrawElement[]) => void>(() => {})
  const flushDrafts = useRef<() => Promise<void>>(async () => {})
  const submitNotes = useRef(privateNotes.command.mutateAsync)
  submitNotes.current = privateNotes.command.mutateAsync
  const notesSelected = useRef(false)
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
    const PRIVATE_NOTES_CHANGED = 16 // collab.rs: Room::private_notes_changed
    const onPrivateNotesChanged = () => {
      if (editable.current) void refreshPrivateNotes()
    }
    provider.messageHandlers[PRIVATE_NOTES_CHANGED] = onPrivateNotesChanged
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
      const drafts = roundOpen.current ? splitStickyScene(canvas.getSceneElementsIncludingDeleted(), privateIds.current).privateItems : []
      canvas.updateScene({ elements: [...remote, ...pending, ...drafts], captureUpdate: CaptureUpdateAction.NEVER })
      if (replaced) canvas.history.clear()
      // Excalidraw can repair equal fractional indices after a concurrent insert. Do not
      // send the repaired scene back as a local edit until a user actually changes it.
      const pendingIds = new Set(pending.map((e) => e.id))
      seen = new Map(canvas.getSceneElementsIncludingDeleted().filter((e) => !pendingIds.has(e.id) && !privateIds.current.has(e.id)).map((e) => [e.id, e.versionNonce]))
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
        const elements = readElements(current)
        const stamp = elements.map(elementKey).sort().join(',')
        if (!elements.length || current.getAttribute('previewStamp') === stamp) return
        if (elements.some((e) => e.type === 'image' && (!e.fileId || !canvas.getFiles()[e.fileId]))) return
        try {
          const previewElements = [...elements, ...stickyPreviewAuthors(elements)]
          const renderPreview = (maxWidthOrHeight: number) => exportToBlob({
            elements: previewElements,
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
      const scene = canvas.getSceneElementsIncludingDeleted()
      const originals = new Map(scene.map((element) => [element.id, element]))
      const { shared, privateItems } = splitStickyScene(scene, privateIds.current)
      const state = canvas.getAppState()
      const gestureActive = state.newElement || state.multiElement || state.resizingElement || state.selectedElementsAreBeingDragged || state.editingLinearElement
      const rejectedArrows = new Set<string>()
      for (const e of shared) {
        if (e.type === 'arrow') {
          const original = originals.get(e.id)
          if (original?.type === 'arrow' && (original.startBinding !== e.startBinding || original.endBinding !== e.endBinding)) {
            rejectedArrows.add(e.id)
            continue
          }
          if (privateItems.length && gestureActive) continue
        }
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
      if (!gestureActive && [...shared, ...privateItems].some((e) => e !== originals.get(e.id))) {
        const publicArrows = new Map(readElements(current).filter((e) => e.type === 'arrow').map((e) => [e.id, e]))
        applying = true
        canvas.updateScene({ elements: [...shared, ...privateItems].flatMap((e) => {
          if (!rejectedArrows.has(e.id)) return [e]
          const restored = publicArrows.get(e.id)
          return restored ? [restored] : []
        }), captureUpdate: CaptureUpdateAction.NEVER })
        applying = false
      }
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
        onPrivateNotesChanged()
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
      if (!editable.current || roundOpen.current || performance.now() - lastPointerAt < 35) return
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
  }, [canvas, page.id, userName, color, qc, refreshPrivateNotes])

  useEffect(() => {
    if (!editing) clearPointer.current()
  }, [editing])

  useEffect(() => {
    if (!canvas || !ready) return
    const scene = splitStickyScene(canvas.getSceneElementsIncludingDeleted(), privateIds.current)
    const round = privateRound
    if (!round) {
      if (scene.privateItems.length) {
        canvas.updateScene({ elements: scene.shared, appState: { selectedElementIds: {}, editingTextElement: null }, captureUpdate: CaptureUpdateAction.NEVER })
        // Undo must not reintroduce a draft after its round closes.
        canvas.history.clear()
      }
      return
    }
    clearPointer.current()
    const drafts = round.notes.flatMap((note) => stickyElements(note, note.text, note))
    privateElementIds(drafts, privateIds.current)
    let deadline: number | undefined
    let active = true
    let inFlight: Promise<void> | undefined
    let wanted = new Map(nativeNotes(drafts).map((note) => [note.id, note]))
    const saved = new Map([...wanted].map(([id, note]) => [id, JSON.stringify(note)]))
    const flush = async () => {
      if (!active) return
      if (inFlight) {
        await inFlight
        return flush()
      }
      const target = wanted
      const persist = async () => {
        for (const id of new Set([...target.keys(), ...saved.keys()])) {
          if (!active) break
          const note = target.get(id)
          if (note) {
            const content = JSON.stringify(note)
            if (saved.get(id) === content) continue
            const { id: noteId, ...data } = note
            await submitNotes.current({ action: 'save', roundId: round.id, noteId, ...data })
            saved.set(id, content)
          } else if (saved.has(id)) {
            await submitNotes.current({ action: 'delete', roundId: round.id, noteId: id })
            saved.delete(id)
          }
        }
      }
      inFlight = persist().finally(() => { inFlight = undefined })
      await inFlight
      if (target !== wanted) await flush()
    }
    saveDrafts.current = (elements) => {
      const next = new Map(nativeNotes(elements).map((note) => [note.id, note]))
      if (JSON.stringify([...wanted.values()]) === JSON.stringify([...next.values()])) return
      wanted = next
      window.clearTimeout(deadline)
      deadline = window.setTimeout(() => { void flush().catch(() => { /* the mutation reports the error */ }) }, 240)
    }
    flushDrafts.current = async () => {
      saveDrafts.current(splitStickyScene(canvas.getSceneElementsIncludingDeleted(), privateIds.current).privateItems)
      window.clearTimeout(deadline)
      await flush()
    }
    canvas.updateScene({ elements: [...scene.shared, ...drafts], captureUpdate: CaptureUpdateAction.NEVER })
    return () => {
      active = false
      window.clearTimeout(deadline)
      saveDrafts.current = () => {}
      flushDrafts.current = async () => {}
    }
  }, [canvas, ready, privateRound?.id, user?.id])

  const onWhiteboardChange = (elements: readonly ExcalidrawElement[], state: AppState) => {
    const { privateItems, ids } = splitStickyScene(elements, privateIds.current)
    const privateSelected = privateSelection(state, ids)
    if (privateSelected) {
      const selected = Object.keys(state.selectedElementIds).filter((id) => state.selectedElementIds[id])
      if (selected.some((id) => !ids.has(id))) {
        const selectedElementIds = Object.fromEntries(selected.filter((id) => ids.has(id) === notesSelected.current).map((id) => [id, true as const]))
        canvas?.updateScene({ appState: { selectedElementIds, selectedGroupIds: {} }, captureUpdate: CaptureUpdateAction.NEVER })
      } else notesSelected.current = true
    } else notesSelected.current = false
    if (roundOpen.current) saveDrafts.current(privateItems)
    const nextBadges = noteBadges(elements, state, roundOpen.current)
    setBadges((current) => JSON.stringify(current) === JSON.stringify(nextBadges) ? current : nextBadges)
    change.current()
  }

  useEffect(() => {
    if (!canvas) return
    const blockPrivateClipboard = (event: Event) => {
      const target = event.target
      const state = canvas.getAppState()
      const ids = privateIds.current
      if (target instanceof HTMLElement && (target.matches('input, textarea') || target.isContentEditable)) {
        const text = state.editingTextElement
        if (!target.matches('.excalidraw-wysiwyg') || text?.type !== 'text') return
        if (!ids.has(text.id) && !(text.containerId && ids.has(text.containerId))) return
      } else if (!privateSelection(state, ids)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      if ((event.ctrlKey || event.metaKey) && (key === 'c' || key === 'x')) blockPrivateClipboard(event)
    }
    // Excalidraw can write to the clipboard in its keydown handler, before a DOM copy event.
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('copy', blockPrivateClipboard, true)
    window.addEventListener('cut', blockPrivateClipboard, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('copy', blockPrivateClipboard, true)
      window.removeEventListener('cut', blockPrivateClipboard, true)
    }
  }, [canvas])

  const addStickyNote = (privateNote: boolean) => {
    if (!canvas || !editing || !ready) return
    const placed = canvas.getSceneElementsIncludingDeleted()
    const rectangles = placed.filter((element) => !element.isDeleted && element.type === 'rectangle')
    if (privateNote && !privateRound) return
    const { x, y } = newStickyPosition(canvas, rectangles)
    let draft: { id: string } | undefined
    if (privateNote) {
      // Match the UUID format returned by the API, including on plain HTTP.
      const hex = randomId()
      const variant = (Number.parseInt(hex[16], 16) & 3) | 8
      draft = { id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant.toString(16)}${hex.slice(17, 20)}-${hex.slice(20)}` }
    }
    const note = stickyElements({ x, y }, t('New sticky note'), draft)
    if (privateNote) privateElementIds(note, privateIds.current)
    canvas.setActiveTool({ type: 'selection' })
    canvas.updateScene({
      elements: [...placed, ...note],
      appState: { selectedElementIds: { [note[0].id]: true } },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    })
  }

  return (
    <section aria-label={t('Whiteboard')}>
      <div className="whiteboard-actions">
        {editing && <button type="button" className="btn" disabled={!ready} onClick={() => addStickyNote(false)}><StickyNote size={16} />{' '}{t('Add sticky note')}</button>}
        {privateRound && <>
          <button type="button" className="btn" disabled={!ready || privateNotes.busy} onClick={() => addStickyNote(true)}>
            <Lock size={15} aria-hidden="true" /> {t('Add private sticky note')}
          </button>
          <span className="small muted" role="status">{privateRound.anonymous
            ? <>{t('Anonymous round')} · {t('Position and style stay visible. Exact overlaps between participants are shifted slightly.')}</>
            : t('Named round')}</span>
        </>}
        {revealedIds.length > 0 && <button type="button" className="btn" disabled={!ready} onClick={() => {
          const ids = new Set(revealedIds)
          const notes = canvas?.getSceneElements().filter((e) => ids.has(e.id))
          if (notes?.length) canvas?.scrollToContent(notes, { fitToContent: true, animate: true })
        }}>{t('Go to revealed notes')}</button>}
        {(!connected || error) && <span role="status">{error ?? (ready ? t('Reconnecting…') : t('Connecting…'))}</span>}
        <WhiteboardTimer key={page.id} pageId={page.id} editing={editing}><PrivateNotesControls notes={privateNotes} beforeReveal={() => flushDrafts.current()} /></WhiteboardTimer>
      </div>
      <div className={`whiteboard-canvas${hasLocks ? ' whiteboard-with-private-drafts' : ''}`} onPointerLeave={() => clearPointer.current()}
        onKeyDownCapture={(event) => {
          if (hasLocks && (event.metaKey || event.ctrlKey) && (event.key === '/' || (event.shiftKey && event.key.toLowerCase() === 'p'))) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        onContextMenuCapture={(event) => {
          if (!canvas || !hasLocks) return
          const state = canvas.getAppState()
          const { x, y } = viewportCoordsToSceneCoords({ clientX: event.clientX, clientY: event.clientY }, state)
          const onPrivate = canvas.getSceneElements().some((e) => privateIds.current.has(e.id) && e.type === 'rectangle' &&
            Math.abs(x - e.x - e.width / 2) <= Math.hypot(e.width, e.height) / 2 && Math.abs(y - e.y - e.height / 2) <= Math.hypot(e.width, e.height) / 2)
          if (onPrivate || privateSelection(state, privateIds.current)) { event.preventDefault(); event.stopPropagation() }
        }}>
        <DrawingCanvas excalidrawAPI={setCanvas} theme={drawingIsDark() ? 'dark' : 'light'} viewModeEnabled={!editing || !ready}
          onChange={onWhiteboardChange} privateDrafts={hasLocks}
          onPaste={(data) => !(data.elements?.length && privateElementIds(data.elements).size)}
          onDuplicate={(next, previous) => {
            if (canvas && privateSelection(canvas.getAppState(), privateIds.current)) return [...previous]
            const seen = new Set(previous.map((element) => element.id))
            const ids = privateElementIds(next, privateIds.current)
            return next.filter((element) => seen.has(element.id) || !ids.has(element.id))
          }}
          onPointerUpdate={(event) => pointer.current?.(event)} validateEmbeddable={false} />
        {showPreview && <img className="whiteboard-preview" src={previewUrl} alt={page.title} />}
        {ready && badges.map(({ id, x, y, zoom, angle, author }) => {
          const transform = `rotate(${angle}rad) scale(${zoom})`
          if (author) return <bdi key={id} className="whiteboard-sticky-author" style={{ left: x, top: y, transform: `${transform} translate(-100%, -100%)` }}>{author}</bdi>
          return privateRound && <span key={id} className="whiteboard-private-lock" aria-label={t('Private sticky note')}
            role="img" style={{ left: x, top: y, transform }}><Lock size={15} aria-hidden="true" /></span>
        })}
      </div>
    </section>
  )
}
