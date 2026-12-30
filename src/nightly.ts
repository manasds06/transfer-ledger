import { DATABASE_NAME, openDatabase } from './db.ts'
import { reconcileAll } from './recon/batch.ts'

/* npm run reconcile: checks every transfer's books. Exits with 1 if any could not be checked. */

const pool = await openDatabase(DATABASE_NAME)
const started = performance.now()
const { checked, changed, failed } = await reconcileAll(pool)
await pool.end()

for (const { id, error } of failed) console.log(`Transfer ${id} could not be checked: ${error}`)
console.log(`Checked ${checked} transfers in ${((performance.now() - started) / 1000).toFixed(1)} s and updated ${changed}`)
process.exitCode = failed.length === 0 ? 0 : 1
