import { convertToExcalidrawElements, FONT_FAMILY, sceneCoordsToViewportCoords } from '@excalidraw/excalidraw'
import type { ExcalidrawElement, ExcalidrawTextElement } from '@excalidraw/excalidraw/element/types'
import type { AppState } from '@excalidraw/excalidraw/types'

export type NotePosition = { x: number; y: number }
type Appearance = { shape: Partial<ExcalidrawElement>; label: Partial<ExcalidrawTextElement> }
export type Note = NotePosition & { id: string; text: string; appearance?: Appearance }

export const STICKY_WIDTH = 180
export const STICKY_HEIGHT = 120
const PREFIX = 'wiki-private-sticky-'
const PRIVATE = 'wikiPrivateSticky'

export function stickyElements(position: NotePosition, text: string, privateNote?: Pick<Note, 'id' | 'appearance'>): ExcalidrawElement[] {
  const id = privateNote && `${PREFIX}${privateNote.id}`
  const elements = convertToExcalidrawElements([{
    type: 'rectangle', ...position, width: STICKY_WIDTH, height: STICKY_HEIGHT,
    backgroundColor: '#e7ae28', strokeColor: '#201704', fillStyle: 'solid', opacity: 100, roughness: 0,
    label: {
      text, strokeColor: '#000000', fontFamily: FONT_FAMILY['Liberation Sans'],
      textAlign: 'center', verticalAlign: 'middle',
    },
  }])
  if (!id) return elements.map((element) => ({ ...element, index: null }))
  return elements.map((element): ExcalidrawElement => element.type === 'text' ? {
    ...element, ...privateNote.appearance?.label, id: `${id}-text`, containerId: id, index: null, customData: { [PRIVATE]: true },
  } as ExcalidrawTextElement : {
    ...element, ...privateNote.appearance?.shape, id, index: null, boundElements: [{ type: 'text', id: `${id}-text` }], customData: { [PRIVATE]: true },
  } as ExcalidrawElement)
}

function hasPrivateMarker(element: ExcalidrawElement) {
  return element.id.startsWith(PREFIX) || element.customData?.[PRIVATE] === true
}

// Index actual scene elements, including deleted elements kept by native Undo. New text created
// by Excalidraw while editing a private rectangle does not necessarily inherit customData.
export function privateElementIds(elements: readonly ExcalidrawElement[], knownIds?: Set<string>) {
  const ids = knownIds ?? new Set<string>()
  for (const element of elements) if (hasPrivateMarker(element)) ids.add(element.id)
  for (const element of elements) if (element.type === 'text' && element.containerId && ids.has(element.containerId)) ids.add(element.id)
  return ids
}

export function privateSelection(state: AppState, ids: ReadonlySet<string>) {
  return Object.keys(state.selectedElementIds).some((id) => state.selectedElementIds[id] && ids.has(id))
}

export function splitStickyScene(elements: readonly ExcalidrawElement[], knownIds?: Set<string>) {
  const ids = privateElementIds(elements, knownIds)
  const privateItems: ExcalidrawElement[] = []
  const sharedItems: ExcalidrawElement[] = []
  for (const element of elements) (ids.has(element.id) ? privateItems : sharedItems).push(element)
  const sharedGroups = new Set(sharedItems.flatMap((e) => [...e.groupIds]))
  const privateGroups = new Set(privateItems.flatMap((e) => [...e.groupIds]))
  const mixedGroups = new Set([...privateGroups].filter((id) => sharedGroups.has(id)))
  const safe = (e: ExcalidrawElement, isPrivate: boolean): ExcalidrawElement => {
    const crosses = (id: string | null | undefined) => !!id && (ids.has(id) !== isPrivate)
    let element = e
    if (e.groupIds.some((id) => mixedGroups.has(id))) element = { ...element, groupIds: e.groupIds.filter((id) => !mixedGroups.has(id)) }
    if (crosses(e.frameId)) element = { ...element, frameId: null }
    if (e.boundElements?.some((bound) => crosses(bound.id))) element = { ...element, boundElements: e.boundElements.filter((bound) => !crosses(bound.id)) }
    if (element.type === 'text' && crosses(element.containerId)) element = { ...element, containerId: null }
    if (element.type === 'arrow') {
      if (crosses(element.startBinding?.elementId)) element = { ...element, startBinding: null }
      if (crosses(element.endBinding?.elementId)) element = { ...element, endBinding: null }
    }
    return element
  }
  return { shared: sharedItems.map((e) => safe(e, false)), privateItems: privateItems.map((e) => safe(e, true)), ids }
}

