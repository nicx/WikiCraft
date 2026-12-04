import { t } from '../i18n'
import { useState } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Star } from 'lucide-react'
import { api, formatDate, type Space } from '../api'
import { ErrorBox, SpaceIcon, Spinner, useFeatures, useMe } from '../ui'
import CreateSpaceDialog from '../components/CreateSpaceDialog'

export default function SpacesPage() {
  const me = useMe()
  const features = useFeatures()
  const [q, setQ] = useState('')
  const [create, setCreate] = useState(false)
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: () => api.get<Space[]>('/spaces') })
  const [category, setCategory] = useState<string | null>(null)
  const [starredOnly, setStarredOnly] = useState(false)
  // team or personal spaces only, or the archived ones (read-only)
  const [kind, setKind] = useState<'all' | 'team' | 'personal' | 'archived'>('all')
  const archived = useQuery({ queryKey: ['spaces', 'archived'], queryFn: () => api.get<Space[]>('/spaces?archived=true'), enabled: kind === 'archived' })
  const qc = useQueryClient()
  const signedIn = !!me.data?.user
  const canCreateSpace = features.memberSpaceCreation === true
  const toggleStar = async (s: Space) => {
    await (s.starred ? api.del(`/spaces/${s.key}/star`) : api.put(`/spaces/${s.key}/star`))
    qc.setQueryData<Space[]>(['spaces'], (old) => old?.map((x) => (x.id === s.id ? { ...x, starred: !s.starred } : x)))
  }
  // starred first, then by name (the server sorts by name)
  const source = kind === 'archived' ? archived.data : spaces.data
  const all = [...(source ?? [])].sort((a, b) => Number(!!b.starred) - Number(!!a.starred))
  const anyPersonal = (spaces.data ?? []).some((s) => s.personalOwnerId)
  const anyStarred = all.some((s) => s.starred)
  const categories = [...new Set(all.map((s) => s.category).filter((c): c is string => !!c))].sort((a, b) => a.localeCompare(b))
  const list = all.filter(
    (s) =>
      (!q || s.name.toLowerCase().includes(q.toLowerCase()) || s.key.toLowerCase().includes(q.toLowerCase())) &&
      (category === null || (s.category ?? '') === category) &&
      (!starredOnly || !!s.starred) &&
      (kind !== 'team' || !s.personalOwnerId) &&
      (kind !== 'personal' || !!s.personalOwnerId),
  )
  // grouped by category (uncategorised last) when there are categories and none is picked
  const groups: [string | null, Space[]][] =
    categories.length && category === null
      ? [...categories.map((c): [string | null, Space[]] => [c, list.filter((s) => s.category === c)]), [t('Other'), list.filter((s) => !s.category)]]
      : [[null, list]]
  return (
    <div className="content-pad">
      <div className="row">
        <h1 style={{ margin: 0 }}>{t('Spaces')}</h1>
        <span className="spacer" />
        {canCreateSpace && (
          <button className="btn btn-primary" onClick={() => setCreate(true)}>
            <Plus size={15} />{' '}{t('Create space')}</button>
        )}
      </div>
      <input className="input" style={{ margin: '18px 0 10px', maxWidth: 360 }} placeholder={t('Filter spaces')} value={q} onChange={(e) => setQ(e.target.value)} />
      {signedIn && (
        <div className="chips" style={{ marginBottom: 8 }} role="group" aria-label={t('Kind of space')}>
          {(['all', 'team', ...(anyPersonal ? ['personal'] : []), 'archived'] as const).map((k) => (
            <button key={k} className={`chip${kind === k ? ' active' : ''}`} aria-pressed={kind === k} onClick={() => setKind(k as typeof kind)}>
              {k === 'all' ? t('All spaces') : k === 'team' ? t('Team spaces') : k === 'personal' ? t('Personal spaces') : t('Archived')}
            </button>
          ))}
        </div>
      )}
      {kind === 'archived' && archived.data?.length === 0 && <div className="empty">{t('No archived spaces you can read.')}</div>}
      {(categories.length > 0 || anyStarred) && (
        <div className="chips" style={{ marginBottom: 14 }}>
          {anyStarred && (
            <button className={`chip${starredOnly ? ' active' : ''}`} aria-pressed={starredOnly} onClick={() => setStarredOnly((v) => !v)}>
              <Star size={12} style={{ verticalAlign: -1 }} />{' '}{t('Starred')}</button>
          )}
          {categories.length > 0 && <button className={`chip${category === null ? ' active' : ''}`} onClick={() => setCategory(null)}>{t('All')}</button>}
          {categories.map((c) => (
            <button key={c} className={`chip${category === c ? ' active' : ''}`} onClick={() => setCategory(category === c ? null : c)}>{c}</button>
          ))}
          {categories.length > 0 && all.some((s) => !s.category) && (
            <button className={`chip${category === '' ? ' active' : ''}`} onClick={() => setCategory(category === '' ? null : '')}>{t('Other')}</button>
          )}
        </div>
      )}
      <table className="list">
        <thead>
          <tr>
            <th>{t('Space')}</th>
            <th>{t('Key')}</th>
            <th>{t('Pages')}</th>
            <th>{t('Your role')}</th>
          </tr>
        </thead>
        {groups.filter(([, rows]) => rows.length).map(([title, rows]) => (
        <tbody key={title ?? ''}>
          {title !== null && (
            <tr className="list-group">
              <td colSpan={4}>{title}</td>
            </tr>
          )}
          {rows.map((s) => (
            <tr key={s.id}>
              <td>
                <div className="row" style={{ gap: 6 }}>
                  <Link to={`/spaces/${s.key}`} className="row" style={{ color: 'var(--text)' }}>
                    <SpaceIcon space={s} /> <b>{s.name}</b>
                  </Link>
                  {s.archivedAt && <span className="badge">{t('archived {date}', { date: formatDate(s.archivedAt) })}</span>}
                  {s.personalOwnerId && kind !== 'personal' && <span className="badge">{t('personal')}</span>}
                  {signedIn && !s.archivedAt && (
                    <button
                      type="button"
                      className={`icon-btn star-toggle${s.starred ? ' on' : ''}`}
                      title={s.starred ? t('Unstar') : t('Star this space')}
                      aria-label={s.starred ? t('Unstar {name}', { name: s.name }) : t('Star {name}', { name: s.name })}
                      aria-pressed={!!s.starred}
                      onClick={() => toggleStar(s)}
                    >
                      <Star size={14} fill={s.starred ? 'currentColor' : 'none'} />
                    </button>
                  )}
                </div>
                {s.description && <div className="faint small" style={{ marginLeft: 32 }}>{s.description.slice(0, 140)}</div>}
              </td>
              <td><span className="badge">{s.key}</span></td>
              <td>{s.pageCount}</td>
              <td><span className="badge badge-accent">{s.role}</span></td>
            </tr>
          ))}
        </tbody>
        ))}
      </table>
      {create && canCreateSpace && <CreateSpaceDialog onClose={() => setCreate(false)} />}
    </div>
  )
}

/** `/spaces/:key` → the space's home page. */
export function SpaceHome() {
  const { key } = useParams()
  const space = useQuery({ queryKey: ['space', key], queryFn: () => api.get<Space>(`/spaces/${key}`) })
  if (space.isLoading) return <div className="content-pad"><Spinner /></div>
  if (space.error) return <div className="content-pad"><ErrorBox error={space.error} /></div>
  if (space.data?.homePageId) return <Navigate to={`/pages/${space.data.homePageId}`} replace />
  return <div className="content-pad empty">{t('This space has no home page yet.')}</div>
}
