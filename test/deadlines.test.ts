import { describe, expect, it } from 'vitest'
import { clearingDaysAfter, deadlineFor, whenReached } from '../src/transfer/deadlines.ts'

const at = (text: string) => new Date(`${text}Z`)

describe('clearing days', () => {
  it.each([
    ['2026-03-02T14:00', 1, '2026-03-03T23:59:59'], // Monday
    ['2026-03-05T14:00', 2, '2026-03-09T23:59:59'], // Thursday, over a weekend
    ['2026-03-07T14:00', 1, '2026-03-09T23:59:59'], // Saturday
    ['2026-12-24T14:00', 2, '2026-12-30T23:59:59'], // Christmas, a weekend and Boxing Day
    ['2026-03-04T23:59', 5, '2026-03-11T23:59:59'], // Wednesday, a full week
  ])('%s plus %i', (from, days, due) => {
    expect(clearingDaysAfter(at(from), days)).toEqual(at(due))
  })
})

describe('the deadline a transfer is working towards', () => {
  const reached = { REQUESTED: at('2026-03-02T14:00'), ACCEPTED: at('2026-03-02T16:00') }

  it('moves on as the transfer does', () => {
    expect(deadlineFor('REQUESTED', { REQUESTED: reached.REQUESTED }, at('2026-03-02T15:00'))?.step).toBe('Request')
    expect(deadlineFor('ACCEPTED', reached, at('2026-03-02T17:00')))
      .toEqual({ step: 'Asset list', due: at('2026-03-04T23:59:59'), status: 'on_track' })
    expect(deadlineFor('LIST_CONFIRMED', { ...reached, LIST_CONFIRMED: at('2026-03-03T10:00') }, at('2026-03-03T11:00')))
      .toEqual({ step: 'Settlement', due: at('2026-03-10T23:59:59'), status: 'on_track' })
  })

  it('warns in the last day, then is late', () => {
    expect(deadlineFor('ACCEPTED', reached, at('2026-03-04T12:00'))?.status).toBe('due_soon')
    expect(deadlineFor('ACCEPTED', reached, at('2026-03-05T00:00'))?.status).toBe('late')
  })

  it('stays met when a completed transfer is opened again', () => {
    const done = { ...reached, LIST_CONFIRMED: at('2026-03-03T10:00'), COMPLETED: at('2026-03-05T10:00') }
    expect(deadlineFor('RECONCILING', done, at('2026-04-05T10:00'))?.status).toBe('met')
    expect(deadlineFor('COMPLETED', { ...done, COMPLETED: at('2026-03-11T00:00') }, at('2026-04-05T10:00'))?.status).toBe('missed')
  })

  it('stops while the customer decides, and counts settlement from their answer', () => {
    const changes = [
      { state: 'REQUESTED' as const, at: at('2026-03-02T14:00') },
      { state: 'ACCEPTED' as const, at: at('2026-03-02T16:00') },
      { state: 'LIST_CONFIRMED' as const, at: at('2026-03-03T10:00') },
      { state: 'AWAITING_CUSTOMER' as const, at: at('2026-03-03T10:00') },
    ]
    expect(deadlineFor('AWAITING_CUSTOMER', whenReached(changes), at('2026-04-01T10:00'))).toBeNull()
    const answered = whenReached([...changes, { state: 'LIST_CONFIRMED', at: at('2026-04-01T10:00') }])
    expect(deadlineFor('LIST_CONFIRMED', answered, at('2026-04-01T11:00')))
      .toEqual({ step: 'Settlement', due: at('2026-04-09T23:59:59'), status: 'on_track' }) // over Good Friday
  })
})
