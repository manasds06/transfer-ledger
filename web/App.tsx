import { useCallback, useEffect, useRef, useState } from 'react'
import { ANALYSTS } from '../src/analysts.ts'
import type { TransferSummary, TransferView } from '../src/server/view.ts'
import type { DecisionResult } from '../src/recon/reconcile.ts'
import type { FaultType } from '../src/transfer/faults.ts'
import { formatTime, messageName, STATE_NAMES } from '../src/format.ts'
import { STATES, type MessageType, type State } from '../src/transfer/stateMachine.ts'
import { api } from './api.ts'
import { Books, Entries } from './Books.tsx'
import { Breaks, type Decide } from './Breaks.tsx'

const FAULTS: [FaultType, string][] = [
  ['MISSING_POSITION', 'Lose a delivery'],
  ['DUPLICATE_MESSAGE', 'Repeat a delivery'],
  ['WRONG_QUANTITY', 'Garble a quantity'],
  ['LATE_DIVIDEND', 'Pay a late dividend'],
  ['STUCK_TRANSFER', 'Lose the next instruction'],
]
const BEFORE_DELIVERY: FaultType[] = ['MISSING_POSITION', 'WRONG_QUANTITY', 'STUCK_TRANSFER']

function describe(line: TransferView['activity'][number]): string {
  const { actor, detail } = line
  const message = () => messageName(detail as MessageType)
  switch (line.action) {
    case 'transfer_created': return `Transfer requested for ${detail}`
    case 'state_changed': return `Moved to ${STATE_NAMES[detail as State]}`
    case 'message_ignored': return `Ignored a repeated ${message()}`
    case 'message_postponed': return `Postponed a ${message()} that came too early`
    case 'break_opened': return `Break found: ${detail}`
    case 'break_cleared': return 'Break cleared because the books changed'
    case 'break_first_approval': return `${actor} approved, and a second person is needed: ${detail}`
    case 'break_approved': return `${actor} approved the fix for: ${detail}`
    case 'break_rejected': return `${actor} rejected the fix for: ${detail}`
    case 'break_reopened': return `${actor} reopened: ${detail}`
  }
}

const idInUrl = () => Number(window.location.hash.slice(1)) || null

