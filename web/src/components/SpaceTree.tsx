import { t } from '../i18n'
import { useId, useMemo, useRef, useState, type Dispatch, type DragEvent, type SetStateAction } from 'react'
import { LineIcon, parseSymbol } from '../icons'
import { useNavigate } from 'react-router-dom'
import { useCurrentPageId } from '../pagePath'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, ChevronDown, FileText, Folder, FolderPlus, Plus, Lock, Link2, ExternalLink, Presentation } from 'lucide-react'
import { api, can, type Space, type TreeNode } from '../api'
import { useToast } from '../ui'

interface TreeData {
  spaceId: string
  homePageId: string | null
  nodes: TreeNode[]
}

type DropPos = 'before' | 'after' | 'inside'

interface Props {
  space: Space
  open: Record<string, boolean>
  setOpen: Dispatch<SetStateAction<Record<string, boolean>>>
}

type CreateKind = 'page' | 'whiteboard'

function TreeCreateMenu({ label, size, onCreate }: { label: string; size: number; onCreate: (kind: CreateKind) => void }) {
  const id = useId()
  const menu = useRef<HTMLSpanElement>(null)
  const create = (kind: CreateKind) => {
    menu.current?.hidePopover()
    onCreate(kind)
  }
  return (
    <span className="tree-create" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="icon-btn"
        style={{ width: size, height: size }}
        title={label}
        aria-label={label}
        popoverTarget={id}
        onClick={(e) => {
          // Fallback for browsers with popovers but no CSS anchor positioning.
          const rect = e.currentTarget.getBoundingClientRect()
          menu.current?.style.setProperty('--create-left', `${rect.right}px`)
          menu.current?.style.setProperty('--create-top', `${rect.bottom}px`)
        }}
      >
        <Plus size={size === 22 ? 13 : 14} />
      </button>
      <span
        id={id}
        ref={menu}
        popover="auto"
        className="menu tree-create-menu"
        role="group"
        aria-label={label}
      >
        <button
          type="button"
          className="menu-item"
          // Let the browser focus this on popover open so Escape restores the trigger.
          ref={(button) => { button?.setAttribute('autofocus', '') }}
          onClick={() => create('page')}
        >
          <FileText size={15} /> {t('Page')}
        </button>
        <button type="button" className="menu-item" onClick={() => create('whiteboard')}><Presentation size={15} /> {t('Whiteboard')}</button>
      </span>
    </span>
  )
}