const SHAPE_FIELDS = ['width', 'height', 'angle', 'backgroundColor', 'strokeColor', 'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity', 'roundness', 'locked'] as const
const LABEL_FIELDS = ['x', 'y', 'width', 'height', 'angle', 'strokeColor', 'fontSize', 'fontFamily', 'lineHeight', 'textAlign', 'verticalAlign', 'text', 'autoResize', 'opacity'] as const

function pick<T extends object, K extends keyof T>(element: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, element[key]])) as Pick<T, K>
}

export function nativeNotes(elements: readonly ExcalidrawElement[]): Note[] {
  const labels = new Map(elements.flatMap((e) => !e.isDeleted && e.type === 'text' && e.containerId ? [[e.containerId, e] as const] : []))
  return elements.flatMap((e) => {
    if (e.isDeleted || e.type !== 'rectangle' || !e.id.startsWith(PREFIX)) return []
    const label = labels.get(e.id)
    const text = label?.originalText.trim()
    if (!label || !text) return []
    return [{ id: e.id.slice(PREFIX.length), x: e.x, y: e.y, text: Array.from(text).slice(0, 280).join(''),
      appearance: { shape: pick(e, SHAPE_FIELDS), label: pick(label, LABEL_FIELDS) } }]
  })
}

function stickyAuthor(element: ExcalidrawElement) {
  const name = element.customData?.wikiStickyAuthor
  return typeof name === 'string' && name ? name : null
}

function stickyCorner(element: ExcalidrawElement, inset: number) {
  const { x, y, width, height, angle } = element
  const dx = Math.max(0, width / 2 - 4)
  const dy = -Math.max(0, height / 2 - inset)
  return { sceneX: x + width / 2 + dx * Math.cos(angle) - dy * Math.sin(angle), sceneY: y + height / 2 + dx * Math.sin(angle) + dy * Math.cos(angle) }
}

export function noteBadges(elements: readonly ExcalidrawElement[], state: AppState, showLocks: boolean) {
  return elements.flatMap((e) => {
    if (e.isDeleted || e.type !== 'rectangle') return []
    const author = stickyAuthor(e)
    if (!author && !(showLocks && e.id.startsWith(PREFIX))) return []
    const anchor = sceneCoordsToViewportCoords(stickyCorner(e, author ? -2 : 4), state)
    return [{ id: e.id, x: anchor.x - state.offsetLeft, y: anchor.y - state.offsetTop, zoom: state.zoom.value, angle: e.angle, author }]
  })
}

// PNG previews are rendered from the public scene only. Draw a standalone attribution label
// for the preview without inserting an extra editable element into the saved scene.
export function stickyPreviewAuthors(elements: readonly ExcalidrawElement[]) {
  return elements.flatMap((e) => {
    if (e.isDeleted || e.type !== 'rectangle') return []
    const author = stickyAuthor(e)
    if (!author) return []
    const [label] = convertToExcalidrawElements([{
      type: 'text', x: 0, y: 0, text: author, fontSize: 12, strokeColor: '#4338a8', fontFamily: FONT_FAMILY['Liberation Sans'],
    }])
    const { sceneX, sceneY } = stickyCorner(e, -2)
    const dx = label.width / 2
    const dy = label.height / 2
    return [{ ...label, x: sceneX - dx * Math.cos(e.angle) + dy * Math.sin(e.angle) - dx,
      y: sceneY - dx * Math.sin(e.angle) - dy * Math.cos(e.angle) - dy, angle: e.angle }]
  })
}
