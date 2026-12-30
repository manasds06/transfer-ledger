import { DATABASE_NAME, openDatabase } from './db.ts'

/* npm run verify: recomputes every transfer's record chain. Exits with 1 if anything was altered. */

const pool = await openDatabase(DATABASE_NAME)
const { rows } = await pool.query<{ id: number; links: number; problem: string | null; head: string | null }>(
  'SELECT t.id, v.* FROM transfers t, verify_chain(t.id) v ORDER BY t.id')
await pool.end()

const altered = rows.filter((row) => row.problem)
for (const row of altered) console.log(`Transfer ${row.id}: ${row.problem}`)
const links = rows.reduce((sum, row) => sum + row.links, 0)
console.log(altered.length === 0
  ? `${links} records in ${rows.length} transfers, none altered`
  : `${altered.length} of ${rows.length} transfers have altered records`)
process.exitCode = altered.length === 0 ? 0 : 1
