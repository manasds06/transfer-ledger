import type { Pool } from './db.ts'
import { reconcileTransfer } from './recon/reconcile.ts'
import { advanceTo, nextArrival, steadyNetwork, type Network } from './transfer/simulator.ts'
import { addHours, NotFound } from './transfer/transfers.ts'

async function readClock(pool: Pool, transferId: number): Promise<{ state: string; now: Date }> {
  const { rows } = await pool.query('SELECT state, sim_now AS now FROM transfers WHERE id = $1', [transferId])
  if (!rows[0]) throw new NotFound(`There is no transfer ${transferId}`)
  return rows[0]
}

/** Lets simulated time pass, then reconciles, as a firm would on a schedule. */
export async function passTime(pool: Pool, transferId: number, hours: number, network?: Network) {
  const { now } = await readClock(pool, transferId)
  await advanceTo(pool, transferId, addHours(now, hours), network)
  await reconcileTransfer(pool, transferId)
}

/** Jumps to the next message, or by a day if none is on its way. */
export async function nextMessage(pool: Pool, transferId: number, network = steadyNetwork) {
  const { now } = await readClock(pool, transferId)
  await advanceTo(pool, transferId, (await nextArrival(pool, transferId)) ?? addHours(now, 24), network)
  await reconcileTransfer(pool, transferId)
}

/** Runs until a person is needed or there is nothing left to happen. */
export async function runUntilAttention(pool: Pool, transferId: number, network?: Network) {
  const unsolvedBreaks = async (): Promise<number[]> => (await pool.query(
    `SELECT id FROM breaks WHERE transfer_id = $1 AND status IN ('open', 'rejected')`, [transferId]))
    .rows.map((row) => row.id)

  const before = new Set(await unsolvedBreaks())
  for (let step = 0; step < 60; step++) {
    await passTime(pool, transferId, 6, network)
    const unsolved = await unsolvedBreaks()
    if (unsolved.some((id) => !before.has(id))) return
    const { state } = await readClock(pool, transferId)
    if (state === 'AWAITING_CUSTOMER') return
    const waitingForPerson = unsolved.length > 0
    if ((state === 'COMPLETED' || state === 'CANCELLED' || waitingForPerson) && !(await nextArrival(pool, transferId))) return
  }
}
