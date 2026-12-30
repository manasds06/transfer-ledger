import type { Deadline } from '../transfer/deadlines.ts'
import { STATES, type State } from '../transfer/stateMachine.ts'
import type { BookRow } from './view.ts'

/** The same transfer as its owner would see it: plain words, and never a number that is in doubt. */
export type CustomerView = {
  headline: string
  message: string
  expectedBy: string | null // null until the date is known, and once it no longer helps
  steps: { name: string; at: string | null }[]
  holdings: { name: string; amount: string; status: 'at_northgate' | 'on_the_way' | 'arrived' | 'checking' }[]
}

const STEPS: [State, string][] = [
  ['REQUESTED', 'You asked us to move your account'],
  ['LIST_CONFIRMED', 'Northgate confirmed what you own'],
  ['DELIVERING', 'Your cash and shares were sent'],
  ['COMPLETED', 'Final check of everything that arrived'],
]

export function customerView(
  state: State, breakTypes: string[], books: BookRow[],
  reached: Partial<Record<State, string>>, deadline: Deadline,
): CustomerView {
  const now = STATES.indexOf(state)
  return {
    headline: headline(state, breakTypes.length > 0),
    message: customerMessage(state, breakTypes),
    expectedBy: deadline.step === 'Settlement' && (deadline.status === 'on_track' || deadline.status === 'due_soon')
      ? deadline.due.toISOString() : null,
    steps: STEPS.map(([step, name]) =>
      ({ name, at: STATES.indexOf(step) <= now ? reached[step] ?? null : null })),
    holdings: books.map(holding),
  }
}

/** While the books disagree, the amount shown is what Northgate sent, marked as being checked. */
function holding(row: BookRow): CustomerView['holdings'][number] {
  const { asset, name } = row
  const show = (amount: string) => (asset === 'CAD' ? `$${amount}` : `${amount} shares`)
  switch (row.status) {
    case 'not_sent': return { name, amount: show(row.northgateHolds), status: 'at_northgate' }
    case 'in_transit': return { name, amount: show(row.northgateSent), status: 'on_the_way' }
    case 'off': return { name, amount: show(row.northgateSent), status: 'checking' }
    case 'match': return { name, amount: show(row.harbourHolds), status: 'arrived' }
  }
}

function headline(state: State, hasBreaks: boolean): string {
  if (state === 'COMPLETED') return 'Your account has moved'
  if (hasBreaks) return 'We are sorting something out'
  return state === 'DELIVERING' || state === 'RECONCILING' ? 'Your account is on its way' : 'Your move has started'
}

/** What the customer would be told: plain, true, and with no internal terms. */
export function customerMessage(state: State, breakTypes: string[]): string {
  const hasBreaks = breakTypes.length > 0
  if (hasBreaks && breakTypes.every((type) => type === 'LATE_DIVIDEND')) {
    return 'A dividend was paid to your old account at Northgate. We are moving it to Harbour, and you do not need to do anything.'
  }
  switch (state) {
    case 'REQUESTED':
    case 'ACCEPTED':
    case 'LIST_CONFIRMED':
      return hasBreaks
        ? 'Your move is taking longer than usual. We are following it up with Northgate. Your account is still there, unchanged.'
        : 'We have asked Northgate for your account. Nothing has moved yet.'
    case 'DELIVERING':
      return hasBreaks
        ? 'Your move is taking longer than usual. We are following it up with Northgate.'
        : 'Your cash and shares are on their way from Northgate.'
    case 'RECONCILING':
      return hasBreaks
        ? 'Something in your account does not match what Northgate sent. We are correcting it, and you do not need to do anything.'
        : 'We are checking that everything has arrived.'
    case 'COMPLETED':
      return 'Your move is finished. Everything is now at Harbour.'
  }
}
