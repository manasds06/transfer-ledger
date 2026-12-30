import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { expect, it } from 'vitest'
import { DATABASE_URL, dropDatabase, openDatabase, openPool } from '../src/db.ts'
import { START } from './helpers.ts'

it('upgrades a database from the first version and keeps its data', async () => {
  const name = `test_${randomUUID().slice(0, 8)}`
  const admin = new pg.Client({ connectionString: DATABASE_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()
  try {
    const old = openPool(name)
    await old.query(readFileSync('db/migrations/001_ledger.sql', 'utf8'))
    await old.query(`INSERT INTO transfers (customer_name, waiting_since, sim_now) VALUES ('Old', $1, $1)`, [START])
    await old.query(`INSERT INTO breaks (transfer_id, type, fingerprint, explanation, fix, detected_at)
                     VALUES (1, 'UNEXPLAINED', 'x', '{}', '{"kind": "post"}', $1)`, [START])
    await old.query(`INSERT INTO audit_log (transfer_id, actor, action, sim_at) VALUES (1, 'system', 'x', $1)`, [START])
    await old.end()

    for (let start = 0; start < 2; start++) { // starting again must change nothing
      const pool = await openDatabase(name)
      const { rows } = await pool.query(
        'SELECT customer_name, approvals_needed FROM transfers JOIN breaks ON transfer_id = transfers.id')
      expect(rows).toEqual([{ customer_name: 'Old', approvals_needed: 2 }])
      const chain = await pool.query('SELECT links, problem FROM verify_chain(1)')
      expect(chain.rows).toEqual([{ links: 1, problem: null }]) // older records join the chain too
      await pool.end()
    }
  } finally {
    await dropDatabase(name)
  }
})
