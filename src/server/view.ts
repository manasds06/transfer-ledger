import { ASSETS, formatAmount, type Asset } from '../assets.ts'
import type { AuditAction } from '../audit.ts'
import { inTx, type Pool } from '../db.ts'
import { getBalances, type Account, type Broker, type EntryKind } from '../ledger/ledger.ts'
import type { Explanation } from '../recon/explain.ts'
import type { Step } from '../recon/fix.ts'
import type { FaultType } from '../transfer/faults.ts'
import { STATES, type MessageType, type ProtocolMessage, type State } from '../transfer/stateMachine.ts'
import { NotFound } from '../transfer/transfers.ts'

/* What the screen shows. Amounts are already formatted text, so the browser does no arithmetic. */

export type BookRow = {
  asset: Asset
  name: string
  northgateHolds: string
  northgateSent: string
  harbourReceived: string
  harbourHolds: string
  status: 'not_sent' | 'in_transit' | 'match' | 'off'
  difference: string // sent minus received
}

export type BreakView = {
  id: number
  type: FaultType | 'UNEXPLAINED'
  status: 'open' | 'rejected' | 'fixed' | 'cleared'
  explanation: Explanation
  fix: null
    | { kind: 'post'; steps: (Omit<Step, 'amount'> & { amount: string })[] }
    | { kind: 'resend'; message: ProtocolMessage }
  detectedAt: string
  decision: { by: string; detail: string } | null
}

export type EntryView = {
  id: number
  broker: Broker
  kind: EntryKind
  memo: string
  occurredAt: string
  breakId: number | null
  postings: { account: Account; asset: Asset; debit: string; credit: string }[]
}

export type TransferView = {
  id: number
  customer: string
  state: State
  now: string
  reached: Partial<Record<State, string>>
  customerMessage: string
  books: BookRow[]
  breaks: BreakView[]
  entries: EntryView[]
  activity: { id: number; actor: string; action: AuditAction; detail: string; at: string }[]
  records: { links: number; problem: string | null; head: string | null } // see db/migrations/003
  simulation: {
    next: { type: MessageType; at: string } | null
    faults: { id: number; type: FaultType; status: 'waiting' | 'applied' }[]
    deliveriesSent: boolean
  }
}

export type TransferSummary = { id: number; customer: string; state: State; unsolved: number }

export async function listTransfers(pool: Pool): Promise<TransferSummary[]> {
  const { rows } = await pool.query(
    `SELECT id, customer_name AS customer, state,
       (SELECT count(*)::int FROM breaks b WHERE b.transfer_id = t.id AND b.status IN ('open', 'rejected')) AS "unsolved"
     FROM transfers t ORDER BY id DESC LIMIT 100`)
  return rows
}

