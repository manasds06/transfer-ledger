import { describe, expect, it } from 'vitest'
import { clearingDaysAfter, deadlineFor, dueOnEntering } from '../src/transfer/deadlines.ts'
import type { State } from '../src/transfer/stateMachine.ts'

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
  /** Enters each state in turn, as `setState` does, then asks for the deadline at `now`. */
  const after = (changes: [State, string][], now: string) => {
    let due: Date | null = null
    let settled: Date | null = null
    for (const [state, time] of changes) {
      const next = dueOnEntering(state, at(time))
      if (next !== undefined) due = next
      if (state === 'COMPLETED') settled ??= at(time)
    }
    return deadlineFor({ state: changes.at(-1)![0], due_at: due, settled_at: settled, sim_now: at(now) })
  }
  const accepted: [State, string][] = [['REQUESTED', '2026-03-02T14:00'], ['ACCEPTED', '2026-03-02T16:00']]
  const confirmed: [State, string][] = [...accepted, ['LIST_CONFIRMED', '2026-03-03T10:00']]

  it('moves on as the transfer does', () => {
    expect(after([['REQUESTED', '2026-03-02T14:00']], '2026-03-02T15:00')?.step).toBe('Request')
    expect(after(accepted, '2026-03-02T17:00')).toEqual({ step: 'Asset list', due: at('2026-03-04T23:59:59'), status: 'on_track' })
    expect(after(confirmed, '2026-03-03T11:00')).toEqual({ step: 'Settlement', due: at('2026-03-10T23:59:59'), status: 'on_track' })
    expect(after([...confirmed, ['DELIVERING', '2026-03-04T10:00']], '2026-03-04T11:00')?.due).toEqual(at('2026-03-10T23:59:59'))
  })

  it('warns in the last day, then is late', () => {
    expect(after(accepted, '2026-03-04T12:00')?.status).toBe('due_soon')
    expect(after(accepted, '2026-03-05T00:00')?.status).toBe('late')
  })

  it('stays met when a completed transfer is opened again', () => {
    const met: [State, string][] = [...confirmed, ['COMPLETED', '2026-03-05T10:00'], ['RECONCILING', '2026-04-05T10:00']]
    expect(after(met, '2026-04-05T10:00')?.status).toBe('met')
    expect(after([...met, ['COMPLETED', '2026-04-06T10:00']], '2026-04-06T10:00')?.status).toBe('met')
    expect(after([...confirmed, ['COMPLETED', '2026-03-11T00:00']], '2026-04-05T10:00')?.status).toBe('missed')
  })

  it('stops while the customer decides, and counts settlement from their answer', () => {
    const waiting: [State, string][] = [...confirmed, ['AWAITING_CUSTOMER', '2026-03-03T10:00']]
    expect(after(waiting, '2026-04-01T10:00')).toBeNull()
    expect(after([...waiting, ['LIST_CONFIRMED', '2026-04-01T10:00']], '2026-04-01T11:00'))
      .toEqual({ step: 'Settlement', due: at('2026-04-09T23:59:59'), status: 'on_track' }) // over Good Friday
    expect(after([...waiting, ['CANCELLED', '2026-04-01T10:00']], '2026-04-01T11:00')).toBeNull()
  })
})
