import { useMemo, type ComponentProps } from 'react'
import { Excalidraw } from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'

// The fonts are self-hosted (see scripts/copy-excalidraw-assets.mjs).
;(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/'

export function drawingIsDark() {
  const theme = document.documentElement.dataset.theme
  return theme === 'dark' || (!theme && matchMedia('(prefers-color-scheme: dark)').matches)
}

export default function DrawingCanvas({ scene, ...props }: Pick<ComponentProps<typeof Excalidraw>, 'autoFocus' | 'excalidrawAPI' | 'theme' | 'viewModeEnabled' | 'validateEmbeddable' | 'onChange' | 'onPointerUpdate'> & { scene?: string | null }) {
  const initialData = useMemo(() => {
    try {
      return scene ? JSON.parse(scene) : undefined
    } catch {
      return undefined
    }
  }, [scene])
  return <Excalidraw {...props} initialData={initialData} UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false } }} />
}
