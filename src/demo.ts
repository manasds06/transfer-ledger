import { ANALYSTS } from './analysts.ts'
import type { Pool } from './db.ts'
import { makeScenario } from './eval/scenario.ts'
import { approveBreak, reconcileTransfer } from './recon/reconcile.ts'
import { passTime } from './service.ts'
import { answerForCustomer } from './transfer/decisions.ts'
import type { AccountType } from './transfer/impediments.ts'
import { createTransfer, type Holding } from './transfer/simulator.ts'
import { addHours } from './transfer/transfers.ts'

const FIRST = ['Maya', 'Daniel', 'Elise', 'Samir', 'Grace', 'Owen', 'Leila', 'Marcus', 'Ines', 'Theo', 'Nadia', 'Felix']
const LAST = ['Okafor', 'Cho', 'Tremblay', 'Haddad', 'Whitlock', 'Bergeron', 'Rahimi', 'Lindqvist', 'Moreau', 'Kaur', 'Petrov']
export const nameFor = (n: number) => `${FIRST[n % FIRST.length]} ${LAST[n % LAST.length]}`

const HOLDINGS: Holding[] = [
  { asset: 'CAD', amount: 341_862n },     // $3,418.62
  { asset: 'ALDR', amount: 1_200_000n },  // 120 shares
  { asset: 'ALDR', amount: 300_000n },    // 30 more, bought separately
  { asset: 'BRCH', amount: 455_000n },    // 45.5
  { asset: 'CEDR', amount: 2_000_000n },  // 200
]

/** Two more that Harbour cannot take, so the customer has to choose. */
const SNAGS: Holding[] = [
  { asset: 'ELMF', amount: 1_500_000n },  // 150 units
  { asset: 'FIRG', amount: 200_000n },    // 20 units
]
const ACCOUNT_TYPES: AccountType[] = ['NON_REGISTERED', 'TFSA', 'RRSP']

function thisHour(): Date {
  const now = new Date()
  now.setMinutes(0, 0, 0)
  return now
}

const countTransfers = async (pool: Pool): Promise<number> =>
  (await pool.query('SELECT count(*)::int AS n FROM transfers')).rows[0].n

/** One transfer that has just been requested, with nothing wrong yet. */
export async function createDemoTransfer(pool: Pool, snag = false): Promise<number> {
  const n = await countTransfers(pool)
  return createTransfer(pool, {
    customer: nameFor(n), holdings: snag ? [...HOLDINGS, ...SNAGS] : HOLDINGS, startsAt: thisHour(),
    accountType: ACCOUNT_TYPES[n % ACCOUNT_TYPES.length]!,
  })
}

export const BUSY_WEEK_SIZE = 24

/**
 * Two dozen transfers requested over the past nine days, half of them with something wrong,
 * brought up to the present. In a quarter of them something cannot move, and the most recent of
 * those customers have not answered yet. Tom has approved the largest fix, which now waits for a second person.
 */
export async function createBusyWeek(pool: Pool) {
  const now = thisHour()
  const already = await countTransfers(pool)
  const createOne = async (i: number) => {
    const group = i % 4 === 3 ? 'snag' : i % 6 === 0 ? 'combined' : i % 2 === 0 ? 'single' : 'clean'
    const { holdings, faults, network, accountType, answer } = makeScenario(5_000 + already + i, group)
    const age = 6 + i * 9 // hours, so the newest are still on their way
    const id = await createTransfer(pool, {
      customer: nameFor(already + i), holdings, faults, accountType, startsAt: addHours(now, -age),
    }, network)
    for (let hours = age; hours > 0; hours -= 12) {
      await passTime(pool, id, Math.min(12, hours), network)
      const { rows } = await pool.query('SELECT state FROM transfers WHERE id = $1', [id])
      if (answer && i >= BUSY_WEEK_SIZE / 2 && rows[0].state === 'AWAITING_CUSTOMER') {
        await answerForCustomer(pool, id, answer, network)
      }
    }
    await reconcileTransfer(pool, id)
  }
  for (let i = 0; i < BUSY_WEEK_SIZE; i += 6) {
    await Promise.all(Array.from({ length: 6 }, (_, j) => createOne(i + j)))
  }
  const { rows: [largest] } = await pool.query(
    `SELECT id FROM breaks WHERE status = 'open' AND approvals_needed = 2 ORDER BY value_cents DESC NULLS LAST LIMIT 1`)
  if (largest) await approveBreak(pool, largest.id, ANALYSTS[1]!)
}
