import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Timer } from 'lucide-react'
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

export default function WhiteboardTimer({ pageId, editing }: { pageId: string; editing: boolean }) {
  const qc = useQueryClient()
  const toast = useToast()
  const path = `/pages/${pageId}/timer`
  const queryKey = ['whiteboard-timer', pageId]
  const [minutes, setMinutes] = useState('5')
  const [tick, setTick] = useState(() => performance.now())
  const { data: timer, error } = useQuery({
    queryKey,
    queryFn: () => sampleTimer(api.get<TimerSnapshot>(path)),
    refetchInterval: 2500,
    retry: false,
  })
  const command = useMutation({
    mutationFn: (input: TimerCommand & { revision: number }) => sampleTimer(api.post<TimerSnapshot>(path, input)),
    onSuccess: async (snapshot) => {
      await qc.cancelQueries({ queryKey })
      qc.setQueryData(queryKey, snapshot)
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

  if (!timer || (error instanceof ApiError && [401, 403, 404].includes(error.status))) return null
  const remaining = Math.max(0, Math.ceil((timer.remainingMs - (running ? Math.max(0, tick - timer.sampledAt) : 0)) / 1000))
  const status = running && remaining === 0 ? 'finished' : timer.status
  const time = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
  const duration = Number(minutes)
  const disabled = command.isPending || !!error
  const send = (input: TimerCommand) => command.mutate({ ...input, revision: timer.revision })

  return <div className="whiteboard-timer" role="group" aria-label={t('Whiteboard timer')}>
    {status !== 'idle' && <>
      <Timer size={16} aria-hidden="true" />
      <span className="timer-remaining" role="timer" aria-label={t('Time remaining')}>{time}</span>
      <span role="status">
        {error ? t('Reconnecting…') : status === 'paused' ? t('Timer paused') : status === 'finished' ? t('Time is up!') : null}
      </span>
    </>}
    {editing && <>
      {(status === 'idle' || status === 'finished') && <form className="whiteboard-timer" onSubmit={(e) => {
        e.preventDefault()
        send({ action: 'start', seconds: duration * 60 })
      }}>
        <label className="row small">
          {t('Duration (minutes)')}
          <input className="input input-sm timer-duration" type="number" min={1} max={120} step={1} required
            value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </label>
        <button type="submit" className="btn" disabled={disabled || !Number.isInteger(duration) || duration < 1 || duration > 120}>
          {t('Start timer')}
        </button>
      </form>}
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
    </>}
  </div>
}
