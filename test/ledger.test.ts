import * as fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ASSETS, formatAmount, type Asset } from '../src/assets.ts'
import { inTx } from '../src/db.ts'
import {
  assertBalanced, getBalances, move, postEntry, reverseEntry, type Account, type NewEntry, type Posting,
} from '../src/ledger/ledger.ts'
import { insertApproval, insertTransfer, START, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()

const accounts: Account[] = ['custody', 'customer', 'clearing']
const anyAsset = fc.constantFrom(...(Object.keys(ASSETS) as Asset[]))
const anyAmount = fc.bigInt({ min: 1n, max: 10n ** 15n })

/** Any valid entry: for each asset, one account is debited and another credited. */
const anyBalancedPostings: fc.Arbitrary<Posting[]> = fc
  .uniqueArray(fc.record({
    asset: anyAsset, amount: anyAmount,
    pair: fc.shuffledSubarray(accounts, { minLength: 2, maxLength: 2 }),
  }), { minLength: 1, maxLength: 4, selector: (x) => x.asset })
  .map((xs) => xs.flatMap((x) => move(x.asset, x.amount, x.pair[0]!, x.pair[1]!)))

const opening = (transferId: number, postings: Posting[]): NewEntry => ({
  transferId, broker: 'northgate', kind: 'opening', memo: 'test', occurredAt: START, postings,
})

describe('amounts', () => {
  it('formats without losing digits', () => {
    expect(formatAmount(123456n, 'CAD')).toBe('1,234.56')
    expect(formatAmount(-5n, 'CAD')).toBe('-0.05')
    expect(formatAmount(1_000_000n, 'ALDR')).toBe('100')
    expect(formatAmount(125_000n, 'ALDR')).toBe('12.5')
    expect(formatAmount(9_007_199_254_740_993n, 'CAD')).toBe('90,071,992,547,409.93')
  })
})

describe('ledger properties', () => {
  it('any set of valid entries leaves every asset summing to zero', async () => {
    await fc.assert(fc.asyncProperty(fc.array(anyBalancedPostings, { minLength: 1, maxLength: 8 }), async (list) => {
      const balances = await inTx(db.pool, async (tx) => {
        const id = await insertTransfer(tx)
        for (const postings of list) await postEntry(tx, opening(id, postings))
        return getBalances(tx, id)
      })
      const totals = new Map<string, bigint>()
      for (const b of balances) totals.set(b.asset, (totals.get(b.asset) ?? 0n) + b.amount)
      expect([...totals.values()].every((t) => t === 0n)).toBe(true)
    }), { numRuns: 60 })
  })

  it('an entry that is off by any amount is refused by the code and by the database', async () => {
    await fc.assert(fc.asyncProperty(anyBalancedPostings, anyAmount, async (postings, error) => {
      const broken = postings.map((p, i) => (i === 0 ? { ...p, amount: p.amount + error } : p))
      expect(() => assertBalanced(broken)).toThrow(/balance/)
      // Go around the code to prove the database refuses it too.
      await expect(inTx(db.pool, async (tx) => {
        const id = await insertTransfer(tx)
        const { rows } = await tx.query(
          `INSERT INTO entries (transfer_id, broker, kind, memo, occurred_at)
           VALUES ($1, 'northgate', 'opening', 'x', $2) RETURNING id`, [id, START])
        for (const p of broken) {
          await tx.query(`INSERT INTO postings VALUES ($1, 'northgate', $2, $3, $4)`,
            [rows[0].id, p.account, p.asset, p.amount])
        }
      })).rejects.toThrow(/does not balance/)
    }), { numRuns: 40 })
  })

  it('a reversal puts every balance back where it was', async () => {
    await fc.assert(fc.asyncProperty(anyBalancedPostings, anyBalancedPostings, async (first, second) => {
      await inTx(db.pool, async (tx) => {
        const id = await insertTransfer(tx)
        await postEntry(tx, opening(id, first))
        const before = await getBalances(tx, id)
        const mistake = await postEntry(tx, opening(id, second))
        await reverseEntry(tx, mistake, { memo: 'undo', occurredAt: START, approvalId: await insertApproval(tx, id) })
        const after = await getBalances(tx, id)
        expect(after.filter((b) => b.amount !== 0n)).toEqual(before.filter((b) => b.amount !== 0n))
      })
    }), { numRuns: 40 })
  })
})

describe('rules the database enforces on its own', () => {
  const tenShares = move('ALDR', 100_000n, 'custody', 'customer')
  const post = async () => inTx(db.pool, async (tx) => {
    const transferId = await insertTransfer(tx)
    return { transferId, entryId: await postEntry(tx, opening(transferId, tenShares)) }
  })

  it.each([
    `UPDATE entries SET memo = 'edited'`, `DELETE FROM entries`, `TRUNCATE entries CASCADE`,
    `UPDATE postings SET amount = 1`, `DELETE FROM postings`, `TRUNCATE postings`,
    `DELETE FROM audit_log`, `UPDATE approvals SET approved_by = 'someone else'`,
  ])('refuses: %s', async (sql) => {
    await post()
    await expect(db.pool.query(sql)).rejects.toThrow(/append-only/)
  })

  it('refuses postings added to an old entry, even balanced ones', async () => {
    const { entryId } = await post()
    await expect(db.pool.query(
      `INSERT INTO postings VALUES ($1, 'northgate', 'custody', 'BRCH', 5), ($1, 'northgate', 'customer', 'BRCH', -5)`,
      [entryId])).rejects.toThrow(/already closed/)
  })

  it('refuses an entry with no postings', async () => {
    const id = await insertTransfer(db.pool)
    await expect(db.pool.query(
      `INSERT INTO entries (transfer_id, broker, kind, memo, occurred_at) VALUES ($1, 'harbour', 'opening', 'x', now())`,
      [id])).rejects.toThrow(/no postings/)
  })

  it('refuses a correction that nobody approved', async () => {
    const { transferId } = await post()
    const correction = { ...opening(transferId, tenShares), kind: 'correction' as const }
    await expect(inTx(db.pool, (tx) => postEntry(tx, correction))).rejects.toThrow(/check constraint/)
    await expect(inTx(db.pool, (tx) => postEntry(tx, { ...correction, approvalId: 999_999 })))
      .rejects.toThrow(/foreign key/)
  })

  it('refuses a second approval of the same break', async () => {
    const id = await insertApproval(db.pool, await insertTransfer(db.pool))
    await expect(db.pool.query(`INSERT INTO approvals VALUES ($1, 'Someone else')`, [id]))
      .rejects.toThrow(/duplicate key/)
  })

  it('refuses a second reversal, and a reversal that is not exact', async () => {
    const { transferId, entryId } = await post()
    const approvalId = await insertApproval(db.pool, transferId)
    const undo = { memo: 'undo', occurredAt: START, approvalId }
    await expect(inTx(db.pool, (tx) => postEntry(tx, {
      ...opening(transferId, move('ALDR', 99_999n, 'customer', 'custody')),
      kind: 'reversal', reversesId: entryId, approvalId,
    }))).rejects.toThrow(/does not exactly reverse/)
    await inTx(db.pool, (tx) => reverseEntry(tx, entryId, undo))
    await expect(inTx(db.pool, (tx) => reverseEntry(tx, entryId, undo))).rejects.toThrow(/duplicate key/)
  })

  it('refuses to book the same message twice', async () => {
    const transferId = await insertTransfer(db.pool)
    const entry: NewEntry = {
      ...opening(transferId, tenShares), kind: 'delivery_in', messageId: randomUUID(),
    }
    await inTx(db.pool, (tx) => postEntry(tx, entry))
    await expect(inTx(db.pool, (tx) => postEntry(tx, entry))).rejects.toThrow(/duplicate key/)
  })
})
