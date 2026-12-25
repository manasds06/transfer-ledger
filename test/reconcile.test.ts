import { describe, expect, it } from 'vitest'
import { inTx } from '../src/db.ts'
import { approveBreak, reconcileTransfer, rejectBreak, reopenBreak } from '../src/recon/reconcile.ts'
import { passTime, runUntilAttention } from '../src/service.ts'
import type { Fault } from '../src/transfer/faults.ts'
import { advanceTo, injectDemoFault, type Network } from '../src/transfer/simulator.ts'
import { balanceMap, expectMoved, getBreaks, getTransfer, newTransfer, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()

const MISSING: Fault = { type: 'MISSING_POSITION', nth: 1 }

/** Runs a transfer with faults until it needs a person, and returns its open breaks. */
async function broken(...faults: Fault[]) {
  const id = await newTransfer(db.pool, faults)
  await runUntilAttention(db.pool, id)
  return { id, breaks: await getBreaks(db.pool, id, 'open') }
}

describe('each fault is found, explained and fixed', () => {
  it.each<[Fault, string | null, bigint]>([
    [MISSING, 'ALDR', 0n],
    [{ type: 'MISSING_POSITION', nth: 0 }, 'CAD', 0n],
    [{ type: 'DUPLICATE_MESSAGE', nth: 3 }, 'BRCH', 0n],
    [{ type: 'WRONG_QUANTITY', nth: 0, how: 'zero_lost' }, 'ALDR', 0n],
    [{ type: 'LATE_DIVIDEND', amount: '4250', hoursLate: 30 }, 'CAD', 4_250n],
    [{ type: 'STUCK_TRANSFER', message: 'TRANSFER_REQUEST' }, null, 0n],
    [{ type: 'STUCK_TRANSFER', message: 'ASSET_LIST' }, null, 0n],
    [{ type: 'STUCK_TRANSFER', message: 'DELIVERY_INSTRUCTION' }, null, 0n],
    [{ type: 'STUCK_TRANSFER', message: 'DELIVERY_COMPLETE' }, null, 0n],
  ])('%o', async (fault, asset, extraCash) => {
    const { id, breaks } = await broken(fault)
    expect(breaks).toMatchObject([{ type: fault.type, asset }])
    expect((await getTransfer(db.pool, id)).state).not.toBe('COMPLETED')

    expect(await approveBreak(db.pool, breaks[0]!.id, 'Priya')).toEqual({ outcome: 'approved' })
    await runUntilAttention(db.pool, id)
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    expect(await getBreaks(db.pool, id, 'open')).toEqual([])
    await expectMoved(db.pool, id, extraCash)
  })
})

describe('approval', () => {
  it('posts nothing until someone approves', async () => {
    const { id } = await broken(MISSING)
    const corrections = () => db.pool.query(
      `SELECT 1 FROM entries WHERE transfer_id = $1 AND kind IN ('correction', 'reversal')`, [id])
    await passTime(db.pool, id, 100)
    expect((await corrections()).rowCount).toBe(0)
  })

  it('posts once when many approvals arrive together', async () => {
    const { id, breaks } = await broken({ type: 'WRONG_QUANTITY', nth: 0, how: 'zero_added' })
    const people = ['Priya', 'Priya', 'Tom', 'Tom', 'Priya', 'Tom']
    const results = await Promise.all(people.map((who) => approveBreak(db.pool, breaks[0]!.id, who)))
    expect(results.filter((r) => r.outcome === 'approved')).toHaveLength(1)
    const winner = people[results.findIndex((r) => r.outcome === 'approved')]
    for (const r of results) {
      if (r.outcome !== 'approved') expect(r).toEqual({ outcome: 'already_decided', status: 'fixed', by: winner })
    }
    const log = await db.pool.query(
      `SELECT actor FROM audit_log WHERE transfer_id = $1 AND action = 'break_approved'`, [id])
    expect(log.rows).toEqual([{ actor: winner }])
    await expectMoved(db.pool, id)
  })

  it('lets only one of an approval and a rejection win', async () => {
    const { breaks } = await broken(MISSING)
    const results = await Promise.all([
      approveBreak(db.pool, breaks[0]!.id, 'Priya'), rejectBreak(db.pool, breaks[0]!.id, 'Tom', 'Not sure'),
    ])
    expect(results.filter((r) => r.outcome === 'already_decided')).toHaveLength(1)
  })

  it('posts nothing if the missing delivery arrives first', async () => {
    const slow: Network = { delayHours: (type) => (type === 'DELIVERY' ? 40 : 1), redelivers: () => false }
    const id = await newTransfer(db.pool, [], slow)
    await runUntilAttention(db.pool, id, slow)
    const [first] = await getBreaks(db.pool, id, 'open')
    // The clock moves and deliveries land, but nobody has reconciled when the approval comes in.
    await db.pool.query(`UPDATE wire SET arrives_at = now() - interval '9 years' WHERE transfer_id = $1`, [id])
    await advanceTo(db.pool, id, (await getTransfer(db.pool, id)).sim_now)
    expect(await approveBreak(db.pool, first!.id, 'Priya')).toEqual({ outcome: 'out_of_date' })
    await expectMoved(db.pool, id)
  })

  it('catches a delivery that turns up after its correction was posted', async () => {
    const slow: Network = { delayHours: (type) => (type === 'DELIVERY' ? 40 : 1), redelivers: () => false }
    const id = await newTransfer(db.pool, [], slow)
    for (let round = 0; round < 12; round++) {
      await runUntilAttention(db.pool, id, slow)
      for (const b of await getBreaks(db.pool, id, 'open')) await approveBreak(db.pool, b.id, 'Priya', slow)
    }
    const seen = new Set((await getBreaks(db.pool, id)).map((b) => b.type))
    expect(seen).toEqual(new Set(['MISSING_POSITION', 'DUPLICATE_MESSAGE']))
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    await expectMoved(db.pool, id)
  })

  it('keeps a rejected break rejected, and the transfer open, until it is reopened', async () => {
    const { id, breaks } = await broken(MISSING)
    await rejectBreak(db.pool, breaks[0]!.id, 'Tom', 'Checking with Northgate')
    const before = await balanceMap(db.pool, id)
    await passTime(db.pool, id, 72)
    expect(await getBreaks(db.pool, id)).toMatchObject([{ status: 'rejected' }])
    expect((await getTransfer(db.pool, id)).state).toBe('RECONCILING')
    expect(await balanceMap(db.pool, id)).toEqual(before)

    await reopenBreak(db.pool, breaks[0]!.id, 'Tom')
    expect(await approveBreak(db.pool, breaks[0]!.id, 'Priya')).toEqual({ outcome: 'approved' })
    await expectMoved(db.pool, id)
  })
})

describe('faults together', () => {
  it('finds all five in one transfer and clears them', async () => {
    const id = await newTransfer(db.pool, [
      { type: 'STUCK_TRANSFER', message: 'ASSET_LIST' },
      { type: 'MISSING_POSITION', nth: 0 },
      { type: 'WRONG_QUANTITY', nth: 0, how: 'digits_swapped' },
      { type: 'DUPLICATE_MESSAGE', nth: 3 },
      { type: 'LATE_DIVIDEND', amount: '999', hoursLate: 50 },
    ])
    for (let round = 0; round < 4; round++) {
      await runUntilAttention(db.pool, id)
      for (const b of await getBreaks(db.pool, id, 'open')) await approveBreak(db.pool, b.id, 'Priya')
    }
    expect((await getBreaks(db.pool, id)).map((b) => b.type).sort()).toEqual(
      ['DUPLICATE_MESSAGE', 'LATE_DIVIDEND', 'MISSING_POSITION', 'STUCK_TRANSFER', 'WRONG_QUANTITY'])
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    await expectMoved(db.pool, id, 999n)
  })

  it('reopens a completed transfer when a dividend or duplicate comes later', async () => {
    const id = await newTransfer(db.pool)
    await runUntilAttention(db.pool, id)
    for (const type of ['LATE_DIVIDEND', 'DUPLICATE_MESSAGE'] as const) {
      await injectDemoFault(db.pool, id, type)
      await runUntilAttention(db.pool, id)
      expect((await getTransfer(db.pool, id)).state).toBe('RECONCILING')
      const open = await getBreaks(db.pool, id, 'open')
      expect(open).toMatchObject([{ type }])
      await approveBreak(db.pool, open[0]!.id, 'Priya')
      expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    }
    await expectMoved(db.pool, id, 4_250n)
  })
})

describe('what the detector may see', () => {
  it.each(['faults', 'wire', 'messages', 'inbox', 'audit_log'])('the reconciler role cannot read %s', async (table) => {
    await expect(inTx(db.pool, async (tx) => {
      await tx.query('SET LOCAL ROLE reconciler')
      await tx.query(`SELECT * FROM ${table}`)
    })).rejects.toThrow(/permission denied/)
  })

  it('cannot change the ledger either', async () => {
    const id = await newTransfer(db.pool)
    await reconcileTransfer(db.pool, id)
    await expect(inTx(db.pool, async (tx) => {
      await tx.query('SET LOCAL ROLE reconciler')
      await tx.query('DELETE FROM entries')
    })).rejects.toThrow(/permission denied/)
  })
})
