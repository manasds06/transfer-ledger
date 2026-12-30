import { writeFileSync } from 'node:fs'
import { dropDatabase, openDatabase, type Pool } from '../db.ts'
import { approveBreak } from '../recon/reconcile.ts'
import { saleValue } from '../assets.ts'
import { passTime } from '../service.ts'
import { answerForCustomer } from '../transfer/decisions.ts'
import { createTransfer, nextArrival } from '../transfer/simulator.ts'
import { makeScenario, type Group, type Scenario } from './scenario.ts'
import { score, type Label, type Score } from './score.ts'

/*
 * npm run eval                    every scenario, and rewrites docs/evaluation.md
 * npm run eval -- --seed 512      one scenario, in detail
 */
const PLAN: Record<Group, number> = { clean: 300, single: 500, combined: 400, snag: 300 }
const AT_ONCE = 16
const DATABASE = 'transfer_ledger_eval'

type Result = Score & {
  scenario: Scenario
  faults: Label[]
  breaks: Label[]
  notApplied: number  // a fault with nothing to act on, for example a second one on the same delivery
  restored: boolean
}

const allScenarios = (Object.keys(PLAN) as Group[])
  .flatMap((group) => Array<Group>(PLAN[group]).fill(group))
  .map((group, i) => makeScenario(i + 1, group))

/** Plays a scenario through the real code, approving every proposed fix as it appears. */
async function runScenario(pool: Pool, scenario: Scenario): Promise<Result> {
  const { holdings, faults, network, accountType, answer } = scenario
  const id = await createTransfer(pool,
    { customer: `Seed ${scenario.seed}`, holdings, faults, accountType, startsAt: new Date('2026-03-02T14:00:00Z') }, network)

  for (let halfDays = 0; halfDays < 80; halfDays++) {
    await passTime(pool, id, 12, network)
    const open = await pool.query(
      `SELECT id FROM breaks WHERE transfer_id = $1 AND status = 'open' ORDER BY id`, [id])
    for (const row of open.rows) {
      const first = await approveBreak(pool, row.id, 'Evaluation', network)
      if (first.outcome === 'first_approval') await approveBreak(pool, row.id, 'Second evaluator', network)
    }
    const { rows } = await pool.query('SELECT state FROM transfers WHERE id = $1', [id])
    if (rows[0].state === 'AWAITING_CUSTOMER') await answerForCustomer(pool, id, answer!, network)
    if (['COMPLETED', 'CANCELLED'].includes(rows[0].state) && !(await nextArrival(pool, id))) break
  }

  const applied = await pool.query<Label & { status: string }>(
    'SELECT type, asset, status FROM faults WHERE transfer_id = $1 ORDER BY id', [id])
  const truth = applied.rows.filter((f) => f.status === 'applied').map(({ type, asset }) => ({ type, asset }))
  const raised = await pool.query<Label>(
    'SELECT type, asset FROM breaks WHERE transfer_id = $1 ORDER BY id', [id])
  return {
    scenario, faults: truth, breaks: raised.rows, notApplied: applied.rows.length - truth.length,
    restored: await booksAreRight(pool, id, scenario), ...score(truth, raised.rows),
  }
}

