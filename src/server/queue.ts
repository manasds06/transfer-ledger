import { formatAmount } from '../assets.ts'
import { inTx, type Pool, type Tx } from '../db.ts'
import { deadlineFor, type Clock, type Deadline } from '../transfer/deadlines.ts'
import type { State } from '../transfer/stateMachine.ts'

/** What has to happen next, or null if nobody needs to do anything. */
export type Need = 'approval' | 'second_approval' | 'investigation'

export const SHOWS = ['waiting', 'moving', 'customer', 'finished', 'all'] as const
export type Show = (typeof SHOWS)[number]

export type QueueRow = {
  id: number
  customer: string
  state: State
  breaks: { title: string; value: string | null; detectedAt: string; signedBy: string[] }[]
  value: string | null // money out of place across its breaks
  need: Need | null
  deadline: (Omit<Deadline, 'due'> & { due: string }) | null
}

export type Queue = {
  rows: QueueRow[] // one page
  page: number
  pageSize: number
  counts: Record<Show, number>                             // of those that match the search
  totals: { waiting: number; value: string; late: number } // of everything
}

export type QueueRequest = { show?: Show; page?: number; find?: string }

type BreakRow = {
  title: string; value: string | null; detectedAt: string; status: string
  hasFix: boolean; signedBy: string[]
}

const PAGE_SIZE = 50
const dollars = (cents: bigint) => `$${formatAmount(cents, 'CAD')}`

/** A break nobody can approve comes first, then one that is half approved. */
function needOf(breaks: BreakRow[]): Need | null {
  if (breaks.length === 0) return null
  if (breaks.some((b) => b.status === 'rejected' || !b.hasFix)) return 'investigation'
  return breaks.some((b) => b.signedBy.length > 0) ? 'second_approval' : 'approval'
}

/* Postgres does the counting, sorting and paging, so nothing is left out however many there are. */

const LIVE = `live AS (
  SELECT transfer_id, sum(value_cents) AS cents FROM breaks WHERE status IN ('open', 'rejected') GROUP BY transfer_id)`
const LATE = '(t.settled_at IS NULL AND t.due_at < t.sim_now)'
const FINISHED = `t.state IN ('COMPLETED', 'CANCELLED')`

const LISTS: Record<Show, { where: string; order: string }> = {
  // Late ones first, then the most money.
  waiting: { where: 'live.transfer_id IS NOT NULL', order: `${LATE} IS TRUE DESC, coalesce(live.cents, 0) DESC, t.id DESC` },
  moving: { where: `live.transfer_id IS NULL AND NOT ${FINISHED} AND t.state <> 'AWAITING_CUSTOMER'`, order: 't.due_at, t.id' },
  customer: { where: `live.transfer_id IS NULL AND t.state = 'AWAITING_CUSTOMER'`, order: 't.id DESC' },
  finished: { where: `live.transfer_id IS NULL AND ${FINISHED}`, order: 't.id DESC' },
  all: { where: 'true', order: 't.id DESC' },
}

/** A transfer number, or the start of a customer's name. */
function search(find: string): { sql: string; value: string }[] {
  if (find === '') return []
  if (/^\d{1,9}$/.test(find)) return [{ sql: 't.id = $1::int', value: find }]
  return [{ sql: 'lower(t.customer_name) LIKE $1', value: `${find.toLowerCase().replace(/[\\%_]/g, '\\$&')}%` }]
}

export async function readQueue(pool: Pool, { show = 'waiting', page = 1, find = '' }: QueueRequest = {}): Promise<Queue> {
  return inTx(pool, async (tx) => {
    // One snapshot, so the counts and the rows belong together.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const [match] = search(find.trim())
    const matches = match?.sql ?? 'true'
    const values = match ? [match.value] : []

    const { rows: [counts] } = await tx.query<Record<Show, number>>(
      `WITH ${LIVE} SELECT ${SHOWS.map((s) => `count(*) FILTER (WHERE ${LISTS[s].where})::int AS "${s}"`).join(', ')}
       FROM transfers t LEFT JOIN live ON live.transfer_id = t.id WHERE ${matches}`, values)
    const { rows: [totals] } = await tx.query<{ waiting: number; cents: string; late: number }>(
      `WITH ${LIVE} SELECT (SELECT count(*)::int FROM live) AS waiting,
         (SELECT coalesce(sum(cents), 0)::text FROM live) AS cents,
         (SELECT count(*)::int FROM transfers t WHERE NOT ${FINISHED} AND ${LATE}) AS late`)
    const { rows: found } = await tx.query<{ id: number }>(
      `WITH ${LIVE} SELECT t.id FROM transfers t LEFT JOIN live ON live.transfer_id = t.id
       WHERE ${matches} AND ${LISTS[show].where} ORDER BY ${LISTS[show].order}
       LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, values)

    return {
      rows: await readRows(tx, found.map((row) => row.id)), page, pageSize: PAGE_SIZE, counts: counts!,
      totals: { waiting: totals!.waiting, value: dollars(BigInt(totals!.cents)), late: totals!.late },
    }
  })
}

/** What the screen shows about these transfers, in the same order. */
async function readRows(tx: Tx, ids: number[]): Promise<QueueRow[]> {
  const { rows } = await tx.query<Clock & { id: number; customer: string; breaks: BreakRow[] }>(
    `SELECT t.id, t.customer_name AS customer, t.state, t.sim_now, t.due_at, t.settled_at,
       coalesce((SELECT json_agg(json_build_object(
            'title', b.explanation->>'title', 'value', b.value_cents::text, 'detectedAt', b.detected_at,
            'status', b.status, 'hasFix', b.fix IS NOT NULL,
            'signedBy', ARRAY(SELECT signed_by FROM signoffs s WHERE s.break_id = b.id AND s.round = b.round)
          ) ORDER BY b.value_cents DESC NULLS LAST, b.id)
          FROM breaks b WHERE b.transfer_id = t.id AND b.status IN ('open', 'rejected')), '[]') AS breaks
     FROM transfers t WHERE t.id = ANY ($1) ORDER BY array_position($1::int[], t.id)`, [ids])
  return rows.map((row) => {
    const cents = row.breaks.reduce((sum, b) => sum + BigInt(b.value ?? 0), 0n)
    const deadline = deadlineFor(row)
    return {
      id: row.id, customer: row.customer, state: row.state, need: needOf(row.breaks),
      value: cents > 0n ? dollars(cents) : null,
      deadline: deadline && { ...deadline, due: deadline.due.toISOString() },
      breaks: row.breaks.map((b) => ({
        title: b.title, detectedAt: b.detectedAt, signedBy: b.signedBy,
        value: b.value === null ? null : dollars(BigInt(b.value)),
      })),
    }
  })
}
