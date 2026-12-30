import { useCallback, useEffect, useRef, useState } from 'react'
import { ANALYSTS } from '../src/analysts.ts'
import type { Queue } from '../src/server/queue.ts'
import type { TransferView } from '../src/server/view.ts'
import type { DecisionResult } from '../src/recon/reconcile.ts'
import type { FaultType } from '../src/transfer/faults.ts'
import { ACCOUNT_NAMES, formatTime, messageName, STATE_NAMES } from '../src/format.ts'
import { STEPS, stepOf, type MessageType, type State } from '../src/transfer/stateMachine.ts'
import { api } from './api.ts'
import { Books, Entries } from './Books.tsx'
import { Breaks, type Decide } from './Breaks.tsx'
import { Customer } from './Customer.tsx'
import { DeadlineText, QueuePage } from './Queue.tsx'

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
    case 'customer_asked': return `Asked the customer what to do with ${detail}`
    case 'customer_decided': return `${actor} chose: ${detail}`
    case 'break_opened': return `Break found: ${detail}`
    case 'break_cleared': return 'Break cleared because the books changed'
    case 'break_first_approval': return `${actor} approved, and a second person is needed: ${detail}`
    case 'break_approved': return `${actor} approved the fix for: ${detail}`
    case 'break_rejected': return `${actor} rejected the fix for: ${detail}`
    case 'break_reopened': return `${actor} reopened: ${detail}`
  }
}

/** The address is '' for the queue, '#12' for a transfer and '#12/customer' for its customer's view. */
function readAddress() {
  const [id, page] = window.location.hash.slice(1).split('/')
  return { id: Number(id) || null, customer: page === 'customer' }
}

