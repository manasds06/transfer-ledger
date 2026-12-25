import type { Pool } from './db.ts'
import { createTransfer, type Holding } from './transfer/simulator.ts'

const CUSTOMERS = ['Maya Okafor', 'Daniel Cho', 'Elise Tremblay', 'Samir Haddad', 'Grace Whitlock']

const HOLDINGS: Holding[] = [
  { asset: 'CAD', amount: 341_862n },     // $3,418.62
  { asset: 'ALDR', amount: 1_200_000n },  // 120 shares
  { asset: 'ALDR', amount: 300_000n },    // 30 more, bought separately
  { asset: 'BRCH', amount: 455_000n },    // 45.5
  { asset: 'CEDR', amount: 2_000_000n },  // 200
]

export async function createDemoTransfer(pool: Pool): Promise<number> {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
  const startsAt = new Date()
  startsAt.setMinutes(0, 0, 0)
  return createTransfer(pool, { customer: CUSTOMERS[rows[0].n % CUSTOMERS.length]!, holdings: HOLDINGS, startsAt })
}
