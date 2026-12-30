import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openDatabase, type Pool } from '../db.ts'
import { createBusyWeek } from '../demo.ts'
import { createReworder } from '../recon/reword.ts'
import { createApp } from './app.ts'

const PORT = Number(process.env.PORT ?? 4310)
const HOST = process.env.HOST ?? '127.0.0.1' // the container sets 0.0.0.0; its port is only published locally

/** Postgres takes a few seconds to accept connections after `npm run db:up`. */
async function connect(): Promise<Pool> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await openDatabase('transfer_ledger')
    } catch (err) {
      if (attempt === 20) throw err
      if (attempt === 1) console.log('Waiting for Postgres. If this does not end, run: npm run db:up')
      await sleep(1000)
    }
  }
}

const pool = await connect()
const { rows: [found] } = await pool.query('SELECT count(*)::int AS transfers FROM transfers')
if (found.transfers === 0) {
  console.log('Setting up two dozen made-up transfers')
  await createBusyWeek(pool)
}

const webFolder = fileURLToPath(new URL('../../dist', import.meta.url))
if (!existsSync(webFolder)) console.log('The screen is not built yet. Run: npm run build')
const reword = process.env.AI_WORDING === 'on' ? createReworder() : undefined
createApp(pool, { webFolder, reword }).listen(PORT, HOST, (err) => {
  if (err) throw err
  console.log(`Transfer Ledger is at http://localhost:${PORT}${reword ? ', with AI wording on' : ''}`)
})
