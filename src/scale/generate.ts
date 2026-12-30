import type { Pool } from '../db.ts'
import { nameFor } from '../demo.ts'
import { makeScenario, seededRandom, type Group } from '../eval/scenario.ts'
import { approveBreak, reconcileTransfer } from '../recon/reconcile.ts'
import { answerForCustomer } from '../transfer/decisions.ts'
import { advanceTo, createTransfer } from '../transfer/simulator.ts'
import { addHours } from '../transfer/transfers.ts'

const DAY = 24
/** Out of every 100: still under way, with nobody having looked at any problem yet. The rest are finished. */
const UNDER_WAY = 5
/** Out of every 100: books that have changed since they were last checked, for the nightly run to find. */
const UNCHECKED = 2

/**
 * Plays transfer `n` through the same code as the app: messages, ledger entries, breaks and approvals.
 * Three in ten have a fault. Finished ones started up to 300 days ago.
 */
async function play(pool: Pool, n: number, now: Date) {
  const random = seededRandom(n)
  const kind = random.next()
  const group: Group = kind < 0.6 ? 'clean' : kind < 0.85 ? 'single' : kind < 0.9 ? 'combined' : 'snag'
  const { holdings, faults, network, accountType, answer } = makeScenario(1_000_000 + n, group)
  const underWay = n % 100 < UNDER_WAY
  const unchecked = n % 100 >= 100 - UNCHECKED
  const age = underWay ? random.int(2, 9 * DAY) : random.int(30 * DAY, 300 * DAY)
  const startsAt = addHours(now, -age)
  const name = nameFor(random.int(0, 131)).replace(' ', ` ${String.fromCharCode(65 + (n % 26))}. `)
  const id = await createTransfer(pool, { customer: name, holdings, faults, accountType, startsAt }, network)

  const state = async () => (await pool.query('SELECT state FROM transfers WHERE id = $1', [id])).rows[0].state
  if (underWay || unchecked) {
    await advanceTo(pool, id, underWay ? now : addHours(startsAt, 8 * DAY), network)
    if (!unchecked) await reconcileTransfer(pool, id)
    return
  }
  for (let day = 4; day <= 28; day += 4) {
    await advanceTo(pool, id, addHours(startsAt, day * DAY), network)
    await reconcileTransfer(pool, id)
    if (await state() === 'AWAITING_CUSTOMER') await answerForCustomer(pool, id, answer!, network)
    const { rows } = await pool.query(`SELECT id FROM breaks WHERE transfer_id = $1 AND status = 'open' ORDER BY id`, [id])
    for (const { id: breakId } of rows) {
      if ((await approveBreak(pool, breakId, 'Tom Alvarez', network)).outcome === 'first_approval') {
        await approveBreak(pool, breakId, 'Priya Nair', network)
      }
    }
    if (day >= 8 && ['COMPLETED', 'CANCELLED'].includes(await state())) return
  }
}

export async function generate(pool: Pool, count: number, atOnce: number) {
  const now = new Date()
  let next = 0
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < count) await play(pool, next++, now)
  }))
}
