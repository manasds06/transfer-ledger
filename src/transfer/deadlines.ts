import type { State } from './stateMachine.ts'

/**
 * Deadlines from CIRO's proposed account transfer rules (republished for comment in July 2026):
 * tell the other firm within 1 clearing day, return the asset list within 2, and settle within 5
 * once nothing stands in the way. They were proposals when this was written. See docs/design.md.
 */
const NOTICE_DAYS = 1
const ASSET_LIST_DAYS = 2
const SETTLE_DAYS = 5

const DAY = 86_400_000

/** Weekdays on which Canadian markets are closed. Needs a new line each year. */
const HOLIDAYS = new Set([
  '2026-01-01', '2026-02-16', '2026-04-03', '2026-05-18', '2026-07-01', '2026-08-03', '2026-09-07', '2026-10-12', '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-02-15', '2027-03-26', '2027-05-24', '2027-07-01', '2027-08-02', '2027-09-06', '2027-10-11', '2027-12-27', '2027-12-28',
])

function isClearingDay(day: Date): boolean {
  const weekday = day.getUTCDay()
  return weekday !== 0 && weekday !== 6 && !HOLIDAYS.has(day.toISOString().slice(0, 10))
}

/** The end of the nth clearing day after `from`, in UTC. */
export function clearingDaysAfter(from: Date, days: number): Date {
  let day = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate())
  for (let left = days; left > 0;) {
    day += DAY
    if (isClearingDay(new Date(day))) left--
  }
  return new Date(day + DAY - 1000)
}

export type Deadline = {
  step: 'Request' | 'Asset list' | 'Settlement'
  due: Date
  status: 'on_track' | 'due_soon' | 'late' | 'met' | 'missed'
}

/** When a transfer entered each state, taking the first or the last time as `deadlineFor` needs it. */
export type Reached = Partial<Record<State, Date>>

/**
 * Collects those times from the audit trail's state changes, oldest first. A transfer returns to
 * LIST_CONFIRMED once the customer has decided, and the settlement clock starts then.
 */
export function whenReached(changes: { state: State; at: Date }[]): Reached {
  const reached: Reached = {}
  for (const { state, at } of changes) if (state === 'LIST_CONFIRMED' || !reached[state]) reached[state] = at
  return reached
}

/** The deadline a transfer is working towards, or null if neither firm is the one to act. */
export function deadlineFor(state: State, reached: Reached, now: Date): Deadline | null {
  if (state === 'AWAITING_CUSTOMER' || state === 'CANCELLED') return null
  const { step, from, days } =
    reached.LIST_CONFIRMED ? { step: 'Settlement' as const, from: reached.LIST_CONFIRMED, days: SETTLE_DAYS }
    : reached.ACCEPTED ? { step: 'Asset list' as const, from: reached.ACCEPTED, days: ASSET_LIST_DAYS }
    : { step: 'Request' as const, from: reached.REQUESTED ?? now, days: NOTICE_DAYS }
  const due = clearingDaysAfter(from, days)
  // A dividend that turns up later does not undo a settlement that was on time.
  if (reached.COMPLETED) return { step, due, status: reached.COMPLETED <= due ? 'met' : 'missed' }
  const left = due.getTime() - now.getTime()
  return { step, due, status: left < 0 ? 'late' : left < DAY ? 'due_soon' : 'on_track' }
}
