import { parseArgs } from 'node:util'
import { dropDatabase, inTx, openDatabase, type Pool } from '../db.ts'
import { reconcileAll } from '../recon/batch.ts'
import { reconcileTransfer } from '../recon/reconcile.ts'
import { readQueue, type QueueRequest } from '../server/queue.ts'
import { viewTransfer } from '../server/view.ts'
import { generate } from './generate.ts'

/*
 * npm run scale                          makes 3,000 transfers and times the slow parts, in about a minute
 * npm run scale -- --transfers 100000    the same with more
 * npm run scale -- --reuse               times them again without making new ones
 */
const DATABASE = 'transfer_ledger_scale'
const { values } = parseArgs({ options: { transfers: { type: 'string', default: '3000' }, reuse: { type: 'boolean', default: false } } })
const count = Number(values.transfers)
if (!Number.isInteger(count) || count < 100) throw new Error('--transfers must be a whole number of at least 100')

const seconds = (since: number) => (performance.now() - since) / 1000
const show = (label: string, text: string) => console.log(`${label.padEnd(44)} ${text}`)
const n = (value: number) => Math.round(value).toLocaleString('en-CA')

/** Runs `work` `times` over, a few at once, and reports how long each took. */
async function time(label: string, times: number, atOnce: number, work: (i: number) => Promise<unknown>) {
  const took: number[] = []
  let next = 0
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < times) {
      const i = next++
      const started = performance.now()
      await work(i)
      took.push(performance.now() - started)
    }
  }))
  took.sort((a, b) => a - b)
  const at = (share: number) => took[Math.min(took.length - 1, Math.floor(took.length * share))]!.toFixed(0)
  show(label, `half under ${at(0.5)} ms, 95% under ${at(0.95)} ms`)
}

if (!values.reuse) {
  await dropDatabase(DATABASE)
  // Making the data does not need to survive a power cut. Everything timed below uses the normal setting.
  const maker = await openDatabase(DATABASE, { max: 12, options: '-c synchronous_commit=off' })
  const started = performance.now()
  await generate(maker, count, 12)
  await maker.query('VACUUM ANALYZE')
  show('Making the data', `${n(count)} transfers in ${n(seconds(started))} s`)
  await maker.end()
}

const pool: Pool = await openDatabase(DATABASE)
const { rows: [size] } = await pool.query(
  `SELECT (SELECT count(*)::int FROM transfers) AS transfers, (SELECT count(*)::int FROM entries) AS entries,
     (SELECT count(*)::int FROM record_chain) AS records, pg_size_pretty(pg_database_size(current_database())) AS disk`)
show('Size', `${n(size.transfers)} transfers, ${n(size.entries)} ledger entries, ${n(size.records)} chained records, ${size.disk}`)

const { counts, totals } = await readQueue(pool)
show('Queue', `${n(counts.waiting)} need a person, ${totals.value} out of place, ${n(totals.late)} late`)

const queue = (label: string, request: (i: number) => QueueRequest) => time(label, 100, 4, (i) => readQueue(pool, request(i)))
await queue('Queue, first page', () => ({}))
await queue('Queue, last page of finished', () => ({ show: 'finished', page: Math.max(1, Math.ceil(counts.finished / 50)) }))
await queue('Queue, search by name', (i) => ({ show: 'all', find: ['maya a', 'owen', 'grace c. b', 'theo'][i % 4]! }))
await time('Open one transfer', 200, 4, (i) => viewTransfer(pool, 1 + (i * 7919) % size.transfers))

const sample = Math.min(500, size.transfers)
const single = performance.now()
for (let i = 0; i < sample; i++) await reconcileTransfer(pool, 1 + (i * 7919) % size.transfers)
show('Checking books one at a time', `${n(sample / seconds(single))} a second`)

const nightly = performance.now()
const first = await reconcileAll(pool)
const took = seconds(nightly)
show('Checking all books, in batches', `${n(first.checked)} in ${took.toFixed(1)} s, ${n(first.checked / took)} a second`)
show('', `${n(first.changed)} brought up to date, ${first.failed.length} failed`)
const again = performance.now()
const second = await reconcileAll(pool)
show('The same again, with nothing new', `${seconds(again).toFixed(1)} s, ${n(second.changed)} changed`)

const { rows: [books] } = await inTx(pool, (tx) => tx.query(
  `SELECT count(*)::int AS wrong FROM (SELECT asset, broker FROM postings GROUP BY asset, broker HAVING sum(amount) <> 0) x`))
show('Every book balances', books.wrong === 0 ? 'yes' : `no, ${books.wrong} do not`)
await pool.end()
process.exitCode = first.failed.length + second.changed + books.wrong === 0 ? 0 : 1
