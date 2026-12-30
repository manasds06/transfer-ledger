import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect } from 'vitest'
import { dropDatabase, openDatabase, type Pool, type Tx } from '../src/db.ts'
import { approveBreak } from '../src/recon/reconcile.ts'
import { createApp } from '../src/server/app.ts'
import type { Visits } from '../src/server/visits.ts'
import type { Fault } from '../src/transfer/faults.ts'
import { createTransfer, type Holding, type Network } from '../src/transfer/simulator.ts'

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
  await tx.query(`INSERT INTO signoffs VALUES ($1, 1, 'Test')`, [rows[0].id])
  await tx.query(`INSERT INTO approvals (break_id, approved_by) VALUES ($1, 'Test')`, [rows[0].id])
  return rows[0].id
}

export const HOLDINGS: Holding[] = [
  { asset: 'CAD', amount: 125_000n },        // $1,250.00
  { asset: 'ALDR', amount: 1_200_000n },     // 120 shares, in two lots
  { asset: 'ALDR', amount: 300_000n },
  { asset: 'BRCH', amount: 455_000n },       // 45.5 shares
]

export const newTransfer = (pool: Pool, faults: Fault[] = [], network?: Network) =>
  createTransfer(pool, { customer: 'Test Customer', holdings: HOLDINGS, startsAt: START, faults }, network)

export async function getTransfer(pool: Pool, id: number) {
  return (await pool.query('SELECT state, sim_now FROM transfers WHERE id = $1', [id])).rows[0]
}

export type BreakRow = { id: number; type: string; asset: string | null; status: string }

export async function getBreaks(pool: Pool, transferId: number, status?: string): Promise<BreakRow[]> {
  const { rows } = await pool.query(
    `SELECT id, type, asset, status FROM breaks WHERE transfer_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id`,
    [transferId, status ?? null])
  return rows
}

/** Balances as { 'harbour customer CAD': 125000n }, credits positive for customers. Zeros left out. */
export async function balanceMap(pool: Pool, transferId: number): Promise<Record<string, bigint>> {
  const { rows } = await pool.query(
    'SELECT * FROM balances WHERE transfer_id = $1 AND amount <> 0', [transferId])
  return Object.fromEntries(rows.map((b) =>
    [`${b.broker} ${b.account} ${b.asset}`, b.account === 'customer' ? -b.amount : b.amount]))
}

/** What the books must say after a correct transfer: Harbour owes the customer everything. */
export async function expectMoved(pool: Pool, transferId: number, extraCash = 0n) {
  const balances = await balanceMap(pool, transferId)
  const customers = Object.entries(balances).filter(([key]) => key.includes('customer'))
  expect(Object.fromEntries(customers)).toEqual({
    'harbour customer CAD': 125_000n + extraCash,
    'harbour customer ALDR': 1_500_000n,
    'harbour customer BRCH': 455_000n,
  })
  for (const asset of ['CAD', 'ALDR', 'BRCH']) {
    expect((balances[`northgate clearing ${asset}`] ?? 0n) + (balances[`harbour clearing ${asset}`] ?? 0n)).toBe(0n)
  }
}

/** Approves a break with as many people as it needs. */
export async function approveFully(pool: Pool, breakId: number, network?: Network) {
  const first = await approveBreak(pool, breakId, 'Priya', network)
  if (first.outcome === 'first_approval') return approveBreak(pool, breakId, 'Tom', network)
  return first
}

/** Serves the app on a free port. `as` makes a client with its own cookie, signed in as that person. */
export async function serve(visits: Visits, options?: Parameters<typeof createApp>[1]) {
  const server = createApp(visits, options).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
  const client = () => {
    let cookie = ''
    const send = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(base + path, { ...init, headers: { ...init.headers, cookie } })
      const set = res.headers.get('set-cookie')
      if (set) cookie = set.split(';')[0]!
      return { status: res.status, body: await res.json(), setCookie: set }
    }
    return {
      get: (path: string) => send(path),
      post: (path: string, body: unknown, headers: Record<string, string> = {}) => send(path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      }),
      send,
    }
  }
  return {
    base, client,
    async as(person: string, transfer?: number) {
      const c = client()
      expect((await c.post('/session', { as: person, transfer })).status).toBe(200)
      return c
    },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }),
  }
}