/** Checks the final books against the scenario itself, not against the detector's opinion. */
async function booksAreRight(pool: Pool, id: number, { holdings, faults, answer }: Scenario): Promise<boolean> {
  const expected: Record<'northgate' | 'harbour', Map<string, bigint>> = { northgate: new Map(), harbour: new Map() }
  const add = (firm: 'northgate' | 'harbour', asset: string, amount: bigint) =>
    expected[firm].set(asset, (expected[firm].get(asset) ?? 0n) + amount)
  for (const { asset, amount } of holdings) {
    const choice = answer === 'cancel' ? 'leave' : answer?.[asset]
    if (choice === 'sell') add('harbour', 'CAD', saleValue(amount, asset))
    else add(choice === 'leave' ? 'northgate' : 'harbour', asset, amount)
  }
  // A cancelled move never reaches the point where a late dividend is paid.
  if (answer !== 'cancel') for (const f of faults) if (f.type === 'LATE_DIVIDEND') add('harbour', 'CAD', BigInt(f.amount))

  const { rows } = await pool.query<{ asset: string; harbour: bigint; northgate: bigint; clearing: bigint }>(
    `SELECT asset,
       coalesce(-sum(amount) FILTER (WHERE broker = 'harbour' AND account = 'customer'), 0)::bigint AS harbour,
       coalesce(-sum(amount) FILTER (WHERE broker = 'northgate' AND account = 'customer'), 0)::bigint AS northgate,
       coalesce(sum(amount) FILTER (WHERE account = 'clearing'), 0)::bigint AS clearing
     FROM balances WHERE transfer_id = $1 GROUP BY asset`, [id])
  const { rows: [transfer] } = await pool.query('SELECT state FROM transfers WHERE id = $1', [id])
  const listed = new Set(rows.map((r) => r.asset))
  return transfer.state === (answer === 'cancel' ? 'CANCELLED' : 'COMPLETED')
    && holdings.every((h) => listed.has(h.asset))
    && rows.every((r) => r.harbour === (expected.harbour.get(r.asset) ?? 0n)
      && r.northgate === (expected.northgate.get(r.asset) ?? 0n) && r.clearing === 0n)
}

const percent = (part: number, whole: number) =>
  whole === 0 ? 'n/a' : `${((100 * part) / whole).toFixed(1)}% (${part} of ${whole})`
const show = (l: Label) => (l.asset ? `${l.type} ${l.asset}` : l.type)
const sum = (results: Result[], count: (r: Result) => number) => results.reduce((n, r) => n + count(r), 0)

