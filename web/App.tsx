import { useEffect, useRef, useState } from 'react'
import type { Session } from '../src/server/app.ts'
import type { Queue, Show } from '../src/server/queue.ts'
import type { TransferView } from '../src/server/view.ts'
import type { DecisionResult } from '../src/recon/reconcile.ts'
import type { FaultType } from '../src/transfer/faults.ts'
import { ACCOUNT_NAMES, formatTime, messageName, STATE_NAMES } from '../src/format.ts'
import { STEPS, stepOf, type MessageType, type State } from '../src/transfer/stateMachine.ts'
import { api, SignedOut } from './api.ts'
import { Books, Entries } from './Books.tsx'
import { Breaks, type Decide } from './Breaks.tsx'
import { Customer } from './Customer.tsx'
import { CustomerPage } from './CustomerPage.tsx'
import { DeadlineText, QueuePage } from './Queue.tsx'
import { SignIn, type SignInAs } from './SignIn.tsx'
import { usePolling } from './usePolling.ts'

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

/** Does one thing at a time and shows how it went. */
export type Run = (action: () => Promise<string | void>) => Promise<void>

/** Who is signed in decides what there is to see. The server decides again for every request. */
export function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const working = useRef(false) // set at once, unlike state, so a double click cannot slip through

  const onError = (err: Error | null) => {
    if (err instanceof SignedOut) setSession((s) => s && { ...s, person: null })
    setNotice(err && { text: err.message, bad: true })
  }
  const run: Run = async (action) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setNotice(null)
    try {
      const message = await action()
      if (message) setNotice({ text: message, bad: false })
    } catch (err) {
      onError(err as Error)
    } finally {
      working.current = false
      setBusy(false)
    }
  }

  useEffect(() => { api<Session>('/session').then(setSession, onError) }, [])

  const signIn: SignInAs = (as, transfer) => void run(async () => {
    const { person } = await api<Pick<Session, 'person'>>('/session', { as, transfer })
    // A customer has one page. Staff go back to the transfer they came from.
    if (person?.role === 'customer' || person === null) window.scrollTo(0, 0)
    setSession((s) => s && { ...s, person })
  })

  const person = session?.person ?? null
  return (
    <>
      <header className="top">
        <a className="name" href="#"><Logo />Transfer Ledger</a>
        {person && (
          <div className="who">
            <span>{person.name}<small>{person.role === 'analyst' ? 'Harbour staff' : 'Customer'}</small></span>
            <button disabled={busy} onClick={() => signIn(null)}>Switch person</button>
          </div>
        )}
      </header>

      <div role="status" className={notice ? `notice${notice.bad ? ' bad' : ''}` : ''}>{notice?.text}</div>

      {!session ? !notice && <p className="loading">Loading</p>
        : !person ? <SignIn busy={busy} demo={session.demo} signIn={signIn} />
        : person.role === 'customer' ? <CustomerPage key={person.transferId} run={run} busy={busy} onError={onError} />
        : <Staff name={person.name} aiWording={session.aiWording} busy={busy} run={run} onError={onError} signIn={signIn} />}

      <footer>Northgate, Harbour, the customers and all amounts are made up. Times are simulated, in UTC.</footer>
    </>
  )
}

/** Two ledgers side by side, with one line highlighted across both. */
const Logo = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M0 1h7v14H0zM9 1h7v14H9z" />
    <path fill="var(--marker)" d="M2 6h3v4H2zM11 6h3v4h-3z" />
  </svg>
)

type StaffProps = {
  name: string; aiWording: boolean; busy: boolean; run: Run; onError: (err: Error | null) => void; signIn: SignInAs
}

