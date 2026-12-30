import { describe, expect, it } from 'vitest'
import { inTx } from '../src/db.ts'
import { move, postEntry } from '../src/ledger/ledger.ts'
import { passTime, runUntilAttention } from '../src/service.ts'
import { answerForCustomer, BadAnswer, NotAsked, type Answer } from '../src/transfer/decisions.ts'
import type { Fault } from '../src/transfer/faults.ts'
import { describeChoice, findImpediments } from '../src/transfer/impediments.ts'
import { createTransfer } from '../src/transfer/simulator.ts'
import { approveFully, balanceMap, getBreaks, getTransfer, HOLDINGS, START, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()

/** A transfer holding a Northgate fund (12.3456 units) and a locked deposit, stopped at the question. */
async function askedTransfer(faults: Fault[] = []) {
  const id = await createTransfer(db.pool, {
    customer: 'Test Customer', startsAt: START, faults, accountType: 'TFSA',
    holdings: [...HOLDINGS, { asset: 'ELMF', amount: 123_456n }, { asset: 'FIRG', amount: 200_000n }],
  })
  await runUntilAttention(db.pool, id)
  expect((await getTransfer(db.pool, id)).state).toBe('AWAITING_CUSTOMER')
  return id
}
const answer = (id: number, given: Answer) => answerForCustomer(db.pool, id, given)
const customers = async (id: number) => Object.fromEntries(
  Object.entries(await balanceMap(db.pool, id)).filter(([key]) => key.includes('customer')))

const MOVED = {
  'harbour customer CAD': 125_000n + 29_752n, // 12.3456 units at $24.10 is $297.52896, rounded down
  'harbour customer ALDR': 1_500_000n,
  'harbour customer BRCH': 455_000n,
  'northgate customer FIRG': 200_000n,
}

describe('what cannot move', () => {
  it('is found once per investment, with only the options that are possible', () => {
    expect(findImpediments([
      { asset: 'ALDR', amount: '10000' }, { asset: 'ELMF', amount: '10000' },
      { asset: 'ELMF', amount: '5000' }, { asset: 'FIRG', amount: '10000' },
    ])).toEqual([
      { asset: 'ELMF', amount: 15_000n, reason: 'NORTHGATE_ONLY', options: ['sell', 'leave', 'cancel'] },
      { asset: 'FIRG', amount: 10_000n, reason: 'LOCKED', options: ['leave', 'cancel'] },
    ])
  })

  it('cannot be sold for less than a cent', () => {
    expect(findImpediments([{ asset: 'ELMF', amount: '1' }])[0]!.options).toEqual(['leave', 'cancel'])
  })

  it('mentions tax only where a sale can be taxed', () => {
    const [item] = findImpediments([{ asset: 'ELMF', amount: '10000' }])
    expect(describeChoice('sell', item!, 'NON_REGISTERED').impact).toMatch(/may owe tax/)
    expect(describeChoice('sell', item!, 'RRSP').impact).toMatch(/stays inside your RRSP/)
  })
})

describe('the customer decides', () => {
  it('waits as long as it takes, with nothing moved and nothing reported', async () => {
    const id = await askedTransfer()
    await passTime(db.pool, id, 24 * 30)
    expect((await getTransfer(db.pool, id)).state).toBe('AWAITING_CUSTOMER')
    expect(await getBreaks(db.pool, id)).toEqual([])
    expect(Object.keys(await customers(id)).every((key) => key.startsWith('northgate'))).toBe(true)
  })

  it('sells one, leaves the other and moves the rest', async () => {
    const id = await askedTransfer()
    await answer(id, { ELMF: 'sell', FIRG: 'leave' })
    await runUntilAttention(db.pool, id)
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    expect(await getBreaks(db.pool, id)).toEqual([]) // what stays was agreed, so it is not a break
    expect(await customers(id)).toEqual(MOVED)
  })

  it('cancels, and everything is as it was', async () => {
    const id = await askedTransfer([{ type: 'LATE_DIVIDEND', amount: '500', hoursLate: 1 }])
    const before = await balanceMap(db.pool, id)
    await answer(id, 'cancel')
    await passTime(db.pool, id, 24 * 10)
    expect((await getTransfer(db.pool, id)).state).toBe('CANCELLED')
    expect(await balanceMap(db.pool, id)).toEqual(before)
    expect(await getBreaks(db.pool, id)).toEqual([])
  })

  it('refuses answers that are incomplete, impossible or half a cancellation', async () => {
    const id = await askedTransfer()
    const bad = [{}, { ELMF: 'sell' }, { ELMF: 'sell', FIRG: 'sell' }, { ELMF: 'cancel', FIRG: 'leave' }, { ELMF: 'keep', FIRG: 'leave' }]
    for (const given of bad) await expect(answer(id, given as Answer)).rejects.toThrow(BadAnswer)
    expect((await getTransfer(db.pool, id)).state).toBe('AWAITING_CUSTOMER')
    const { rows } = await db.pool.query('SELECT choice FROM impediments WHERE transfer_id = $1', [id])
    expect(rows).toEqual([{ choice: null }, { choice: null }])
  })

  it('refuses to leave behind the only thing there is', async () => {
    const id = await createTransfer(db.pool,
      { customer: 'Test', startsAt: START, holdings: [{ asset: 'FIRG', amount: 10_000n }] })
    await runUntilAttention(db.pool, id)
    await expect(answer(id, { FIRG: 'leave' })).rejects.toThrow(/nothing to move/)
  })

  it('counts one answer when several arrive at once', async () => {
    const id = await askedTransfer()
    const given: Answer[] = [{ ELMF: 'sell', FIRG: 'leave' }, 'cancel', { ELMF: 'sell', FIRG: 'leave' }]
    const results = await Promise.allSettled(given.map((g) => answer(id, g)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(NotAsked)
    const decided = await db.pool.query(
      `SELECT 1 FROM audit_log WHERE transfer_id = $1 AND action = 'customer_decided'`, [id])
    expect(decided.rowCount).toBe(1)
  })
})

describe('faults on a partial move', () => {
  it.each<[string, Fault]>([
    ['a lost delivery', { type: 'MISSING_POSITION', nth: 1 }],
    ['a repeated delivery', { type: 'DUPLICATE_MESSAGE', nth: 0 }],
    ['a wrong quantity', { type: 'WRONG_QUANTITY', nth: 0, how: 'zero_lost' }],
    ['a lost instruction', { type: 'STUCK_TRANSFER', message: 'DELIVERY_INSTRUCTION' }],
  ])('%s is found and fixed, and what stays is left alone', async (_name, fault) => {
    const id = await askedTransfer([fault])
    await answer(id, { ELMF: 'sell', FIRG: 'leave' })
    await runUntilAttention(db.pool, id)
    const found = await getBreaks(db.pool, id, 'open')
    expect(found.map((b) => b.type)).toEqual([fault.type])
    await approveFully(db.pool, found[0]!.id)
    await runUntilAttention(db.pool, id)
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    expect(await customers(id)).toEqual(MOVED)
  })

  it('forwards a late dividend but still leaves the deposit', async () => {
    const id = await askedTransfer([{ type: 'LATE_DIVIDEND', amount: '500', hoursLate: 48 }])
    await answer(id, { ELMF: 'sell', FIRG: 'leave' })
    await runUntilAttention(db.pool, id)
    const found = await getBreaks(db.pool, id, 'open')
    expect(found.map((b) => b.type)).toEqual(['LATE_DIVIDEND'])
    await approveFully(db.pool, found[0]!.id)
    expect(await customers(id)).toEqual({ ...MOVED, 'harbour customer CAD': MOVED['harbour customer CAD'] + 500n })
  })
})

describe('what Postgres refuses, whatever the code does', () => {
  const post = (id: number, kind: 'delivery_out' | 'sale', asset: 'ALDR' | 'ELMF' | 'FIRG') => inTx(db.pool, (tx) =>
    postEntry(tx, {
      transferId: id, broker: 'northgate', kind, memo: 'Test', occurredAt: START,
      postings: move(asset, 10n, 'customer', kind === 'sale' ? 'custody' : 'clearing'),
    }))

  it('sending or selling before the customer has answered', async () => {
    const id = await askedTransfer()
    await expect(post(id, 'delivery_out', 'ALDR')).rejects.toThrow(/has not agreed/)
    await expect(post(id, 'sale', 'ELMF')).rejects.toThrow(/has not agreed/)
  })

  it('going against the answer, or changing it', async () => {
    const id = await askedTransfer()
    await answer(id, { ELMF: 'leave', FIRG: 'leave' })
    await expect(post(id, 'delivery_out', 'ELMF')).rejects.toThrow(/has not agreed/)
    await expect(post(id, 'sale', 'ELMF')).rejects.toThrow(/has not agreed/)
    await expect(db.pool.query(`UPDATE impediments SET choice = 'sell' WHERE transfer_id = $1`, [id])).rejects.toThrow(/cannot be changed/)
    await expect(db.pool.query('DELETE FROM impediments WHERE transfer_id = $1', [id])).rejects.toThrow()
  })

  it('sending anything after a cancellation', async () => {
    const id = await askedTransfer()
    await answer(id, 'cancel')
    await expect(post(id, 'delivery_out', 'ALDR')).rejects.toThrow(/has not agreed/)
  })
})
