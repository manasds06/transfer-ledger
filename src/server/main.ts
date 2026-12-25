import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openDatabase, type Pool } from '../db.ts'
import { createDemoTransfer } from '../demo.ts'
import { createReworder } from '../recon/reword.ts'
import { createApp } from './app.ts'
import { listTransfers } from './view.ts'

const PORT = Number(process.env.PORT ?? 4310)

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
if ((await listTransfers(pool)).length === 0) await createDemoTransfer(pool)

const webFolder = fileURLToPath(new URL('../../dist', import.meta.url))
if (!existsSync(webFolder)) console.log('The screen is not built yet. Run: npm run build')
const reword = process.env.AI_WORDING === 'on' ? createReworder() : undefined
createApp(pool, { webFolder, reword }).listen(PORT, '127.0.0.1', (err) => {
  if (err) throw err
  console.log(`Transfer Ledger is at http://localhost:${PORT}${reword ? ', with AI wording on' : ''}`)
})
