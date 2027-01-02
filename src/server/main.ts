import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DATABASE_NAME, DATABASE_URL, listDatabases, openDatabase, withLock, type Pool } from '../db.ts'
import { createBusyWeek } from '../demo.ts'
import { createReworder } from '../recon/reword.ts'
import { createApp } from './app.ts'
import { sandboxVisits, sharedVisits, whenReady, type Visits } from './visits.ts'

/** Set by AWS Lambda: the address to listen on. */
const LAMBDA = process.env.AWS_LAMBDA_HTTP_ENDPOINT
const PORT = Number(LAMBDA?.split(':')[1] ?? process.env.PORT ?? 4310)
/** DEMO=on gives every visitor a private copy of the data. */
const DEMO = process.env.DEMO === 'on'
const HOST = LAMBDA?.split(':')[0] ?? process.env.HOST ?? '127.0.0.1' // the container sets 0.0.0.0; its port is only published locally

/** Postgres takes a few seconds to accept connections after `npm run db:up`. */
async function once<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (err) {
      if (attempt === 20) throw err
      if (attempt === 1) console.log('Waiting for Postgres. If this does not end, run: npm run db:up')
      await sleep(1000)
    }
  }
}

async function prepare(pool: Pool) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
  if (rows[0].n > 0) return
  console.log('Setting up two dozen made-up transfers')
  await createBusyWeek(pool)
}

const HOUR = 3_600_000
// Failing to tidy up must not stop the server. It is tried again next time.
const every = (ms: number, work: () => Promise<void>) =>
  setInterval(() => { work().catch((err: Error) => console.error('tidying up failed:', err.message)) }, ms)

if (DEMO && new URL(DATABASE_URL).hostname.includes('-pooler')) {
  throw new Error('Use the direct database address, without -pooler: a pooler stays connected, and Postgres cannot copy a database in use')
}

async function openVisits(): Promise<Visits> {
  await once(listDatabases)
  if (!DEMO) {
    const pool = await openDatabase(DATABASE_NAME)
    await withLock(pool, 2, () => prepare(pool)) // another server may be starting too
    const visits = await sharedVisits(`${DATABASE_NAME}_visits`, pool)
    every(24 * HOUR, visits.cleanUp)
    return visits
  }
  const visits = await sandboxVisits({ prefix: 'demo', prepare, most: Number(process.env.DEMO_COPIES ?? 40) })
  if (LAMBDA) return visits // a timer would keep the database awake, so visitors set this work off instead
  every(HOUR / 6, visits.cleanUp)
  every(HOUR, visits.refreshIfOld)
  return visits
}

const webFolder = fileURLToPath(new URL('../../dist', import.meta.url))
if (!existsSync(webFolder)) console.log('The screen is not built yet. Run: npm run build')
const reword = process.env.AI_WORDING === 'on' ? createReworder() : undefined
const demo = DEMO ? { copiesPerHour: 10, requestsPerMinute: 240, proxies: Number(process.env.PROXIES ?? 1) } : undefined
// Listen first: preparing the data can take half a minute, and some hosts give up on a server that is silent for 10 seconds.
const visits = whenReady(openVisits)
createApp(visits, { webFolder, reword, demo }).listen(PORT, HOST, (err) => {
  if (err) throw err
  console.log(`Transfer Ledger is at http://localhost:${PORT}${DEMO ? ', as a public demo' : ''}${reword ? ', with AI wording on' : ''}`)
})

// On Lambda the database sleeps until somebody opens the page, because every hour it is awake costs money.
if (!LAMBDA) {
  visits.ready().then(
    () => console.log('The data is ready'),
    (err: Error) => {
      console.error('The data could not be prepared:', err)
      process.exit(1)
    },
  )
}