function report(results: Result[]): string {
  const faults = sum(results, (r) => r.faults.length)
  const correct = sum(results, (r) => r.correct.length)
  const misclassified = sum(results, (r) => r.misclassified.length)
  const breaks = sum(results, (r) => r.breaks.length)
  const clean = results.filter((r) => r.faults.length === 0)
  const notApplied = sum(results, (r) => r.notApplied)

  const groupRow = (group: Group) => {
    const rs = results.filter((r) => r.scenario.group === group)
    const n = sum(rs, (r) => r.faults.length)
    const right = sum(rs, (r) => r.correct.length)
    return `| ${group} | ${rs.length} | ${n} | ${percent(right + sum(rs, (r) => r.misclassified.length), n)} | ${percent(right, n)} | ${sum(rs, (r) => r.falseAlarms.length)} | ${percent(rs.filter((r) => r.restored).length, rs.length)} |`
  }
  const typeRow = (type: string) => {
    const is = (l: Label) => l.type === type
    const n = sum(results, (r) => r.faults.filter(is).length)
    return `| ${type} | ${n} | ${sum(results, (r) => r.correct.filter(is).length)} | ${sum(results, (r) => r.misclassified.filter((m) => is(m.fault)).length)} | ${sum(results, (r) => r.missed.filter(is).length)} | ${sum(results, (r) => r.falseAlarms.filter(is).length)} |`
  }
  const tally = (lines: string[]) => Object.entries(Object.groupBy(lines, (l) => l))
    .sort((a, b) => b[1]!.length - a[1]!.length).map(([line, all]) => `| ${line} | ${all!.length} |`)
  const seeds = (rs: Result[]) => rs.map((r) => r.scenario.seed).slice(0, 12).join(', ') || 'none'

  return `# Evaluation results

Written by \`npm run eval\`. ${results.length} seeded scenarios, each played through the real code and a real Postgres database, approving every proposed fix. In the snag group something cannot move, so the customer sells it, leaves it behind or cancels; those transfers have no fault, one or two.

| Measure | Result |
|---|---|
| Faults noticed | ${percent(correct + misclassified, faults)} |
| Faults given the right cause | ${percent(correct, faults)} |
| Breaks raised that match no fault | ${percent(breaks - correct - misclassified, breaks)} |
| Fault-free transfers with a false alarm | ${percent(clean.filter((r) => r.breaks.length > 0).length, clean.length)} |
| Final books exactly right after approvals | ${percent(results.filter((r) => r.restored).length, results.length)} |

${notApplied > 0 ? `${notApplied} further faults had nothing left to act on, so they are not counted.\n\n` : ''}| Group | Scenarios | Faults | Noticed | Right cause | False alarms | Books right |
|---|---|---|---|---|---|---|
${(Object.keys(PLAN) as Group[]).map(groupRow).join('\n')}

## By fault type

| Type | Faults | Right cause | Wrong cause | Missed | False alarms of this type |
|---|---|---|---|---|---|
${['MISSING_POSITION', 'DUPLICATE_MESSAGE', 'WRONG_QUANTITY', 'LATE_DIVIDEND', 'STUCK_TRANSFER', 'UNEXPLAINED'].map(typeRow).join('\n')}

## Wrong causes

| Fault | Reported as | Count |
|---|---|---|
${tally(results.flatMap((r) => r.misclassified.map((m) => `${m.fault.type} | ${m.as.type}`))).join('\n')}

## What the misses are

- **Two faults that cancel out.** A delivery is lost and the sender's retry gets through, or one of two equal lots is lost and the other repeated. The books agree, so there is nothing to find. The fault still counts as missed.
- **Quantities that look like something else.** Lots are matched by quantity. If 50 shares become 5 and the account also has a real lot of 5, the books look exactly like one lot repeated and one lost. If a garbled delivery is also retried, it shows up as an extra lot of unknown cause. The fix is still right, but the stated cause is not.
- **Slow messages.** By design, 1 message in 100 takes longer than the 24 hours the detector allows. It is reported as missing, then as a duplicate when it arrives after the correction. This causes most of the false alarms, so that rate depends on the delays assumed here.

Approving everything always led to correct books here, partly because Northgate's own ledger is never wrong in this simulation.

## Seeds to look at

Replay one with \`npm run eval -- --seed N\`.

| Kind | First seeds |
|---|---|
| Missed fault | ${seeds(results.filter((r) => r.missed.length))} |
| Wrong cause | ${seeds(results.filter((r) => r.misclassified.length))} |
| False alarm on a clean transfer | ${seeds(clean.filter((r) => r.breaks.length))} |
| Books still wrong | ${seeds(results.filter((r) => !r.restored))} |
`
}

const seedArg = process.argv.indexOf('--seed')
await dropDatabase(DATABASE) // always start empty; only this command uses this database
// The results are thrown away, so skip waiting for the disk at each commit.
const pool = await openDatabase(DATABASE, { max: AT_ONCE, options: '-c synchronous_commit=off' })
try {
  if (seedArg > 0) {
    const scenario = allScenarios[Number(process.argv[seedArg + 1]) - 1]
    if (!scenario) throw new Error(`Seeds run from 1 to ${allScenarios.length}`)
    const r = await runScenario(pool, scenario)
    console.log(`Seed ${scenario.seed} (${scenario.group})`)
    console.log('Holdings:', scenario.holdings.map((h) => `${h.asset} ${h.amount}`).join(', '))
    console.log('Asked for:', JSON.stringify(scenario.faults))
    console.log('Injected:', r.faults.map(show).join(', ') || 'nothing')
    console.log('Reported:', r.breaks.map(show).join(', ') || 'nothing')
    console.log('Books right:', r.restored)
  } else {
    const started = performance.now()
    const results: Result[] = []
    const queue = [...allScenarios]
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let s = queue.shift(); s; s = queue.shift()) results.push(await runScenario(pool, s))
    }))
    results.sort((a, b) => a.scenario.seed - b.scenario.seed)
    const text = report(results)
    writeFileSync(new URL('../../docs/evaluation.md', import.meta.url), text)
    console.log(text)
    console.log(`Finished in ${Math.round((performance.now() - started) / 1000)} s`)
  }
} finally {
  await pool.end()
}
