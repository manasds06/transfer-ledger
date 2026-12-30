import { ASSETS, formatAmount, type Asset } from '../assets.ts'
import type { AuditAction } from '../audit.ts'
import { inTx, type Pool } from '../db.ts'
import { getBalances, type Account, type Broker, type EntryKind } from '../ledger/ledger.ts'
import type { Explanation } from '../recon/explain.ts'
import type { Step } from '../recon/fix.ts'
import { deadlineFor, whenReached, type Deadline } from '../transfer/deadlines.ts'
import type { FaultType } from '../transfer/faults.ts'
import { describeChoice, explainReason, type AccountType, type Choice, type Impediment } from '../transfer/impediments.ts'
import { stepOf, type MessageType, type ProtocolMessage, type State } from '../transfer/stateMachine.ts'
import { NotFound } from '../transfer/transfers.ts'
import { customerView, type CustomerView } from './customer.ts'

/* What the screen shows. Amounts are already formatted text, so the browser does no arithmetic. */

export type BookRow = {
  asset: Asset
  name: string
  northgateHolds: string
  northgateSent: string
  harbourReceived: string
  harbourHolds: string
  status: 'not_sent' | 'in_transit' | 'match' | 'off' | 'stays' | 'sold'
  difference: string // sent minus received
}

export type BreakView = {
  id: number
  type: FaultType | 'UNEXPLAINED'
  status: 'open' | 'rejected' | 'fixed' | 'cleared'
  explanation: Explanation
  value: string | null       // money out of place
  approvalsNeeded: number
  signedBy: string[]         // approvals so far
  fix: null
    | { kind: 'post'; steps: (Omit<Step, 'amount'> & { amount: string })[] }
    | { kind: 'resend'; message: ProtocolMessage }
  detectedAt: string
  decision: { by: string; detail: string } | null
}

/** An investment that cannot move, with what the customer was offered and chose. */
export type ImpedimentView = {
  asset: Asset
  name: string
  amount: string
  reason: string
  options: { choice: Choice; label: string; impact: string }[]
  choice: Choice | null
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
  accountType: AccountType
  state: State
  now: string
  reached: Partial<Record<State, string>>
  customerView: CustomerView
  deadline: (Omit<Deadline, 'due'> & { due: string }) | null
  impediments: ImpedimentView[]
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

export async function viewTransfer(pool: Pool, id: number): Promise<TransferView> {
  return inTx(pool, async (tx) => {
    // One snapshot, so the balances, breaks and entries on screen belong together.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const { rows: [transfer] } = await tx.query(
      'SELECT customer_name, account_type, state, sim_now FROM transfers WHERE id = $1', [id])
    if (!transfer) throw new NotFound(`There is no transfer ${id}`)
    const state: State = transfer.state

    const breaks = await tx.query(
      `SELECT b.id, b.type, b.asset, b.status, b.explanation, b.fix, b.detected_at AS "detectedAt",
         b.value_cents AS cents, b.approvals_needed AS "approvalsNeeded",
         ARRAY(SELECT signed_by FROM signoffs s WHERE s.break_id = b.id AND s.round = b.round ORDER BY signed_at) AS "signedBy",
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
    const found = await tx.query<Impediment & { choice: Choice | null; decidedAt: string | null }>(
      `SELECT asset, amount, reason, options, choice, decided_at AS "decidedAt"
       FROM impediments WHERE transfer_id = $1 ORDER BY asset`, [id])
    const faults = await tx.query('SELECT id, type, status FROM faults WHERE transfer_id = $1 ORDER BY id', [id])

    const changes = activity.rows.toReversed().flatMap((line): { state: State; at: Date }[] =>
      line.action === 'transfer_created' ? [{ state: 'REQUESTED', at: line.at }]
      : line.action === 'state_changed' ? [{ state: line.detail, at: line.at }] : [])
    // For the screen: the latest time in each state, except that the list was confirmed only once.
    const reached: Partial<Record<State, string>> = {}
    for (const { state: entered, at } of changes) {
      if (entered !== 'LIST_CONFIRMED' || !reached[entered]) reached[entered] = at.toISOString()
    }
    const deadline = deadlineFor(state, whenReached(changes), transfer.sim_now)
    const deliveriesSent = stepOf(state) >= stepOf('DELIVERING')
    const impediments: ImpedimentView[] = found.rows.map((item) => ({
      asset: item.asset, name: ASSETS[item.asset].name, choice: item.choice,
      amount: `${formatAmount(item.amount, item.asset)} ${ASSETS[item.asset].unit}`,
      reason: explainReason(item.reason),
      options: item.options.map((choice) => ({ choice, ...describeChoice(choice, item, transfer.account_type) })),
    }))
    const unsolved = breaks.rows.filter((b) => b.status === 'open' || b.status === 'rejected')
    const books = bookRows(await getBalances(tx, id), state, new Set(unsolved.map((b) => b.asset)), impediments)
    return {
      id, customer: transfer.customer_name, accountType: transfer.account_type, state, now: transfer.sim_now, reached,
      books, impediments, deadline: deadline && { ...deadline, due: deadline.due.toISOString() },
      customerView: customerView({
        state, breakTypes: unsolved.map((b) => b.type), books, reached, deadline, impediments,
        decidedAt: found.rows[0]?.decidedAt ?? null,
      }),
      breaks: breaks.rows.map(({ asset: _asset, fix, cents, ...b }) => ({
        ...b,
        value: cents === null ? null : `$${formatAmount(cents, 'CAD')}`,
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

function bookRows(
  balances: Balances, state: State, broken: Set<Asset | null>, impediments: ImpedimentView[],
): BookRow[] {
  const get = (broker: Broker, account: Account, asset: Asset) =>
    balances.find((b) => b.broker === broker && b.account === account && b.asset === asset)?.amount ?? 0n
  const held = new Set(balances.map((b) => b.asset))
  return (Object.keys(ASSETS) as Asset[]).filter((asset) => held.has(asset)).map((asset) => {
    const sent = -get('northgate', 'clearing', asset)
    const received = get('harbour', 'clearing', asset)
    const choice = impediments.find((i) => i.asset === asset)?.choice
    const status = state === 'CANCELLED' || choice === 'leave' ? 'stays'
      : stepOf(state) < stepOf('DELIVERING') ? 'not_sent'
      : choice === 'sell' ? 'sold'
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