export function App() {
  const [transfers, setTransfers] = useState<TransferSummary[]>([])
  const [view, setView] = useState<TransferView | null>(null)
  const [actor, setActor] = useState(() => sessionStorage.getItem('actor') ?? ANALYSTS[0]!)
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [aiWording, setAiWording] = useState(false)
  const working = useRef(false)   // set at once, unlike state, so a double click cannot slip through
  const changes = useRef(0)       // lets a slow background refresh notice that it is out of date

  const show = useCallback((next: TransferView) => {
    if (idInUrl() !== next.id) window.history.replaceState(null, '', `#${next.id}`)
    setView(next)
  }, [])

  const refresh = useCallback(async () => {
    const before = changes.current
    const list = await api<TransferSummary[]>('/transfers')
    const id = idInUrl() ?? list[0]?.id
    const next = id ? await api<TransferView>(`/transfers/${id}`) : null
    if (changes.current !== before) return
    setTransfers(list)
    if (next) show(next)
  }, [show])

  // Load, then keep up with whatever other people do.
  useEffect(() => {
    let failed = false
    const load = () => refresh().then(
      () => { if (failed) { failed = false; setNotice(null) } },
      (err: Error) => { failed = true; setNotice({ text: err.message, bad: true }) })
    const onHash = () => { changes.current++; void load() }
    void load()
    const timer = setInterval(() => { if (!document.hidden && !working.current) void load() }, 4000)
    window.addEventListener('hashchange', onHash)
    return () => { clearInterval(timer); window.removeEventListener('hashchange', onHash) }
  }, [refresh])

  useEffect(() => {
    api<{ aiWording: boolean }>('/settings').then((s) => setAiWording(s.aiWording), () => {}) // optional, so stay quiet
  }, [])

  async function run(action: () => Promise<string | void>) {
    if (working.current) return
    working.current = true
    changes.current++
    setBusy(true)
    setNotice(null)
    try {
      const message = await action()
      changes.current++
      await refresh()
      if (message) setNotice({ text: message, bad: false })
    } catch (err) {
      setNotice({ text: (err as Error).message, bad: true })
      await refresh().catch(() => {}) // part of the work may have been done
    } finally {
      working.current = false
      setBusy(false)
    }
  }

  const post = (path: string, body: object) => run(async () => show(await api<TransferView>(path, body)))
  const decide: Decide = (id, decision, reason) => run(async () =>
    outcomeMessage(await api<DecisionResult | { outcome: 'reopened' }>(`/breaks/${id}/decision`, { actor, decision, reason })))

  return (
    <>
      <header className="top">
        <h1>Transfer Ledger</h1>
        <label>Transfer
          <select value={view?.id ?? ''} onChange={(e) => { window.location.hash = e.target.value }}>
            {transfers.map((t) => (
              <option key={t.id} value={t.id}>{t.id}: {t.customer}{t.unsolved > 0 ? ` (${t.unsolved} to resolve)` : ''}</option>
            ))}
          </select>
        </label>
        <button disabled={busy} onClick={() => post('/transfers', {})}>New transfer</button>
        <label>Acting as
          <select value={actor} onChange={(e) => { setActor(e.target.value); sessionStorage.setItem('actor', e.target.value) }}>
            {ANALYSTS.map((name) => <option key={name}>{name}</option>)}
          </select>
        </label>
      </header>

      <div role="status" className={notice ? `notice${notice.bad ? ' bad' : ''}` : ''}>{notice?.text}</div>

      {view ? (
        <main>
          <Timeline view={view} />
          <Simulation view={view} busy={busy} post={post} />
          <div className="columns">
            <div>
              <Breaks key={view.id} breaks={view.breaks} actor={actor} busy={busy} decide={decide} aiWording={aiWording} />
              <Books rows={view.books} />
              <Entries entries={view.entries} />
            </div>
            <section aria-labelledby="activity-title" className="activity">
              <h2 id="activity-title">Audit trail</h2>
              <ol>
                {view.activity.map((line) => (
                  <li key={line.id}>
                    <time>{formatTime(line.at)}</time>
                    <p>{describe(line)}</p>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </main>
      ) : !notice && <p className="loading">Loading the transfer</p>}

      <footer>Northgate, Harbour, the customers and all amounts are made up. Times are simulated, in UTC.</footer>
    </>
  )
}

function outcomeMessage(result: DecisionResult | { outcome: 'reopened' }): string {
  switch (result.outcome) {
    case 'approved': return 'Approved. The fix has been applied.'
    case 'first_approval': return 'Your approval is recorded. Nothing is posted until a second person approves.'
    case 'needs_someone_else': return 'You have already approved this. It needs a different person.'
    case 'rejected': return 'Rejected. Nothing was posted, and the transfer stays open.'
    case 'reopened': return 'Reopened.'
    case 'already_decided':
      return `${result.by} already ${result.status === 'fixed' ? 'approved' : 'rejected'} this. Nothing more was posted.`
    case 'out_of_date': return 'The books changed before you decided, so nothing was posted. The list is now up to date.'
    case 'no_fix': return 'There is no automatic fix to approve.'
  }
}

function Timeline({ view }: { view: TransferView }) {
  const current = STATES.indexOf(view.state)
  const troubled = view.breaks.some((b) => b.status === 'open' || b.status === 'rejected')
  return (
    <section className="timeline" aria-label="Progress">
      <h2>{view.customer}’s account, Northgate to Harbour</h2>
      <ol>
        {STATES.map((state, i) => (
          <li key={state} aria-current={i === current ? 'step' : undefined}
            className={i < current || view.state === 'COMPLETED' ? 'done' : i === current ? (troubled ? 'trouble' : 'current') : ''}>
            <strong>{STATE_NAMES[state]}</strong>
            <span>{i <= current && view.reached[state] ? formatTime(view.reached[state]) : ''}</span>
          </li>
        ))}
      </ol>
      <p><strong>What the customer sees:</strong> {view.customerMessage}</p>
    </section>
  )
}

function Simulation({ view, busy, post }: {
  view: TransferView; busy: boolean; post: (path: string, body: object) => void
}) {
  const { next, faults, deliveriesSent } = view.simulation
  const clock = (to: string) => post(`/transfers/${view.id}/clock`, { to })
  const waiting = FAULTS.filter(([type]) => faults.some((f) => f.type === type && f.status === 'waiting'))
  return (
    <section className="simulation" aria-labelledby="sim-title">
      <div>
        <h2 id="sim-title">Simulation: {formatTime(view.now)}</h2>
        <p>{next ? `Next message: ${messageName(next.type)}, ${formatTime(next.at)}` : 'No messages on the way'}</p>
        <div className="buttons">
          <button className="primary" disabled={busy} onClick={() => clock('attention')}>Run until something happens</button>
          <button disabled={busy} onClick={() => clock('next_message')}>{next ? 'Next message' : 'Next day'}</button>
          {next && <button disabled={busy} onClick={() => clock('next_day')}>Skip a day</button>}
        </div>
      </div>
      <div>
        <h3>Make something go wrong</h3>
        <p>{waiting.length > 0
          ? `Will happen: ${waiting.map(([, name]) => name.toLowerCase()).join(', ')}`
          : deliveriesSent ? 'Everything has been sent, so only two of these can still happen' : 'Choose any, then run'}</p>
        <div className="buttons">
          {FAULTS.map(([type, name]) => (
            <button key={type}
              disabled={busy || waiting.some(([t]) => t === type) || (deliveriesSent && BEFORE_DELIVERY.includes(type))}
              onClick={() => post(`/transfers/${view.id}/faults`, { type })}>{name}</button>
          ))}
        </div>
      </div>
    </section>
  )
}
