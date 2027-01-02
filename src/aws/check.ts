import { copyDatabase, dropDatabase, listDatabases, openPool, type Pool } from '../db.ts'
import { createBusyWeek } from '../demo.ts'
import { sandboxVisits } from '../server/visits.ts'

/*
 * Does the database on AWS allow what the demo needs? Mainly: a private copy of it for each visitor.
 * It uses the app's own code, under names of its own, and removes everything it made.
 *   npm run aws:check
 */

const PREFIX = 'check'

async function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now()
  const result = await work()
  console.log(`${((performance.now() - start) / 1000).toFixed(1).padStart(6)} s  ${what}`)
  return result
}

async function removeAll() {
  for (const name of await listDatabases()) if (name.startsWith(`${PREFIX}_`)) await dropDatabase(name)
}

const count = async (pool: Pool) => (await pool.query('SELECT count(*)::int AS n FROM transfers')).rows[0].n as number

function expect(ok: boolean, what: string) {
  if (!ok) throw new Error(`Failed: ${what}`)
  console.log(`      ok  ${what}`)
}

await timed('connect, waking the database if it was asleep', listDatabases)
await removeAll()
try {
  const visits = await timed('prepare the original, with its transfers', () =>
    sandboxVisits({ prefix: PREFIX, prepare: async (pool) => { await createBusyWeek(pool) }, most: 5 }))
  try {
    const token = await timed('make the first visitor a copy', visits.start)
    const others = await timed('make three more at once', () => Promise.all([visits.start(), visits.start(), visits.start()]))
    const mine = (await visits.find(token))!.pool
    const theirs = (await visits.find(others[0]!))!.pool
    const before = await count(theirs)
    expect(before > 0 && await count(mine) === before, `each copy has all ${before} transfers`)

    const refused = async (sql: string) => mine.query(sql).then(() => false, () => true)
    expect(await refused(`UPDATE entries SET memo = 'changed'`), 'a copy still refuses to edit an entry')
    expect(await refused('DELETE FROM entries'), 'a copy still refuses to delete an entry')
    await createBusyWeek(mine)
    expect(await count(mine) > before && await count(theirs) === before, 'changes in one copy do not show in another')
  } finally {
    await visits.close()
  }
  await timed('copy a copy directly', async () => {
    const [copy] = (await listDatabases()).filter((name) => name.startsWith(`${PREFIX}_copy`))
    await copyDatabase(copy!, `${PREFIX}_again`)
    const pool = openPool(`${PREFIX}_again`)
    try { await count(pool) } finally { await pool.end() }
  })
} finally {
  await timed('remove everything again', removeAll)
}
console.log('Everything the demo needs works here.')
