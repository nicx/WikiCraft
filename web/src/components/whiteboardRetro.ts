import { convertToExcalidrawElements, serializeAsJSON } from '@excalidraw/excalidraw'

export function retroContent() {
  // Headings are shared board content, so every participant sees the same language.
  const columns = [
    { text: 'What went well?', background: '#e8f6ee', ink: '#235c42' },
    { text: 'What didn’t go well?', background: '#fff1e6', ink: '#8a4323' },
    { text: 'What will we do next?', background: '#edf1ff', ink: '#345396' },
  ]
  const panels = columns.flatMap(({ text, background, ink }, column) => {
    const x = column * 400
    return [
      {
        type: 'rectangle', x, y: 0, width: 368, height: 460, locked: true,
        backgroundColor: background, strokeColor: ink, fillStyle: 'solid', roughness: 0, roundness: { type: 3 },
      },
      { type: 'text', x: x + 24, y: 24, text, fontSize: 24, locked: true, strokeColor: ink },
    ] as const
  })
  const elements = convertToExcalidrawElements([
    { type: 'text', x: 0, y: -68, text: 'Retrospective', fontSize: 36, locked: true },
    ...panels,
  ])
  const scene = serializeAsJSON(elements, {}, {}, 'local')
  return { type: 'doc', content: [{ type: 'drawing', attrs: { scene } }] }
}
