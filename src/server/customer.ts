import { ASSETS } from '../assets.ts'
import type { Deadline } from '../transfer/deadlines.ts'
import { stepOf, type State } from '../transfer/stateMachine.ts'
import type { BookRow, ImpedimentView } from './view.ts'

/** The same transfer as its owner would see it: plain words, and never a number that is in doubt. */
export type CustomerView = {
  headline: string
  message: string
  expectedBy: string | null // null until the date is known, and once it no longer helps
  question: ImpedimentView[] | null // set while the customer has to choose
  steps: { name: string; at: string | null }[]
  holdings: { name: string; amount: string; status: 'at_northgate' | 'on_the_way' | 'arrived' | 'checking' | 'stays' | 'sold' }[]
}

type Facts = {
  state: State
  breakTypes: string[]
  books: BookRow[]
  reached: Partial<Record<State, string>>
  deadline: Deadline | null
  impediments: ImpedimentView[]
  decidedAt: string | null
}

export function customerView(facts: Facts): CustomerView {
  const { state, breakTypes, books, deadline, impediments } = facts
  const names = (items: ImpedimentView[]) => items.map((i) => i.name).join(' and ')
  return {
    headline: headline(state, breakTypes.length > 0),
    message: state === 'AWAITING_CUSTOMER'
      ? `Harbour cannot take your ${names(impediments)}. Nothing leaves Northgate until you choose.`
      : state === 'LIST_CONFIRMED' && impediments.length > 0 && breakTypes.length === 0
        ? 'Thank you. We have passed your choice on to Northgate. Nothing has moved yet.'
      : customerMessage(state, breakTypes, names(impediments.filter((i) => i.choice === 'leave'))),
    expectedBy: deadline?.step === 'Settlement' && (deadline.status === 'on_track' || deadline.status === 'due_soon')
      ? deadline.due.toISOString() : null,
    question: state === 'AWAITING_CUSTOMER' ? impediments : null,
    steps: steps(facts),
    holdings: books.map(holding),
  }
}

function steps({ state, reached, impediments, decidedAt }: Facts): CustomerView['steps'] {
  const step = (of: State, name: string) => ({ name, at: stepOf(of) <= stepOf(state) ? reached[of] ?? null : null })
  const start = [
    step('REQUESTED', 'You asked us to move your account'),
    step('LIST_CONFIRMED', 'Northgate confirmed what you own'),
  ]
  if (state === 'CANCELLED') return [...start, { name: 'You cancelled the move', at: decidedAt }]
  return [
    ...start,
    ...(impediments.length > 0 ? [{ name: 'You decide about what cannot move', at: decidedAt }] : []),
    step('DELIVERING', 'Your account leaves Northgate'),
    step('COMPLETED', 'Final check of everything that arrived'),
  ]
}

/** While the books disagree, the amount shown is what Northgate sent, marked as being checked. */
function holding(row: BookRow): CustomerView['holdings'][number] {
  const { asset, name } = row
  const show = (amount: string) => (asset === 'CAD' ? `$${amount}` : `${amount} ${ASSETS[asset].unit}`)
  switch (row.status) {
    case 'not_sent': return { name, amount: show(row.northgateHolds), status: 'at_northgate' }
    case 'in_transit': return { name, amount: show(row.northgateSent), status: 'on_the_way' }
    case 'off': return { name, amount: show(row.northgateSent), status: 'checking' }
    case 'stays': return { name, amount: show(row.northgateHolds), status: 'stays' }
    case 'sold': return { name, amount: 'Moved as cash', status: 'sold' }
    case 'match': return { name, amount: show(row.harbourHolds), status: 'arrived' }
  }
}

function headline(state: State, hasBreaks: boolean): string {
  if (state === 'COMPLETED') return 'Your account has moved'
  if (state === 'CANCELLED') return 'Your move was cancelled'
  if (state === 'AWAITING_CUSTOMER') return 'We need a decision from you'
  if (hasBreaks) return 'We are sorting something out'
  return state === 'DELIVERING' || state === 'RECONCILING' ? 'Your account is on its way' : 'Your move has started'
}

/** What the customer would be told: plain, true, and with no internal terms. */
export function customerMessage(
  state: Exclude<State, 'AWAITING_CUSTOMER'>, breakTypes: string[], leftBehind = '',
): string {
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
      return leftBehind
        ? `Your move is finished. ${leftBehind} stayed at Northgate, as you chose. Everything else is at Harbour.`
        : 'Your move is finished. Everything is now at Harbour.'
    case 'CANCELLED':
      return 'Nothing was moved. Your account is still at Northgate, as it was.'
  }
}
