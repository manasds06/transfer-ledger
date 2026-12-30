import { randomUUID } from 'node:crypto'
import type { Asset } from '../assets.ts'
import { audit } from '../audit.ts'
import { inTx, type Pool, type Tx } from '../db.ts'
import { move, postEntry } from '../ledger/ledger.ts'
import { dueOnEntering } from './deadlines.ts'
import { applyFaults, demoFault, saveFault, type Fault, type FaultType } from './faults.ts'
import { handle, ROUTES, type Incoming, type Outgoing } from './handlers.ts'
import type { AccountType } from './impediments.ts'
import { decide, type MessageType, type ProtocolMessage } from './stateMachine.ts'
import { addHours, lockTransfer, setState, type Transfer } from './transfers.ts'

/** How the simulated network treats messages. The evaluation supplies a random one. */
export type Network = {
  delayHours(type: MessageType): number
  /** True to deliver the same message, with the same id, a second time. */
  redelivers(type: MessageType): boolean
}

export const steadyNetwork: Network = { delayHours: () => 2, redelivers: () => false }

export type Holding = { asset: Asset; amount: bigint }

export async function createTransfer(
  pool: Pool,
  options: { customer: string; holdings: Holding[]; startsAt: Date; faults?: Fault[]; accountType?: AccountType },
  network = steadyNetwork,
): Promise<number> {
  return inTx(pool, async (tx) => {
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO transfers (customer_name, waiting_since, sim_now, account_type, due_at) VALUES ($1, $2, $2, $3, $4) RETURNING id`,
      [options.customer, options.startsAt, options.accountType ?? 'NON_REGISTERED', dueOnEntering('REQUESTED', options.startsAt)])
    const transfer = await lockTransfer(tx, rows[0]!.id)
    for (const { asset, amount } of options.holdings) {
      await postEntry(tx, {
        transferId: transfer.id, broker: 'northgate', kind: 'opening', memo: 'Opening balance',
        occurredAt: transfer.sim_now, postings: move(asset, amount, 'custody', 'customer'),
      })
    }
    await audit(tx, transfer, { actor: 'system', action: 'transfer_created', detail: options.customer })
    for (const fault of options.faults ?? []) await saveFault(tx, transfer, fault)
    await send(tx, transfer, [{ type: 'TRANSFER_REQUEST', payload: { customer: options.customer } }], network)
    return transfer.id
  })
}

/** Records messages in the sender's outbox and puts them on the wire. */
export async function send(tx: Tx, transfer: Transfer, messages: Outgoing[], network: Network) {
  for (const parcel of await applyFaults(tx, transfer, messages)) {
    const { message } = parcel
    const arrivesAt = () => addHours(transfer.sim_now, parcel.extraDelayHours + network.delayHours(message.type))
    const id = await writeMessage(tx, transfer, message)
    await putOnWire(tx, transfer, id, parcel.arrivesWith, arrivesAt(), parcel.lost)
    if (network.redelivers(message.type)) {
      await putOnWire(tx, transfer, id, parcel.arrivesWith, arrivesAt(), parcel.lost)
    }
    if (parcel.sentTwice) {
      await putOnWire(tx, transfer, await writeMessage(tx, transfer, message), message.payload, arrivesAt())
    }
  }
}

async function writeMessage(tx: Tx, transfer: Transfer, message: Outgoing): Promise<string> {
  const id = randomUUID()
  const { sender, recipient } = ROUTES[message.type]
  await tx.query('INSERT INTO messages VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, transfer.id, sender, recipient, message.type, message.payload, transfer.sim_now])
  return id
}

async function putOnWire(
  tx: Tx, transfer: Transfer, messageId: string, payload: object, arrivesAt: Date, lost = false,
) {
  await tx.query(
    'INSERT INTO wire (message_id, transfer_id, payload, arrives_at, status) VALUES ($1, $2, $3, $4, $5)',
    [messageId, transfer.id, payload, arrivesAt, lost ? 'lost' : 'queued'])
}

/** Sends the original message again under its original id, so a late first copy does no harm. */
export async function resend(tx: Tx, transfer: Transfer, type: ProtocolMessage) {
  const { rows } = await tx.query(
    'SELECT id, payload FROM messages WHERE transfer_id = $1 AND type = $2 ORDER BY sent_at LIMIT 1',
    [transfer.id, type])
  if (!rows[0]) throw new Error(`No ${type} was ever sent for transfer ${transfer.id}`)
  await putOnWire(tx, transfer, rows[0].id, rows[0].payload, addHours(transfer.sim_now, 1))
  await tx.query('UPDATE transfers SET waiting_since = $2 WHERE id = $1', [transfer.id, transfer.sim_now])
  transfer.waiting_since = transfer.sim_now
}

/**
 * Delivers the next message due by `until`, in one transaction. If the process stops
 * partway, nothing is saved and the message is still queued. Returns false if none is due.
 */
export async function deliverNext(pool: Pool, transferId: number, until: Date, network: Network) {
  return inTx(pool, async (tx) => {
    const transfer = await lockTransfer(tx, transferId)
    const { rows } = await tx.query(
      `SELECT w.id AS wire_id, w.arrives_at, m.id, m.type, w.payload
       FROM wire w JOIN messages m ON m.id = w.message_id
       WHERE w.transfer_id = $1 AND w.status = 'queued' AND w.arrives_at <= $2
       ORDER BY w.arrives_at, w.id LIMIT 1`, [transferId, until])
    const next = rows[0]
    if (!next) return false

    if (next.arrives_at > transfer.sim_now) await setClock(tx, transfer, next.arrives_at)
    const outcome = await receive(tx, transfer, next, network)
    if (outcome === 'too_early') {
      await tx.query('UPDATE wire SET arrives_at = $2 WHERE id = $1', [next.wire_id, addHours(transfer.sim_now, 1)])
    } else {
      await tx.query(`UPDATE wire SET status = 'delivered' WHERE id = $1`, [next.wire_id])
    }
    return true
  })
}

/** Handles one message at most once, whatever order messages come in. */
async function receive(tx: Tx, transfer: Transfer, message: Incoming, network: Network) {
  const decision = decide(transfer.state, message.type)
  if (decision.kind === 'too_early') {
    await audit(tx, transfer, { actor: 'system', action: 'message_postponed', detail: message.type })
    return 'too_early'
  }

  const firstTime = await tx.query(
    `INSERT INTO inbox VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_id) DO NOTHING`,
    [message.id, transfer.id, ROUTES[message.type].recipient, message.type, message.payload, transfer.sim_now])
  if (firstTime.rowCount === 0 || decision.kind === 'stale') {
    await audit(tx, transfer, { actor: 'system', action: 'message_ignored', detail: message.type })
    return 'ignored'
  }

  const replies = await handle(tx, transfer, message)
  if (decision.kind === 'move') await setState(tx, transfer, decision.to)
  if (message.type === 'ASSET_LIST') {
    const undecided = await tx.query('SELECT 1 FROM impediments WHERE transfer_id = $1 AND choice IS NULL', [transfer.id])
    if (undecided.rowCount) await setState(tx, transfer, 'AWAITING_CUSTOMER')
  }
  await send(tx, transfer, replies, network)
  return 'handled'
}

async function setClock(tx: Tx, transfer: Transfer, to: Date) {
  await tx.query('UPDATE transfers SET sim_now = $2 WHERE id = $1', [transfer.id, to])
  transfer.sim_now = to
}

/** Delivers everything due by `until`, then moves the clock there. */
export async function advanceTo(pool: Pool, transferId: number, until: Date, network = steadyNetwork) {
  while (await deliverNext(pool, transferId, until, network)) { /* keep going */ }
  await inTx(pool, async (tx) => {
    const transfer = await lockTransfer(tx, transferId)
    if (until > transfer.sim_now) await setClock(tx, transfer, until)
  })
}

/** When the next message arrives, or null if the wire is empty. */
export async function nextArrival(pool: Pool, transferId: number): Promise<Date | null> {
  const { rows } = await pool.query(
    `SELECT min(arrives_at) AS at FROM wire WHERE transfer_id = $1 AND status = 'queued'`, [transferId])
  return rows[0].at
}

/** Behind the demo's fault buttons. */
export async function injectDemoFault(pool: Pool, transferId: number, type: FaultType, network = steadyNetwork) {
  await inTx(pool, async (tx) => {
    const transfer = await lockTransfer(tx, transferId)
    const fault = demoFault(type, transfer)
    const faultId = await saveFault(tx, transfer, fault)

    // Most faults wait for the deliveries. These two can still happen after them.
    const sent = await tx.query(
      `SELECT payload FROM messages WHERE transfer_id = $1 AND type = 'DELIVERY' ORDER BY id`, [transferId])
    if (sent.rows.length === 0) return
    let late: Outgoing
    if (fault.type === 'LATE_DIVIDEND') {
      late = { type: 'DIVIDEND_PAID', payload: { asset: 'CAD', amount: fault.amount, paidBy: 'Alder Rail' } }
    } else if (fault.type === 'DUPLICATE_MESSAGE') {
      late = { type: 'DELIVERY', payload: sent.rows[fault.nth % sent.rows.length].payload }
    } else return
    await tx.query(`UPDATE faults SET status = 'applied', asset = $2 WHERE id = $1`,
      [faultId, late.payload.asset])
    const id = await writeMessage(tx, transfer, late)
    await putOnWire(tx, transfer, id, late.payload, addHours(transfer.sim_now, network.delayHours(late.type)))
  })
}
