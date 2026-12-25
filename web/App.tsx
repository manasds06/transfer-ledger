import { useCallback, useEffect, useRef, useState } from 'react'
import { ANALYSTS } from '../src/analysts.ts'
import type { TransferSummary, TransferView } from '../src/server/view.ts'
import type { DecisionResult } from '../src/recon/reconcile.ts'
import type { FaultType } from '../src/transfer/faults.ts'
import type { State } from '../src/transfer/stateMachine.ts'
import { api, showTime } from './api.ts'
import { Books, Entries } from './Books.tsx'
import { Breaks, type Decide } from './Breaks.tsx'

const STEPS: [State, string][] = [
  ['REQUESTED', 'Requested'], ['ACCEPTED', 'Accepted'], ['LIST_CONFIRMED', 'List confirmed'],
  ['DELIVERING', 'Delivering'], ['RECONCILING', 'Checking books'], ['COMPLETED', 'Completed'],
]

const FAULTS: [FaultType, string][] = [
  ['MISSING_POSITION', 'Lose a delivery'],
  ['DUPLICATE_MESSAGE', 'Repeat a delivery'],
  ['WRONG_QUANTITY', 'Garble a quantity'],
  ['LATE_DIVIDEND', 'Pay a late dividend'],
  ['STUCK_TRANSFER', 'Lose the next instruction'],
]
const BEFORE_DELIVERY: FaultType[] = ['MISSING_POSITION', 'WRONG_QUANTITY', 'STUCK_TRANSFER']

const ACTION: Record<string, string> = {
  transfer_created: 'Transfer created for', state_changed: 'State changed to',
  message_ignored: 'Ignored a repeat of', message_postponed: 'Too early, put back in the queue:',
  break_opened: 'Break found:', break_cleared: 'Break cleared.', break_approved: 'Fix approved:',
  break_rejected: 'Fix rejected:', break_reopened: 'Break reopened:',
}

const idInUrl = () => Number(window.location.hash.slice(1)) || null

export function App() {
  const [transfers, setTransfers] = useState<TransferSummary[]>([])
  const [view, setView] = useState<TransferView | null>(null)
  const [actor, setActor] = useState(() => localStorage.getItem('actor') ?? ANALYSTS[0]!)
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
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
              <option key={t.id} value={t.id}>{t.id}: {t.customer}{t.openBreaks > 0 ? ` (${t.openBreaks} to resolve)` : ''}</option>
            ))}
          </select>
        </label>
        <button disabled={busy} onClick={() => post('/transfers', {})}>New transfer</button>
        <label>Acting as
          <select value={actor} onChange={(e) => { setActor(e.target.value); localStorage.setItem('actor', e.target.value) }}>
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
              <Breaks key={view.id} breaks={view.breaks} actor={actor} busy={busy} decide={decide} />
              <Books rows={view.books} />
              <Entries entries={view.entries} />
            </div>
            <section aria-labelledby="activity-title" className="activity">
              <h2 id="activity-title">Audit trail</h2>
              <ol>
                {view.activity.map((line) => (
                  <li key={line.id}>
                    <time>{showTime(line.at)}</time>
                    <p>{ACTION[line.action]} {line.action === 'break_cleared' ? line.detail : stepName(line.detail)}
                      {line.actor !== 'system' && <strong> {line.actor}</strong>}</p>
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

const stepName = (detail: string) => STEPS.find(([state]) => state === detail)?.[1] ?? detail

function outcomeMessage(result: DecisionResult | { outcome: 'reopened' }): string {
  switch (result.outcome) {
    case 'approved': return 'Approved. The fix has been applied.'
    case 'rejected': return 'Rejected. Nothing was posted, and the transfer stays open.'
    case 'reopened': return 'Reopened.'
    case 'already_decided':
      return `${result.by} already ${result.status === 'fixed' ? 'approved' : 'rejected'} this. Nothing more was posted.`
    case 'out_of_date': return 'The books changed before you decided, so nothing was posted. The list is now up to date.'
    case 'no_fix': return 'There is no automatic fix to approve.'
  }
}

function Timeline({ view }: { view: TransferView }) {
  const current = STEPS.findIndex(([state]) => state === view.state)
  const troubled = view.breaks.some((b) => b.status === 'open' || b.status === 'rejected')
  return (
    <section className="timeline" aria-label="Progress">
      <h2>{view.customer}’s account, Northgate to Harbour</h2>
      <ol>
        {STEPS.map(([state, name], i) => (
          <li key={state} aria-current={i === current ? 'step' : undefined}
            className={i < current || view.state === 'COMPLETED' ? 'done' : i === current ? (troubled ? 'trouble' : 'current') : ''}>
            <strong>{name}</strong>
            <span>{i <= current && view.reached[state] ? showTime(view.reached[state]) : ''}</span>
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
        <h2 id="sim-title">Simulation: {showTime(view.now)}</h2>
        <p>{next ? `Next message: ${next.type}, ${showTime(next.at)}` : 'No messages on the way'}</p>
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
