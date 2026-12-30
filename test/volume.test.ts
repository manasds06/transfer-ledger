import { describe, expect, it } from 'vitest'
import { makeScenario } from '../src/eval/scenario.ts'
import { reconcileAll } from '../src/recon/batch.ts'
import { reconcileTransfer } from '../src/recon/reconcile.ts'
import { readQueue, SHOWS, type Show } from '../src/server/queue.ts'
import { advanceTo, createTransfer, type Network } from '../src/transfer/simulator.ts'
import { addHours } from '../src/transfer/transfers.ts'
import { START, useTestDatabase } from './helpers.ts'

describe('checking every transfer at once', () => {
  const db = useTestDatabase()
  const countAudit = async () => (await db.pool.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n

  it('leaves nothing for a check of each one to find, even when two runs overlap', async () => {
    const ids: number[] = []
    for (let seed = 1; seed <= 60; seed++) {
      const { holdings, faults, network } = makeScenario(seed, seed % 3 === 0 ? 'clean' : 'combined')
      const id = await createTransfer(db.pool, { customer: `Seed ${seed}`, holdings, faults, startsAt: START }, network)
      await advanceTo(db.pool, id, addHours(START, seed * 4), network) // from just started to finished, never checked
      ids.push(id)
    }
    const runs = await Promise.all([reconcileAll(db.pool, { size: 7 }), reconcileAll(db.pool, { size: 11 })])
    for (const run of runs) expect(run).toMatchObject({ checked: 60, failed: [] })
    const twice = await db.pool.query(
      `SELECT 1 FROM breaks WHERE status IN ('open', 'rejected') GROUP BY transfer_id, fingerprint HAVING count(*) > 1`)
    expect(twice.rows).toEqual([])
    expect((await db.pool.query('SELECT 1 FROM breaks')).rows.length).toBeGreaterThan(10)

    const before = await countAudit()
    for (const id of ids) await reconcileTransfer(db.pool, id)
    expect(await countAudit()).toBe(before)
    expect(await reconcileAll(db.pool)).toEqual({ checked: 60, changed: 0, failed: [] })
  })

  it('clears a break once its message turns up', async () => {
    const { holdings } = makeScenario(1, 'clean')
    const slow: Network = { delayHours: (type) => (type === 'DELIVERY' ? 60 : 1), redelivers: () => false }
    const id = await createTransfer(db.pool, { customer: 'Slow', holdings, startsAt: START }, slow)
    const live = async () => (await db.pool.query(
      `SELECT 1 FROM breaks WHERE transfer_id = $1 AND status = 'open'`, [id])).rows.length
    await advanceTo(db.pool, id, addHours(START, 40), slow)
    await reconcileAll(db.pool)
    expect(await live()).toBeGreaterThan(0)
    await advanceTo(db.pool, id, addHours(START, 80), slow)
    await reconcileAll(db.pool)
    expect(await live()).toBe(0)
    expect((await db.pool.query('SELECT state FROM transfers WHERE id = $1', [id])).rows[0].state).toBe('COMPLETED')
  })

  it('names a transfer it cannot check and carries on with the rest', async () => {
    const { holdings } = makeScenario(1, 'clean')
    const ids = []
    for (let i = 0; i < 2; i++) {
      const id = await createTransfer(db.pool, { customer: 'Blocked', holdings, startsAt: START })
      await advanceTo(db.pool, id, addHours(START, 80))
      ids.push(id)
    }
    await db.pool.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON transfers FOR EACH ROW WHEN (OLD.id = ${ids[0]}) EXECUTE FUNCTION refuse()`)
    const { changed, failed } = await reconcileAll(db.pool)
    expect({ changed, failed }).toEqual({ changed: 1, failed: [{ id: ids[0], error: 'no' }] })
  })
})

describe('a long queue', () => {
  const db = useTestDatabase()

  it('covers every transfer, page by page, with the oldest problem first', async () => {
    // The oldest is late and has a problem. A queue of the newest few hundred would never show it.
    await db.pool.query(
      `INSERT INTO transfers (customer_name, waiting_since, sim_now, due_at, state)
       SELECT CASE WHEN i % 100 = 0 THEN '100% _Odd\\' ELSE 'Person ' || i END, $1, $1,
         $1::timestamptz + CASE WHEN i = 1 THEN -1 ELSE 3 END * interval '1 day',
         (ARRAY['ACCEPTED', 'COMPLETED', 'AWAITING_CUSTOMER', 'CANCELLED'])[1 + (i + 3) % 4]
       FROM generate_series(1, 420) i`, [START])
    await db.pool.query(
      `INSERT INTO breaks (transfer_id, type, fingerprint, explanation, detected_at, value_cents, status)
       SELECT id, 'UNEXPLAINED', id, '{"title": "x"}', $1, id * 100, CASE WHEN id = 420 THEN 'cleared' ELSE 'open' END
       FROM transfers WHERE id = 1 OR id > 340`, [START])

    const first = await readQueue(db.pool)
    expect(first.totals).toEqual({ waiting: 80, value: '$30,021.00', late: 1 }) // 1 + 341 + ... + 419
    expect(first.rows.slice(0, 3).map((row) => row.id)).toEqual([1, 419, 418])
    expect(first.counts.waiting + first.counts.moving + first.counts.customer + first.counts.finished).toBe(420)

    const collect = async (show: Show) => {
      const ids: number[] = []
      for (let page = 1; ; page++) {
        const { rows } = await readQueue(db.pool, { show, page })
        if (rows.length === 0) return ids
        ids.push(...rows.map((row) => row.id))
      }
    }
    for (const show of SHOWS) {
      const ids = await collect(show)
      expect(new Set(ids).size).toBe(first.counts[show])
      expect(ids).toHaveLength(first.counts[show])
    }
  })

  it('finds a customer by the start of their name, or a transfer by its number', async () => {
    const find = async (text: string) => (await readQueue(db.pool, { show: 'all', find: text })).rows.map((row) => row.id)
    expect(await find('person 41')).toEqual([419, 418, 417, 416, 415, 414, 413, 412, 411, 410, 41])
    expect(await find(' 7 ')).toEqual([7])
    expect(await find('100%')).toEqual([400, 300, 200, 100]) // these characters mean something to LIKE
    expect(await find('100% _odd\\')).toHaveLength(4)
    expect(await find('%')).toEqual([])
    expect(await find('9999999999')).toEqual([])
    expect((await readQueue(db.pool, { find: 'person' })).totals.waiting).toBe(80) // the headline is about everything
  })
})