export async function viewTransfer(pool: Pool, id: number): Promise<TransferView> {
  return inTx(pool, async (tx) => {
    // One snapshot, so the balances, breaks and entries on screen belong together.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const { rows: [transfer] } = await tx.query(
      'SELECT customer_name, state, sim_now, created_at FROM transfers WHERE id = $1', [id])
    if (!transfer) throw new NotFound(`There is no transfer ${id}`)
    const state: State = transfer.state

    const breaks = await tx.query(
      `SELECT b.id, b.type, b.asset, b.status, b.explanation, b.fix, b.detected_at AS "detectedAt",
         (SELECT json_build_object('by', a.actor, 'detail', a.detail) FROM audit_log a
          WHERE a.break_id = b.id AND a.action IN ('break_approved', 'break_rejected')
          ORDER BY a.id DESC LIMIT 1) AS decision
       FROM breaks b WHERE b.transfer_id = $1
       ORDER BY array_position(ARRAY['open', 'rejected', 'fixed', 'cleared'], b.status), b.id`, [id])
    const activity = await tx.query(
      `SELECT id, actor, action, detail, sim_at AS at FROM audit_log WHERE transfer_id = $1 ORDER BY id DESC`, [id])
    const entries = await tx.query(
      `SELECT e.id, e.broker, e.kind, e.memo, e.occurred_at AS "occurredAt", e.approval_id AS "breakId",
         (SELECT json_agg(json_build_object('account', p.account, 'asset', p.asset, 'amount', p.amount::text)
                          ORDER BY p.amount DESC) FROM postings p WHERE p.entry_id = e.id) AS postings
       FROM entries e WHERE e.transfer_id = $1 ORDER BY e.id DESC`, [id])
    const next = await tx.query(
      `SELECT m.type, w.arrives_at AS at FROM wire w JOIN messages m ON m.id = w.message_id
       WHERE w.transfer_id = $1 AND w.status = 'queued' ORDER BY w.arrives_at, w.id LIMIT 1`, [id])
    const { rows: [records] } = await tx.query('SELECT links, problem, head FROM verify_chain($1)', [id])
    const faults = await tx.query('SELECT id, type, status FROM faults WHERE transfer_id = $1 ORDER BY id', [id])

    const reached: Partial<Record<State, string>> = {}
    for (const line of activity.rows.toReversed()) {
      if (line.action === 'transfer_created') reached.REQUESTED = line.at
      if (line.action === 'state_changed') reached[line.detail as State] = line.at
    }
    const deliveriesSent = STATES.indexOf(state) >= STATES.indexOf('DELIVERING')
    const unsolved = breaks.rows.filter((b) => b.status === 'open' || b.status === 'rejected')
    return {
      id, customer: transfer.customer_name, state, now: transfer.sim_now, reached,
      customerMessage: customerMessage(state, unsolved.map((b) => b.type)),
      books: bookRows(await getBalances(tx, id), deliveriesSent, new Set(unsolved.map((b) => b.asset))),
      breaks: breaks.rows.map(({ asset: _asset, fix, ...b }) => ({
        ...b,
        fix: fix?.kind === 'post'
          ? { ...fix, steps: fix.steps.map((s: { amount: string; asset: Asset }) =>
              ({ ...s, amount: formatAmount(BigInt(s.amount), s.asset) })) }
          : fix,
      })),
      entries: entries.rows.map((e) => ({
        ...e,
        postings: e.postings.map((p: { account: Account; asset: Asset; amount: string }) => {
          const amount = BigInt(p.amount)
          return {
            account: p.account, asset: p.asset,
            debit: amount > 0n ? formatAmount(amount, p.asset) : '',
            credit: amount < 0n ? formatAmount(-amount, p.asset) : '',
          }
        }),
      })),
      activity: activity.rows,
      records,
      simulation: { next: next.rows[0] ?? null, faults: faults.rows, deliveriesSent },
    }
  })
}

type Balances = Awaited<ReturnType<typeof getBalances>>

function bookRows(balances: Balances, deliveriesSent: boolean, broken: Set<Asset | null>): BookRow[] {
  const get = (broker: Broker, account: Account, asset: Asset) =>
    balances.find((b) => b.broker === broker && b.account === account && b.asset === asset)?.amount ?? 0n
  const held = new Set(balances.map((b) => b.asset))
  return (Object.keys(ASSETS) as Asset[]).filter((asset) => held.has(asset)).map((asset) => {
    const sent = -get('northgate', 'clearing', asset)
    const received = get('harbour', 'clearing', asset)
    const status = !deliveriesSent ? 'not_sent'
      : broken.has(asset) ? 'off'
      : sent === received ? 'match'
      : 'in_transit'
    return {
      asset, name: ASSETS[asset].name, status,
      northgateHolds: formatAmount(-get('northgate', 'customer', asset), asset),
      northgateSent: formatAmount(sent, asset),
      harbourReceived: formatAmount(received, asset),
      harbourHolds: formatAmount(-get('harbour', 'customer', asset), asset),
      difference: formatAmount(sent - received, asset),
    }
  })
}

/** What the customer would be told: plain, true, and with no internal terms. */
export function customerMessage(state: State, breakTypes: string[]): string {
  const hasBreaks = breakTypes.length > 0
  if (hasBreaks && breakTypes.every((type) => type === 'LATE_DIVIDEND')) {
    return 'A dividend was paid to your old account at Northgate. We are moving it to Harbour, and you do not need to do anything.'
  }
  switch (state) {
    case 'REQUESTED':
    case 'ACCEPTED':
    case 'LIST_CONFIRMED':
      return hasBreaks
        ? 'Your move is taking longer than usual. We are following it up with Northgate. Your account is still there, unchanged.'
        : 'We have asked Northgate for your account. Nothing has moved yet.'
    case 'DELIVERING':
      return hasBreaks
        ? 'Your move is taking longer than usual. We are following it up with Northgate.'
        : 'Your cash and shares are on their way from Northgate.'
    case 'RECONCILING':
      return hasBreaks
        ? 'Something in your account does not match what Northgate sent. We are correcting it, and you do not need to do anything.'
        : 'We are checking that everything has arrived.'
    case 'COMPLETED':
      return 'Your move is finished. Everything is now at Harbour.'
  }
}
