import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, SlidersHorizontal, Timer } from 'lucide-react'
import { api, ApiError } from '../api'
import { t } from '../i18n'
import { useToast } from '../ui'

type TimerSnapshot = {
  revision: number
  remainingMs: number
  status: 'idle' | 'running' | 'paused' | 'finished'
}

type TimerCommand = { action: 'start'; seconds: number } | { action: 'pause' | 'resume' | 'extend' | 'reset' }

async function sampleTimer(request: Promise<TimerSnapshot>) {
  const start = performance.now()
  const snapshot = await request
  return { ...snapshot, sampledAt: (start + performance.now()) / 2 }
}

export default function WhiteboardTimer({ pageId, editing, children }: { pageId: string; editing: boolean; children?: ReactNode }) {
  const qc = useQueryClient()
  const toast = useToast()
  const path = `/pages/${pageId}/timer`
  const queryKey = ['whiteboard-timer', pageId]
  const workshop = useRef<HTMLDetailsElement>(null)
  const trigger = useRef<HTMLElement>(null)
  const [minutes, setMinutes] = useState('5')
  const [tick, setTick] = useState(() => performance.now())
  const { data: timer, error } = useQuery({
    queryKey,
    queryFn: () => sampleTimer(api.get<TimerSnapshot>(path)),
    // poll quickly while a countdown is on; idle boards only need to notice a start
    refetchInterval: (query) => (['running', 'paused'].includes(query.state.data?.status ?? '') ? 2500 : 5000),
    retry: false,
  })
  const command = useMutation({
    mutationFn: (input: TimerCommand & { revision: number }) => sampleTimer(api.post<TimerSnapshot>(path, input)),
    onSuccess: async (snapshot, { action }) => {
      await qc.cancelQueries({ queryKey })
      qc.setQueryData(queryKey, snapshot)
      if ((action === 'start' || action === 'reset') && workshop.current?.open) {
        const restoreFocus = workshop.current.contains(document.activeElement)
        workshop.current.open = false
        if (restoreFocus) trigger.current?.focus()
      }
    },
    onError: (e) => {
      toast(e instanceof ApiError ? e.message : t('Could not update the timer'))
      void qc.invalidateQueries({ queryKey })
    },
  })
  const running = timer?.status === 'running'
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => setTick(performance.now()), 200)
    return () => window.clearInterval(id)
  }, [running])
  useEffect(() => {
    if (!editing) return
    const dismiss = (event: PointerEvent) => {
      const panel = workshop.current
      if (panel?.open && !panel.contains(event.target as Node)) panel.open = false
    }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [editing])

  const visibleTimer = !(error instanceof ApiError && [401, 403, 404].includes(error.status)) ? timer : undefined
  if (!editing && (!visibleTimer || visibleTimer.status === 'idle')) return null
  const remaining = visibleTimer ? Math.max(0, Math.ceil((visibleTimer.remainingMs - (running ? Math.max(0, tick - visibleTimer.sampledAt) : 0)) / 1000)) : 0
  const status = running && remaining === 0 ? 'finished' : visibleTimer?.status ?? 'idle'
  const time = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
  const duration = Number(minutes)
  const disabled = command.isPending || !!error
  const canStart = !disabled && Number.isInteger(duration) && duration >= 1 && duration <= 120
  const send = (input: TimerCommand) => { if (visibleTimer) command.mutate({ ...input, revision: visibleTimer.revision }) }

  return <div className="whiteboard-workshop">
    {visibleTimer && status !== 'idle' && <div className="whiteboard-timer-status">
      <Timer size={16} aria-hidden="true" />
      <span className="timer-remaining" role="timer" aria-label={t('Time remaining')}>{time}</span>
      <span role="status">
        {error ? t('Reconnecting…') : status === 'paused' ? t('Timer paused') : status === 'finished' ? t('Time is up!') : null}
      </span>
    </div>}
    {editing && <details ref={workshop} onBlur={(e) => {
      if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false
    }} onKeyDown={(e) => {
      if (e.key !== 'Escape' || !e.currentTarget.open) return
      e.stopPropagation()
      e.currentTarget.open = false
      trigger.current?.focus()
    }}>
      <summary ref={trigger} className="btn workshop-trigger">
        <SlidersHorizontal size={16} aria-hidden="true" /> {t('Workshop')} <ChevronDown size={14} aria-hidden="true" />
      </summary>
      <div className="dropdown menu workshop-panel">
        {visibleTimer && <div role="group" aria-label={t('Whiteboard timer')}>
        <div className="workshop-panel-title">{t('Whiteboard timer')}</div>
        {(status === 'idle' || status === 'finished') && <form className="workshop-start-form" onSubmit={(e) => {
          e.preventDefault()
          if (canStart) send({ action: 'start', seconds: duration * 60 })
        }}>
          <label className="small">
            {t('Duration (minutes)')}
            <input className="input input-sm timer-duration" type="number" min={1} max={120} step={1} required
              value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary" disabled={!canStart}>
            {t('Start timer')}
          </button>
        </form>}
        <div className="workshop-timer-buttons">
          {(status === 'running' || status === 'paused') && <>
            <button className="btn" type="button" disabled={disabled} onClick={() => send({ action: running ? 'pause' : 'resume' })}>
              {running ? t('Pause timer') : t('Resume timer')}
            </button>
            <button className="btn" type="button" disabled={disabled || remaining >= 7200} onClick={() => send({ action: 'extend' })}>
              {t('Add 1 minute')}
            </button>
          </>}
          {status !== 'idle' && <button className="btn" type="button" disabled={disabled} onClick={() => send({ action: 'reset' })}>
            {t('Reset timer')}
          </button>}
        </div>
        </div>}
        {children}
      </div>
    </details>}
  </div>
}
