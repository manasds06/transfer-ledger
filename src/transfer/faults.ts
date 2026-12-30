import { ASSETS, type Asset } from '../assets.ts'
import type { Tx } from '../db.ts'
import type { Outgoing, Quantity } from './handlers.ts'
import { PROTOCOL, stepOf, type ProtocolMessage } from './stateMachine.ts'
import type { Transfer } from './transfers.ts'

/**
 * `nth` picks a delivery, counting from 0 and wrapping round if there are fewer.
 * A fault waits until the messages it affects are sent.
 */
export type Fault =
  | { type: 'MISSING_POSITION'; nth: number }
  | { type: 'DUPLICATE_MESSAGE'; nth: number }
  | { type: 'WRONG_QUANTITY'; nth: number; how: Garble }
  | { type: 'LATE_DIVIDEND'; amount: string; hoursLate: number }
  | { type: 'STUCK_TRANSFER'; message: ProtocolMessage }
export type FaultType = Fault['type']

export type Garble = 'zero_lost' | 'zero_added' | 'one_share_more' | 'digits_swapped'

/** What the network will do with one message. */
export type Parcel = {
  message: Outgoing
  arrivesWith: Outgoing['payload'] // differs from message.payload if it was garbled
  lost: boolean
  sentTwice: boolean               // the sender retries under a new message id
  extraDelayHours: number
}

export class FaultNotPossible extends Error {}

export function garble(amount: bigint, how: Garble): bigint {
  const oneShare = 10_000n
  if (how === 'zero_lost' && amount % 10n === 0n) return amount / 10n
  if (how === 'zero_added') return amount * 10n
  if (how === 'digits_swapped') {
    const swapped = BigInt(amount.toString().replace(/^(\d)(\d)/, '$2$1'))
    if (swapped !== amount && swapped > 0n) return swapped
  }
  return amount + oneShare
}

export async function saveFault(tx: Tx, transfer: Transfer, fault: Fault): Promise<number> {
  const { rows } = await tx.query(
    'INSERT INTO faults (transfer_id, type, target) VALUES ($1, $2, $3) RETURNING id',
    [transfer.id, fault.type, fault])
  return rows[0].id
}

/** Applies the waiting faults to a batch of messages that is about to be sent. */
export async function applyFaults(tx: Tx, transfer: Transfer, messages: Outgoing[]): Promise<Parcel[]> {
  const parcels: Parcel[] = messages.map((message) => ({
    message, arrivesWith: message.payload, lost: false, sentTwice: false, extraDelayHours: 0,
  }))
  const waiting = await tx.query<{ id: number; target: Fault }>(
    `SELECT id, target FROM faults WHERE transfer_id = $1 AND status = 'waiting'
     ORDER BY type = 'WRONG_QUANTITY', id`, [transfer.id]) // a lost message cannot also be garbled

  for (const { id, target } of waiting.rows) {
    const asset = applyFault(target, parcels)
    if (asset === false) continue
    await tx.query(`UPDATE faults SET status = 'applied', asset = $2 WHERE id = $1`, [id, asset])
  }
  return parcels
}

/** Returns the asset affected, null if none in particular, or false if the fault does not apply yet. */
function applyFault(fault: Fault, parcels: Parcel[]): Asset | null | false {
  const pick = (candidates: Parcel[], nth: number) => candidates[nth % candidates.length]
  const deliveries = parcels.filter((p) => p.message.type === 'DELIVERY')
  const assetOf = (p: Parcel) => (p.message.payload as Quantity).asset

  switch (fault.type) {
    case 'MISSING_POSITION': {
      const parcel = pick(deliveries.filter((p) => !p.lost), fault.nth)
      if (!parcel) return false
      parcel.lost = true
      return assetOf(parcel)
    }
    case 'DUPLICATE_MESSAGE': {
      const parcel = pick(deliveries.filter((p) => !p.sentTwice), fault.nth)
      if (!parcel) return false
      parcel.sentTwice = true
      return assetOf(parcel)
    }
    case 'WRONG_QUANTITY': {
      const parcel = pick(deliveries.filter((p) =>
        !p.lost && p.arrivesWith === p.message.payload && ASSETS[assetOf(p)].kind === 'share'), fault.nth)
      if (!parcel) return false
      const { asset, amount } = parcel.message.payload as Quantity
      parcel.arrivesWith = { asset, amount: garble(BigInt(amount), fault.how).toString() }
      return asset
    }
    case 'LATE_DIVIDEND': {
      if (!parcels.some((p) => p.message.type === 'DELIVERY_COMPLETE')) return false
      const payload = { asset: 'CAD' as const, amount: fault.amount, paidBy: 'Alder Rail' }
      parcels.push({
        message: { type: 'DIVIDEND_PAID', payload }, arrivesWith: payload,
        lost: false, sentTwice: false, extraDelayHours: fault.hoursLate,
      })
      return 'CAD'
    }
    case 'STUCK_TRANSFER': {
      const parcel = parcels.find((p) => p.message.type === fault.message)
      if (!parcel) return false
      parcel.lost = true
      return null
    }
  }
}

/** The fault each demo button asks for, given how far the transfer has got. */
export function demoFault(type: FaultType, transfer: Transfer): Fault {
  if (transfer.state === 'CANCELLED') throw new FaultNotPossible('This move was cancelled, so nothing more will be sent')
  const deliveriesSent = stepOf(transfer.state) >= stepOf('DELIVERING')
  if (deliveriesSent && ['MISSING_POSITION', 'WRONG_QUANTITY', 'STUCK_TRANSFER'].includes(type)) {
    throw new FaultNotPossible('Too late: everything has already been sent')
  }
  switch (type) {
    case 'MISSING_POSITION': return { type, nth: 1 }
    case 'DUPLICATE_MESSAGE': return { type, nth: 2 }
    case 'WRONG_QUANTITY': return { type, nth: 2, how: 'zero_lost' }
    case 'LATE_DIVIDEND': return { type, amount: '4250', hoursLate: deliveriesSent ? 0 : 30 }
    case 'STUCK_TRANSFER': {
      // The message now on its way has been sent, so lose the one after it.
      if (transfer.state === 'AWAITING_CUSTOMER') return { type, message: 'DELIVERY_INSTRUCTION' }
      const types = Object.keys(PROTOCOL) as ProtocolMessage[]
      const next = types.find((t) => stepOf(PROTOCOL[t].from) > stepOf(transfer.state))
      return { type, message: next! }
    }
  }
}