export function App() {
  const [queue, setQueue] = useState<Queue | null>(null)
  const [view, setView] = useState<TransferView | null>(null)
  const [address, setAddress] = useState(readAddress)
  const [actor, setActor] = useState(() => sessionStorage.getItem('actor') ?? ANALYSTS[0]!)
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [aiWording, setAiWording] = useState(false)
  const working = useRef(false)   // set at once, unlike state, so a double click cannot slip through
  const changes = useRef(0)       // lets a slow background refresh notice that it is out of date

  const refresh = useCallback(async () => {
    const before = changes.current
    const { id } = readAddress()
    if (id) {
      const next = await api<TransferView>(`/transfers/${id}`)
      if (changes.current === before) setView(next)
    } else {
      const next = await api<Queue>('/transfers')
      if (changes.current === before) setQueue(next)
    }
  }, [])

  // Load, then keep up with whatever other people do.
  useEffect(() => {
    let failed = false
    const load = () => refresh().then(
      () => { if (failed) { failed = false; setNotice(null) } },
      (err: Error) => { failed = true; setNotice({ text: err.message, bad: true }) })
    const onHash = () => {
      changes.current++
      setAddress(readAddress())
      setNotice(null)
      window.scrollTo(0, 0)
      void load()
    }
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

  const post = (path: string, body: object) => run(async () => setView(await api<TransferView>(path, body)))
  const newTransfer = (snag: boolean) => run(async () => {
    window.location.hash = String((await api<TransferView>('/transfers', { snag })).id)
  })
  const busyWeek = () => run(async () => {
    setQueue(await api<Queue>('/busy-week', {}))
    return 'Added 24 made-up transfers from the past nine days.'
  })
  const decide: Decide = (id, decision, reason) => run(async () =>
    outcomeMessage(await api<DecisionResult | { outcome: 'reopened' }>(`/breaks/${id}/decision`, { actor, decision, reason })))

  const current = view?.id === address.id ? view : null // not the one we just left
  return (
    <>
      <header className="top">
        <a className="name" href="#">Transfer Ledger</a>
        <label>Acting as
          <select value={actor} onChange={(e) => { setActor(e.target.value); sessionStorage.setItem('actor', e.target.value) }}>
            {ANALYSTS.map((name) => <option key={name}>{name}</option>)}
          </select>
        </label>
      </header>

      <div role="status" className={notice ? `notice${notice.bad ? ' bad' : ''}` : ''}>{notice?.text}</div>

      {address.id === null
        ? queue ? <QueuePage queue={queue} busy={busy} newTransfer={newTransfer} busyWeek={busyWeek} />
          : !notice && <p className="loading">Loading the queue</p>
        : current ? (
          <main>
            <Heading view={current} customer={address.customer} />
            {address.customer ? (
              <Customer key={current.id} name={current.customer} view={current.customerView} busy={busy}
                answer={(answer) => post(`/transfers/${current.id}/answer`, { answer })} />
            ) : (
              <>
                <Timeline view={current} />
                <Simulation view={current} busy={busy} post={post} />
                {current.impediments.length > 0 && <CannotMove view={current} />}
                <div className="columns">
                  <div>
                    <Breaks key={current.id} breaks={current.breaks} actor={actor} busy={busy} decide={decide} aiWording={aiWording} />
                    <Books rows={current.books} />
                    <Entries entries={current.entries} />
                  </div>
                  <Trail view={current} />
                </div>
              </>
            )}
          </main>
        ) : !notice && <p className="loading">Loading the transfer</p>}

      <footer>Northgate, Harbour, the customers and all amounts are made up. Times are simulated, in UTC.</footer>
    </>
  )
}

function Heading({ view, customer }: { view: TransferView; customer: boolean }) {
  return (
    <div className="lead">
      <div>
        <a className="back" href="#">All transfers</a>
        <h1>{view.customer}</h1>
        <p>{ACCOUNT_NAMES[view.accountType]}, moving from Northgate to Harbour</p>
      </div>
      <DeadlineText deadline={view.deadline} state={view.state} />
      <nav className="tabs" aria-label="Views">
        <a href={`#${view.id}`} aria-current={customer ? undefined : 'page'}>Operations</a>
        <a href={`#${view.id}/customer`} aria-current={customer ? 'page' : undefined}>What the customer sees</a>
      </nav>
    </div>
  )
}

/** What stands in the way, and what the customer said about it. Staff can read this but not choose. */
function CannotMove({ view }: { view: TransferView }) {
  const waiting = view.state === 'AWAITING_CUSTOMER'
  return (
    <section className="cannot-move" aria-labelledby="cannot-title">
      <h2 id="cannot-title">Cannot move as it is</h2>
      <ul>
        {view.impediments.map((item) => (
          <li key={item.asset}>
            <strong>{item.name}<small>{item.amount}</small></strong>
            <span>{item.reason}</span>
            <span className={item.choice ? 'chosen' : 'quiet'}>
              {item.choice ? `Customer chose: ${item.options.find((o) => o.choice === item.choice)!.label.toLowerCase()}` : 'No answer yet'}
            </span>
          </li>
        ))}
      </ul>
      {waiting && <p>Only the customer can decide. <a href={`#${view.id}/customer`}>Answer as {view.customer}</a></p>}
    </section>
  )
}

function Trail({ view }: { view: TransferView }) {
  const { links, problem, head } = view.records
  return (
    <section aria-labelledby="activity-title" className="activity">
      <h2 id="activity-title">Audit trail</h2>
      <p className={problem ? 'seal broken' : 'seal'}>
        <strong>{problem ? 'These records were changed' : `All ${links} records check out`}</strong>
        {problem ?? <span title={head ?? undefined}>No sign of a change since they were written. Seal {head?.slice(0, 8)}</span>}
      </p>
      <ol>
        {view.activity.map((line) => (
          <li key={line.id}>
            <time>{formatTime(line.at)}</time>
            <p>{describe(line)}</p>
          </li>
        ))}
      </ol>
    </section>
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
  const current = stepOf(view.state)
  const troubled = view.breaks.some((b) => b.status === 'open' || b.status === 'rejected')
  return (
    <section className="timeline" aria-label="Progress">
      <ol>
        {STEPS.map((step, i) => {
          const state = i === current ? view.state : step // the customer's decision and cancelling happen at a step
          return (
          <li key={step} aria-current={i === current ? 'step' : undefined}
            className={i < current || view.state === 'COMPLETED' ? 'done' : i === current ? (troubled ? 'trouble' : state === 'AWAITING_CUSTOMER' ? 'waiting' : 'current') : ''}>
            <strong>{STATE_NAMES[state]}</strong>
            <span>{i <= current && view.reached[state] ? formatTime(view.reached[state]) : ''}</span>
          </li>
          )
        })}
      </ol>
    </section>
  )
}

function Simulation({ view, busy, post }: {
  view: TransferView; busy: boolean; post: (path: string, body: object) => void
}) {
  const { next, faults, deliveriesSent } = view.simulation
  const clock = (to: string) => post(`/transfers/${view.id}/clock`, { to })
  const cancelled = view.state === 'CANCELLED'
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
        <p>{cancelled ? 'This move was cancelled, so nothing more will be sent' : waiting.length > 0
          ? `Will happen: ${waiting.map(([, name]) => name.toLowerCase()).join(', ')}`
          : deliveriesSent ? 'Everything has been sent, so only two of these can still happen' : 'Choose any, then run'}</p>
        <div className="buttons">
          {FAULTS.map(([type, name]) => (
            <button key={type}
              disabled={busy || cancelled || waiting.some(([t]) => t === type) || (deliveriesSent && BEFORE_DELIVERY.includes(type))}
              onClick={() => post(`/transfers/${view.id}/faults`, { type })}>{name}</button>
          ))}
        </div>
      </div>
    </section>
  )
}
