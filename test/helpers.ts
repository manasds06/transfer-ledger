import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll } from 'vitest'
import { dropDatabase, openDatabase, type Pool, type Tx } from '../src/db.ts'

/** Gives a test file its own empty Postgres database, removed afterwards. */
export function useTestDatabase(): { readonly pool: Pool } {
  const name = `test_${randomUUID().slice(0, 8)}`
  let pool: Pool | undefined
  beforeAll(async () => { pool = await openDatabase(name) })
  afterAll(async () => {
    await pool?.end()
    await dropDatabase(name)
  })
  return { get pool() { return pool! } }
}

export const START = new Date('2026-03-02T14:00:00Z')

/** A bare transfer row to hang ledger entries on. */
export async function insertTransfer(tx: Tx | Pool): Promise<number> {
  const { rows } = await tx.query(
    `INSERT INTO transfers (customer_name, waiting_since, sim_now) VALUES ('Test', $1, $1) RETURNING id`,
    [START])
  return rows[0].id
}

/** An approved break, needed before the database accepts a correction. */
export async function insertApproval(tx: Tx | Pool, transferId: number): Promise<number> {
  const { rows } = await tx.query(
    `INSERT INTO breaks (transfer_id, type, fingerprint, explanation, detected_at)
     VALUES ($1, 'UNEXPLAINED', gen_random_uuid(), '{}', $2) RETURNING id`, [transferId, START])
  await tx.query(`INSERT INTO approvals (break_id, approved_by) VALUES ($1, 'Test')`, [rows[0].id])
  return rows[0].id
}
