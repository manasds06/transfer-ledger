import { useState } from 'react'
import { formatDay, STATE_NAMES } from '../src/format.ts'
import type { Need, Queue, QueueRow } from '../src/server/queue.ts'
import { STEPS, stepOf, type State } from '../src/transfer/stateMachine.ts'

const NEED: Record<Need, string> = {
  approval: 'Review the fix',
  second_approval: 'Second approval',
  investigation: 'Investigate',
}

const DONE: State[] = ['COMPLETED', 'CANCELLED']

const FILTERS = {
  waiting: { name: 'Needs a person', has: (row: QueueRow) => row.need !== null },
  moving: { name: 'Moving', has: (row: QueueRow) => row.need === null && !DONE.includes(row.state) && row.state !== 'AWAITING_CUSTOMER' },
  customer: { name: 'With the customer', has: (row: QueueRow) => row.need === null && row.state === 'AWAITING_CUSTOMER' },
  finished: { name: 'Finished', has: (row: QueueRow) => row.need === null && DONE.includes(row.state) },
  all: { name: 'All', has: () => true },
}
type Filter = keyof typeof FILTERS

type Props = { queue: Queue; busy: boolean; newTransfer: (snag: boolean) => void; busyWeek: () => void }

/** Every transfer, with the ones that need a person first. */
export function QueuePage({ queue, busy, newTransfer, busyWeek }: Props) {
  const [filter, setFilter] = useState<Filter>('waiting')
  const { waiting, value, late } = queue.totals
  const rows = queue.rows.filter(FILTERS[filter].has)
  return (
    <main>
      <div className="lead">
        <div>
          <h1>{waiting === 0 ? 'Nothing needs you' : `${waiting} ${waiting === 1 ? 'transfer needs' : 'transfers need'} a person`}</h1>
          <p>
            {waiting === 0 ? 'Every set of books agrees, or is still on its way.' : value !== '$0.00' && `${value} is out of place. `}
            {late > 0 && `${late} ${late === 1 ? 'transfer is' : 'transfers are'} past the deadline.`}
          </p>
        </div>
        <div className="buttons">
          <button disabled={busy} onClick={busyWeek}>Add a busy week</button>
          <button disabled={busy} onClick={() => newTransfer(true)}>New transfer with a snag</button>
          <button className="primary" disabled={busy} onClick={() => newTransfer(false)}>New transfer</button>
        </div>
      </div>

      <div className="filters" role="group" aria-label="Show">
        {(Object.keys(FILTERS) as Filter[]).map((key) => (
          <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {FILTERS[key].name} <span>{queue.rows.filter(FILTERS[key].has).length}</span>
          </button>
        ))}
      </div>

      {rows.length === 0 ? <p className="empty">No transfers here. Add a busy week to get some.</p> : (
        <table className="queue">
          <thead>
            <tr><th>Customer</th><th>What is wrong</th><th className="num">Out of place</th><th>Stage</th><th>Deadline</th><th>Next step</th></tr>
          </thead>
          <tbody>{rows.map((row) => <Row key={row.id} row={row} />)}</tbody>
        </table>
      )}
    </main>
  )
}

function Row({ row }: { row: QueueRow }) {
  const [first, ...others] = row.breaks
  const signer = row.breaks.flatMap((b) => b.signedBy)[0]
  return (
    <tr>
      <th scope="row"><a href={`#${row.id}`}>{row.customer}</a><small>Transfer {row.id}</small></th>
      <td className="wrong">
        {first?.title ?? <span className="quiet">{row.state === 'AWAITING_CUSTOMER' ? 'Something cannot move' : 'Nothing'}</span>}
        {others.length > 0 && <small>and {others.length} more</small>}
      </td>
      <td className="num money">{row.value}</td>
      <td><Track state={row.state} troubled={row.need !== null} /><small>{STATE_NAMES[row.state]}</small></td>
      <td><DeadlineText deadline={row.deadline} state={row.state} /></td>
      <td>{row.need ? <span className="next">{NEED[row.need]}</span> : <span className="quiet">{row.state === 'AWAITING_CUSTOMER' ? 'Customer to choose' : 'None'}</span>}
        {row.need === 'second_approval' && signer && <small>{signer} approved</small>}</td>
    </tr>
  )
}

/** Six marks from Northgate's blue to Harbour's green, filled as far as the transfer has got. */
function Track({ state, troubled }: { state: QueueRow['state']; troubled: boolean }) {
  const current = stepOf(state)
  return (
    <span className={`track${troubled ? ' troubled' : ''}`} aria-hidden="true">
      {STEPS.map((s, i) => <i key={s} className={i < current || state === 'COMPLETED' ? 'done' : i === current ? 'here' : ''} />)}
    </span>
  )
}

export function DeadlineText({ deadline, state }: { deadline: QueueRow['deadline']; state: State }) {
  if (!deadline) {
    return state === 'CANCELLED' ? <span className="deadline">Cancelled<small>No deadline</small></span>
      : <span className="deadline">Clock not running<small>Starts when the customer has chosen</small></span>
  }
  const { step, due, status } = deadline
  const text = {
    on_track: `Due ${formatDay(due)}`, due_soon: `Due ${formatDay(due)}`, late: `Late, was due ${formatDay(due)}`,
    met: 'Settled on time', missed: 'Settled late',
  }[status]
  return <span className={`deadline ${status}`}>{text}<small>{status === 'met' || status === 'missed' ? `Was due ${formatDay(due)}` : step}</small></span>
}