export default function SpaceTree({ space, open, setOpen }: Props) {
  const qc = useQueryClient()
  const nav = useNavigate()
  const toast = useToast()
  const active = useCurrentPageId()
  const tree = useQuery({ queryKey: ['tree', space.key], queryFn: () => api.get<TreeData>(`/spaces/${space.key}/tree`) })
  const [drag, setDrag] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ id: string; pos: DropPos } | null>(null)
  const canEdit = space.role === 'editor' || space.role === 'admin'
  const canAdd = canEdit && can(space, 'page.add')

  const { children, parentOf } = useMemo(() => {
    const children = new Map<string, TreeNode[]>()
    const parentOf = new Map<string, string | null>()
    const ids = new Set(tree.data?.nodes.map((n) => n.id))
    for (const n of tree.data?.nodes ?? []) {
      const p = n.parentId && ids.has(n.parentId) ? n.parentId : ''
      parentOf.set(n.id, p || null)
      children.set(p, [...(children.get(p) ?? []), n])
    }
    for (const list of children.values()) list.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))
    return { children, parentOf }
  }, [tree.data])

  // auto-expand ancestors of the active page
  const expanded = useMemo(() => {
    const e = { ...open }
    let cur = active ? parentOf.get(active) : null
    let guard = 0
    while (cur && guard++ < 200) {
      if (e[cur] === undefined) e[cur] = true
      cur = parentOf.get(cur) ?? null
    }
    return e
  }, [open, active, parentOf])

  const createChild = async (parentId: string | null, kind: CreateKind | 'folder') => {
    try {
      const r = await api.post<{ id: string }>('/pages', { spaceKey: space.key, parentId, kind, title: kind === 'folder' ? t('New folder') : t('Untitled') })
      if (parentId) setOpen((o) => ({ ...o, [parentId]: true }))
      await qc.invalidateQueries({ queryKey: ['tree', space.key] })
      nav(`/pages/${r.id}?new=1`)
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Could not create page'))
    }
  }

  const onDrop = async (e: DragEvent, target: TreeNode) => {
    e.preventDefault()
    const d = drop
    setDrop(null)
    if (!drag || !d || drag === target.id) return
    const body =
      d.pos === 'inside'
        ? { parentId: target.id }
        : { parentId: parentOf.get(target.id) ?? null, ...(d.pos === 'before' ? { beforeId: target.id } : { afterId: target.id }) }
    try {
      await api.post(`/pages/${drag}/move`, body)
      if (d.pos === 'inside') setOpen((o) => ({ ...o, [target.id]: true }))
      await qc.invalidateQueries({ queryKey: ['tree', space.key] })
      qc.invalidateQueries({ queryKey: ['page', drag] })
    } catch (err) {
      toast(err instanceof Error ? err.message : t('Move failed'))
    }
    setDrag(null)
  }

  const renderNodes = (parent: string, depth: number): React.ReactNode =>
    (children.get(parent) ?? []).map((n) => {
      const kids = children.get(n.id)
      const isOpen = !!expanded[n.id]
      const dropCls = drop?.id === n.id ? `drop-${drop.pos}` : ''
      return (
        <div key={n.id}>
          <div
            className={`tree-row ${active === n.id ? 'active' : ''} ${dropCls}`}
            style={{ paddingLeft: 4 + depth * 14 }}
            onClick={() => {
              if (n.kind === 'link' && n.url) {
                window.open(n.url, '_blank', 'noopener,noreferrer')
                return
              }
              if (kids?.length && !open[n.id]) setOpen((o) => ({ ...o, [n.id]: true }))
              nav(`/pages/${n.id}`, { state: { treeSpaceKey: space.key } })
            }}
            draggable={canEdit && n.id !== tree.data?.homePageId}
            onDragStart={(e) => {
              setDrag(n.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragEnd={() => {
              setDrag(null)
              setDrop(null)
            }}
            onDragOver={(e) => {
              if (!drag || drag === n.id) return
              e.preventDefault()
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
              const y = e.clientY - r.top
              const pos: DropPos = y < r.height * 0.28 ? 'before' : y > r.height * 0.72 ? 'after' : 'inside'
              if (drop?.id !== n.id || drop.pos !== pos) setDrop({ id: n.id, pos })
            }}
            onDragLeave={() => setDrop((d) => (d?.id === n.id ? null : d))}
            onDrop={(e) => onDrop(e, n)}
          >
            <span
              className="caret"
              onClick={(e) => {
                e.stopPropagation()
                setOpen((o) => ({ ...o, [n.id]: !isOpen }))
              }}
            >
              {kids?.length ? isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : null}
            </span>
            {n.kind === 'whiteboard' ? <Presentation size={14} style={{ flex: 'none' }} /> : parseSymbol(n.icon) ? <LineIcon group="symbols" name={parseSymbol(n.icon)!.name} size={14} style={{ flex: 'none' }} /> : n.kind === 'folder' ? <Folder size={14} style={{ flex: 'none' }} /> : n.kind === 'link' ? <Link2 size={14} style={{ flex: 'none', opacity: 0.8 }} /> : <FileText size={14} style={{ flex: 'none', opacity: 0.7 }} />}
            <span className={`title${n.draft ? ' tree-draft' : ''}`} style={{ marginLeft: 6 }}>
              {n.title || t('Untitled')}
            </span>
            {n.draft && <span className="tree-draft-badge">{t('draft')}</span>}
            {n.kind === 'link' && <ExternalLink size={11} className="faint" style={{ flex: 'none' }} aria-label={t('opens in a new tab')} />}
            {n.restricted && <Lock size={12} className="faint" />}
            {canAdd && (
              <span className="actions">
                <TreeCreateMenu label={t('Add child item')} size={22} onCreate={(kind) => createChild(n.id, kind)} />
              </span>
            )}
          </div>
          {isOpen && kids && renderNodes(n.id, depth + 1)}
        </div>
      )
    })

  return (
    <div style={{ marginTop: 6 }}>
      <div className="sidebar-section" style={{ marginTop: 8 }}>{t('Pages')}{' '}<span className="spacer" />
        {canAdd && (
          <>
            <button className="icon-btn" style={{ width: 24, height: 24 }} title={t('New folder at top level')} aria-label={t('New folder at top level')} onClick={() => createChild(null, 'folder')}>
              <FolderPlus size={14} />
            </button>
            <TreeCreateMenu label={t('Add item at top level')} size={24} onCreate={(kind) => createChild(null, kind)} />
          </>
        )}
      </div>
      {tree.isLoading ? <div style={{ padding: 8 }} className="spinner" /> : renderNodes('', 0)}
    </div>
  )
}
