import { describe, expect, it } from 'vitest'
import { inTx } from '../src/db.ts'
import { runUntilAttention } from '../src/service.ts'
import { approveFully, getBreaks, newTransfer, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()

const verify = async (id: number) => (await db.pool.query('SELECT * FROM verify_chain($1)', [id])).rows[0]

async function finishedTransfer() {
  const id = await newTransfer(db.pool, [{ type: 'WRONG_QUANTITY', nth: 2, how: 'zero_lost' }])
  await runUntilAttention(db.pool, id)
  const [found] = await getBreaks(db.pool, id, 'open')
  await approveFully(db.pool, found!.id)
  return id
}

/** What someone with full access to the database could do: switch the triggers off, then edit. */
const tamper = (sql: string, id: number) => inTx(db.pool, async (tx) => {
  await tx.query('SET LOCAL session_replication_role = replica')
  expect((await tx.query(sql, [id])).rowCount).toBeGreaterThan(0)
})

describe('the record chain', () => {
  it('covers every entry and audit line, and holds when nothing was altered', async () => {
    const id = await finishedTransfer()
    const { rows: [count] } = await db.pool.query(
      `SELECT (SELECT count(*) FROM entries WHERE transfer_id = $1)::int
            + (SELECT count(*) FROM audit_log WHERE transfer_id = $1)::int AS n`, [id])
    expect(await verify(id)).toMatchObject({ links: count.n, problem: null, head: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  it.each([
    ['an amount', `UPDATE postings SET amount = amount * 2 WHERE entry_id = (SELECT min(id) FROM entries WHERE transfer_id = $1)`, /entry \d+ was altered/],
    ['who approved', `UPDATE audit_log SET actor = 'Someone else' WHERE transfer_id = $1 AND action = 'break_approved'`, /audit \d+ was altered/],
    ['a date', `UPDATE entries SET occurred_at = occurred_at - interval '1 day' WHERE id = (SELECT max(id) FROM entries WHERE transfer_id = $1)`, /entry \d+ was altered/],
    ['a deleted line', `DELETE FROM audit_log WHERE transfer_id = $1 AND action = 'break_opened'`, /audit \d+ was altered or removed/],
    ['an inserted line', `INSERT INTO audit_log (transfer_id, actor, action, sim_at) VALUES ($1, 'x', 'x', now())`, /was added without joining/],
    ['a deleted link', `DELETE FROM record_chain WHERE transfer_id = $1 AND seq = 3`, /link 3 is missing/],
  ])('notices when the triggers are off and someone changes %s', async (_what, sql, problem) => {
    const id = await finishedTransfer()
    const other = await finishedTransfer()
    await tamper(sql, id)
    expect((await verify(id)).problem).toMatch(problem)
    expect((await verify(other)).problem).toBeNull()
  })

  it('gives the same answer in any time zone', async () => {
    const id = await finishedTransfer()
    await inTx(db.pool, async (tx) => {
      await tx.query(`SET LOCAL TIME ZONE 'Asia/Kathmandu'`)
      expect((await tx.query('SELECT problem FROM verify_chain($1)', [id])).rows[0].problem).toBeNull()
    })
  })
})
