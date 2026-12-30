import { saleValue, type Asset } from '../assets.ts'
import type { Tx } from '../db.ts'
import { move, postEntry, type Broker } from '../ledger/ledger.ts'
import { findImpediments, recordImpediments } from './impediments.ts'
import type { MessageType } from './stateMachine.ts'
import type { Transfer } from './transfers.ts'

/** `amount` is text because JSON has no exact big integers. */
export type Quantity = { asset: Asset; amount: string }

export type Outgoing =
  | { type: 'TRANSFER_REQUEST'; payload: { customer: string } }
  | { type: 'ASSET_LIST'; payload: { positions: Quantity[] } }
  | { type: 'DELIVERY_INSTRUCTION'; payload: { positions: Quantity[]; sell?: Asset[]; leave?: Asset[] } }
  | { type: 'DELIVERY'; payload: Quantity }
  | { type: 'DELIVERY_COMPLETE'; payload: Record<string, never> }
  | { type: 'TRANSFER_CANCELLED'; payload: Record<string, never> }
  | { type: 'DIVIDEND_PAID'; payload: Quantity & { paidBy: string } }

export type Incoming = Outgoing & { id: string }

export const ROUTES: Record<MessageType, { sender: string; recipient: Broker }> = {
  TRANSFER_REQUEST: { sender: 'harbour', recipient: 'northgate' },
  ASSET_LIST: { sender: 'northgate', recipient: 'harbour' },
  DELIVERY_INSTRUCTION: { sender: 'harbour', recipient: 'northgate' },
  DELIVERY: { sender: 'northgate', recipient: 'harbour' },
  DELIVERY_COMPLETE: { sender: 'northgate', recipient: 'harbour' },
  TRANSFER_CANCELLED: { sender: 'harbour', recipient: 'northgate' },
  DIVIDEND_PAID: { sender: 'issuer', recipient: 'northgate' },
}

/** What each brokerage does when a message arrives. Returns the messages to send in reply. */
export async function handle(tx: Tx, transfer: Transfer, message: Incoming): Promise<Outgoing[]> {
  const base = { transferId: transfer.id, occurredAt: transfer.sim_now }
  switch (message.type) {
    case 'TRANSFER_REQUEST':
      return [{ type: 'ASSET_LIST', payload: { positions: await northgateLots(tx, transfer.id) } }]

    case 'ASSET_LIST': {
      // If something cannot move, the instruction waits for the customer (see decisions.ts).
      const found = findImpediments(message.payload.positions)
      if (found.length === 0) return [{ type: 'DELIVERY_INSTRUCTION', payload: message.payload }]
      await recordImpediments(tx, transfer, found)
      return []
    }

    case 'DELIVERY_INSTRUCTION': {
      // Send what is in the account now, which may include a dividend paid since the list.
      const { sell = [], leave = [] } = message.payload
      const everything = await northgateLots(tx, transfer.id)
      for (const asset of sell) {
        const amount = everything.filter((lot) => lot.asset === asset).reduce((sum, lot) => sum + BigInt(lot.amount), 0n)
        await postEntry(tx, {
          ...base, broker: 'northgate', kind: 'sale', memo: 'Sold as the customer asked',
          postings: [
            ...move(asset, amount, 'customer', 'custody'),
            ...move('CAD', saleValue(amount, asset), 'custody', 'customer'),
          ],
        })
      }
      const lots = (await northgateLots(tx, transfer.id)) // now with the cash from any sale
        .filter((lot) => !sell.includes(lot.asset) && !leave.includes(lot.asset))
      for (const { asset, amount } of lots) {
        await postEntry(tx, {
          ...base, broker: 'northgate', kind: 'delivery_out', memo: 'Sent to Harbour',
          postings: move(asset, BigInt(amount), 'customer', 'clearing'),
        })
      }
      return [
        ...lots.map((lot) => ({ type: 'DELIVERY' as const, payload: lot })),
        { type: 'DELIVERY_COMPLETE', payload: {} },
      ]
    }

    case 'DELIVERY':
      await postEntry(tx, {
        ...base, broker: 'harbour', kind: 'delivery_in', memo: 'Received from Northgate',
        messageId: message.id,
        postings: move(message.payload.asset, BigInt(message.payload.amount), 'clearing', 'customer'),
      })
      return []

    case 'DIVIDEND_PAID':
      await postEntry(tx, {
        ...base, broker: 'northgate', kind: 'dividend', memo: `Dividend from ${message.payload.paidBy}`,
        messageId: message.id,
        postings: move(message.payload.asset, BigInt(message.payload.amount), 'custody', 'customer'),
      })
      return []

    case 'DELIVERY_COMPLETE':
    case 'TRANSFER_CANCELLED':
      return []
  }
}

/** The customer's holdings at Northgate, one lot per entry that added to them. */
async function northgateLots(tx: Tx, transferId: number): Promise<Quantity[]> {
  const { rows } = await tx.query<{ asset: Asset; amount: bigint }>(
    `SELECT p.asset, -p.amount AS amount
     FROM postings p JOIN entries e ON e.id = p.entry_id
     WHERE e.transfer_id = $1 AND e.broker = 'northgate' AND p.account = 'customer' AND p.amount < 0
     ORDER BY e.id, p.asset`, [transferId])
  return rows.map((lot) => ({ asset: lot.asset, amount: lot.amount.toString() }))
}