function Staff(props: StaffProps) {
  const [address, setAddress] = useState(readAddress)
  useEffect(() => {
    const onHash = () => {
      setAddress(readAddress())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  return address.id === null ? <AllTransfers {...props} /> : <OneTransfer {...props} id={address.id} customer={address.customer} />
}

function AllTransfers({ busy, run, onError }: StaffProps) {
  const [show, setShow] = useState<Show>('waiting')
  const [page, setPage] = useState(1)
  const [find, setFind] = useState('')
  const path = `/transfers?${new URLSearchParams({ show, page: String(page), find })}`
  const [latest, setQueue] = usePolling<Queue>(path, busy, onError)
  const last = useRef<Queue | null>(null) // stays on screen while the next page loads
  if (latest) last.current = latest
  const queue = last.current
  if (!queue) return <p className="loading">Loading the queue</p>
  return (
    <QueuePage queue={queue} busy={busy} show={show} find={find}
      setShow={(to) => { setShow(to); setPage(1) }}
      setFind={(to) => { setFind(to); setPage(1); if (to && !find) setShow('all') }}
      setPage={setPage}
      newTransfer={(snag) => run(async () => {
        window.location.hash = String((await api<TransferView>('/transfers', { snag })).id)
      })}
      busyWeek={() => run(async () => {
        const { added } = await api<{ added: number }>('/busy-week', {})
        setQueue(await api<Queue>(path))
        return `Added ${added} made-up transfers from the past nine days.`
      })} />
  )
}

function OneTransfer({ id, customer, name, aiWording, busy, run, onError, signIn }: StaffProps & { id: number; customer: boolean }) {
  const [view, setView] = usePolling<TransferView>(`/transfers/${id}`, busy, onError)
  if (!view) return <p className="loading">Loading the transfer</p>
  const reload = async () => setView(await api<TransferView>(`/transfers/${id}`))
  // If something fails, part of the work may have been done, so look again either way.
  const change = (work: () => Promise<string | void>) => run(async () => {
    try {
      return await work()
    } finally {
      await reload().catch(() => {})
    }
  })
  const post = (path: string, body: object) => change(async () => { await api(path, body) })
  const decide: Decide = (breakId, decision, reason) => change(async () =>
    outcomeMessage(await api<DecisionResult | { outcome: 'reopened' }>(`/breaks/${breakId}/decision`, { decision, reason })))
  return (
    <main>
      <Heading view={view} customer={customer} />
      {customer ? <Customer name={view.customer} view={view.customerView} busy={busy} signIn={() => signIn('customer', id)} /> : (
        <>
          <Timeline view={view} />
          <Simulation view={view} busy={busy} post={post} />
          {view.impediments.length > 0 && <CannotMove view={view} busy={busy} signIn={() => signIn('customer', id)} />}
          <div className="columns">
            <div>
              <Breaks key={view.id} breaks={view.breaks} actor={name} busy={busy} decide={decide} aiWording={aiWording} />
              <Books rows={view.books} />
              <Entries entries={view.entries} />
            </div>
            <Trail view={view} />
          </div>
        </>
      )}
    </main>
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
function CannotMove({ view, busy, signIn }: { view: TransferView; busy: boolean; signIn: () => void }) {
  const waiting = view.state === 'AWAITING_CUSTOMER'
  return (
    <section className="cannot-move" aria-labelledby="cannot-title">
      <h2 id="cannot-title">Cannot move as it is</h2>
      <ul>
        {view.impediments.map((item) => (
          <li key={item.asset}>
            <strong>{item.name}<small>{item.amount}</small></strong>
            <span>{item.reason}</span>
            <span className={item.choice ? 'chosen' : ''}>
              {item.choice ? `Customer’s choice: ${item.options.find((o) => o.choice === item.choice)!.label}` : <mark>No answer yet</mark>}
            </span>
          </li>
        ))}
      </ul>
      {waiting && <p>Only the customer can decide. <button disabled={busy} onClick={signIn}>Sign in as {view.customer}</button></p>}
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
            className={i < current || view.state === 'COMPLETED' ? 'done' : undefined}>
            <strong>{i === current && (troubled || state === 'AWAITING_CUSTOMER') ? <mark>{STATE_NAMES[state]}</mark> : STATE_NAMES[state]}</strong>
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
