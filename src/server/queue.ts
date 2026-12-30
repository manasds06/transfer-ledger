import { formatAmount } from '../assets.ts'
import type { Pool } from '../db.ts'
import { deadlineFor, type Deadline } from '../transfer/deadlines.ts'
import type { State } from '../transfer/stateMachine.ts'

/** What has to happen next, or null if nobody needs to do anything. */
export type Need = 'approval' | 'second_approval' | 'investigation'

export type QueueRow = {
  id: number
  customer: string
  state: State
  breaks: { title: string; value: string | null; detectedAt: string; signedBy: string[] }[]
  value: string | null // money out of place across its breaks
  need: Need | null
  deadline: Omit<Deadline, 'due'> & { due: string }
}

export type Queue = {
  rows: QueueRow[]
  totals: { waiting: number; value: string; late: number }
}

type BreakRow = {
  title: string; value: string | null; detectedAt: string; status: string; needed: number
  hasFix: boolean; signedBy: string[]
}

const dollars = (cents: bigint) => `$${formatAmount(cents, 'CAD')}`

/** A break nobody can approve comes first, then one that is half approved. */
function needOf(breaks: BreakRow[]): Need | null {
  if (breaks.length === 0) return null
  if (breaks.some((b) => b.status === 'rejected' || !b.hasFix)) return 'investigation'
  return breaks.some((b) => b.signedBy.length > 0) ? 'second_approval' : 'approval'
}

/** Every transfer, with those that need a person first: late ones, then the most money. */
export async function readQueue(pool: Pool): Promise<Queue> {
  const { rows } = await pool.query<{
    id: number; customer: string; state: State; now: Date
    reached: Partial<Record<State, string>>; breaks: BreakRow[]
  }>(
    `SELECT t.id, t.customer_name AS customer, t.state, t.sim_now AS now,
       (SELECT json_object_agg(detail, at) FROM (
          SELECT CASE action WHEN 'transfer_created' THEN 'REQUESTED' ELSE detail END AS detail, min(sim_at) AS at
          FROM audit_log WHERE transfer_id = t.id AND action IN ('transfer_created', 'state_changed')
          GROUP BY 1) first_times) AS reached,
       coalesce((SELECT json_agg(json_build_object(
            'title', b.explanation->>'title', 'value', b.value_cents::text, 'detectedAt', b.detected_at,
            'status', b.status, 'needed', b.approvals_needed, 'hasFix', b.fix IS NOT NULL,
            'signedBy', ARRAY(SELECT signed_by FROM signoffs s WHERE s.break_id = b.id AND s.round = b.round)
          ) ORDER BY b.value_cents DESC NULLS LAST, b.id)
          FROM breaks b WHERE b.transfer_id = t.id AND b.status IN ('open', 'rejected')), '[]') AS breaks
     FROM transfers t ORDER BY t.id DESC LIMIT 300`)

  const all = rows.map((row) => {
    const reached = Object.fromEntries(
      Object.entries(row.reached ?? {}).map(([state, at]) => [state, new Date(at)])) as Partial<Record<State, Date>>
    const cents = row.breaks.reduce((sum, b) => sum + BigInt(b.value ?? 0), 0n)
    return { row, cents, need: needOf(row.breaks), deadline: deadlineFor(reached, row.now) }
  })
  const isLate = (x: (typeof all)[number]) => x.deadline.status === 'late'
  all.sort((a, b) =>
    Number(b.need !== null) - Number(a.need !== null)
    || Number(isLate(b)) - Number(isLate(a))
    || (a.cents === b.cents ? b.row.id - a.row.id : a.cents < b.cents ? 1 : -1))

  return {
    rows: all.map(({ row, cents, need, deadline }) => ({
      id: row.id, customer: row.customer, state: row.state, need,
      value: cents > 0n ? dollars(cents) : null,
      deadline: { ...deadline, due: deadline.due.toISOString() },
      breaks: row.breaks.map((b) => ({
        title: b.title, detectedAt: b.detectedAt, signedBy: b.signedBy,
        value: b.value === null ? null : dollars(BigInt(b.value)),
      })),
    })),
    totals: {
      waiting: all.filter((x) => x.need).length,
      value: dollars(all.reduce((sum, x) => sum + x.cents, 0n)),
      late: all.filter(isLate).length,
    },
  }
}
