import { useCallback, useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../api'
import { t } from '../i18n'
import { useToast } from '../ui'

import type { Note } from './nativeWhiteboardNotes'

export type Round = {
  id: string
  anonymous: boolean
  status: 'open' | 'revealing' | 'revealed'
  canModerate: boolean
  notes: Note[]
  revealedIds: string[]
}
type Command =
  | { action: 'start'; anonymous: boolean }
  | ({ action: 'save'; roundId: string; noteId: string } & Omit<Note, 'id'>)
  | { action: 'delete'; roundId: string; noteId: string }
  | { action: 'reveal' | 'cancel'; roundId: string }

export function usePrivateNotes(pageId: string, userId: string | undefined, editing: boolean) {
  const qc = useQueryClient()
  const toast = useToast()
  const path = `/pages/${pageId}/private-notes`
  const queryKey = useMemo(() => ['whiteboard-private-notes', pageId, userId], [pageId, userId])
  const refresh = useCallback(async () => {
    // A lifecycle event can arrive while the initial, now outdated GET is in flight.
    await qc.cancelQueries({ queryKey })
    await qc.invalidateQueries({ queryKey })
  }, [qc, queryKey])
  const query = useQuery({
    queryKey,
    queryFn: () => api.get<Round | null>(path),
    enabled: !!userId && editing,
    retry: false,
  })
  const command = useMutation({
    mutationFn: (input: Command) => api.post<Round | null>(path, input),
    onSuccess: async (round, input) => {
      if (input.action === 'save' || input.action === 'delete') {
        qc.setQueryData<Round | null>(queryKey, (current) => current?.status === 'open' && round?.status === 'open' &&
          current.id === input.roundId && round.id === input.roundId ? round : current)
      } else {
        await refresh()
      }
    },
    onError: (e) => {
      toast(e instanceof ApiError ? e.message : t('Could not update private notes'))
      void qc.invalidateQueries({ queryKey })
    },
  })
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)
  return { round: !denied && editing ? query.data : undefined, busy: command.isPending, command, refresh }
}

export type PrivateNotes = ReturnType<typeof usePrivateNotes>

export function PrivateNotesControls({ notes, beforeReveal }: { notes: PrivateNotes; beforeReveal: () => Promise<void> }) {
  const [anonymous, setAnonymous] = useState(true)
  const [preparingReveal, setPreparingReveal] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const cancelQuestion = useId()
  const { round, busy, command } = notes
  if (round === undefined) return null
  const keepRound = () => {
    setConfirmCancel(null)
    requestAnimationFrame(() => cancelButton.current?.focus())
  }
  return <div className="workshop-private-notes" role="group" aria-label={t('Private sticky notes')}>
    <div className="workshop-panel-title">{t('Private sticky notes')}</div>
    {round?.status === 'open' ? <>
      <p className="small">{round.anonymous ? t('This round will be revealed anonymously. Position and style remain visible.') : t('This round will be revealed with names.')}</p>
      {round.canModerate && (confirmCancel === round.id ? <div className="workshop-cancel-confirmation" role="group" aria-labelledby={cancelQuestion} onKeyDown={(e) => {
        if (e.key !== 'Escape' || busy) return
        e.stopPropagation()
        keepRound()
      }}>
        <p id={cancelQuestion} className="small">{t('Cancel this round and discard all unrevealed private notes?')}</p>
        <div className="workshop-timer-buttons">
          <button type="button" className="btn" autoFocus disabled={busy} onClick={keepRound}>{t('Keep round open')}</button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => {
            command.mutate({ action: 'cancel', roundId: round.id }, { onSuccess: () => setConfirmCancel(null) })
          }}>{t('Cancel round')}</button>
        </div>
      </div> : <div className="workshop-timer-buttons">
        <button type="button" className="btn btn-primary" disabled={preparingReveal} onClick={async () => {
          setPreparingReveal(true)
          try {
            await beforeReveal()
            await command.mutateAsync({ action: 'reveal', roundId: round.id })
          } catch { /* the mutation reports the error; keep the round open if saving failed */ }
          finally { setPreparingReveal(false) }
        }}>
          {t('Reveal all notes')}
        </button>
        <button ref={cancelButton} type="button" className="btn" disabled={busy || preparingReveal} onClick={() => setConfirmCancel(round.id)}>{t('Cancel round')}</button>
      </div>)}
    </> : round?.status === 'revealing' ? <p className="small" role="status">{t('Revealing notes…')}</p> : <form className="workshop-start-form" onSubmit={(e) => {
      e.preventDefault()
      command.mutate({ action: 'start', anonymous })
    }}>
      <label className="small">{t('Reveal mode')}
        <select className="input input-sm" value={anonymous ? 'anonymous' : 'named'} onChange={(e) => setAnonymous(e.target.value === 'anonymous')}>
          <option value="anonymous">{t('Anonymous reveal')}</option>
          <option value="named">{t('Reveal with names')}</option>
        </select>
      </label>
      <button type="submit" className="btn btn-primary" disabled={busy}>{t('Start private round')}</button>
    </form>}
  </div>
}
