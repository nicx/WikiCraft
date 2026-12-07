import { convertToExcalidrawElements, serializeAsJSON } from '@excalidraw/excalidraw'

export function retroContent() {
  // Saved board content, in English like the built-in page templates (and with the same headings
  // as the retrospective page template).
  const columns = [
    { text: 'What went well?', background: '#e8f6ee', ink: '#235c42' },
    { text: 'What could be improved?', background: '#fff1e6', ink: '#8a4323' },
    { text: 'Action items', background: '#edf1ff', ink: '#345396' },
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
  // 'local' keeps the `files` object the server requires ('database' leaves it out)
  const scene = serializeAsJSON(elements, {}, {}, 'local')
  return { type: 'doc', content: [{ type: 'drawing', attrs: { scene } }] }
}
