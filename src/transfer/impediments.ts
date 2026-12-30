import { ASSETS, formatAmount, saleValue, type Asset } from '../assets.ts'
import { audit } from '../audit.ts'
import type { Tx } from '../db.ts'
import type { Quantity } from './handlers.ts'
import type { Transfer } from './transfers.ts'

export type AccountType = 'NON_REGISTERED' | 'TFSA' | 'RRSP'

/** Why an investment cannot move. */
export type Reason = 'NORTHGATE_ONLY' | 'LOCKED'
/** Cancelling is always possible, but it applies to the whole move. */
export type Choice = 'sell' | 'leave' | 'cancel'

export type Impediment = { asset: Asset; amount: bigint; reason: Reason; options: Choice[] }

/** The investments Harbour cannot take. Everything else moves as it is. */
const CANNOT_MOVE: Partial<Record<Asset, Reason>> = {
  ELMF: 'NORTHGATE_ONLY', // Northgate's own fund
  FIRG: 'LOCKED',         // cannot be moved or cashed before it matures
}

/** Harbour's check of the asset list: what stands in the way, and what the customer may do about it. */
export function findImpediments(positions: Quantity[]): Impediment[] {
  const totals = new Map<Asset, bigint>()
  for (const { asset, amount } of positions) totals.set(asset, (totals.get(asset) ?? 0n) + BigInt(amount))
  return [...totals].flatMap(([asset, amount]) => {
    const reason = CANNOT_MOVE[asset]
    if (!reason) return []
    const canSell = reason !== 'LOCKED' && saleValue(amount, asset) > 0n
    return [{ asset, amount, reason, options: canSell ? ['sell', 'leave', 'cancel'] : ['leave', 'cancel'] }]
  })
}

/** Writes down what was found, so it is on record what the customer was offered. */
export async function recordImpediments(tx: Tx, transfer: Transfer, found: Impediment[]) {
  for (const { asset, amount, reason, options } of found) {
    await tx.query(
      `INSERT INTO impediments (transfer_id, asset, amount, reason, options, found_at)
       VALUES ($1, $2, $3, $4, $5, $6)`, [transfer.id, asset, amount, reason, options, transfer.sim_now])
  }
  await audit(tx, transfer, {
    actor: 'system', action: 'customer_asked', detail: found.map((i) => ASSETS[i.asset].name).join(', '),
  })
}

export const explainReason = (reason: Reason): string => ({
  NORTHGATE_ONLY: 'This is Northgate’s own fund, so Harbour cannot hold it.',
  LOCKED: 'This is locked until it matures, so it cannot be moved or cashed in yet.',
})[reason]

/** What each choice would mean, as far as it can be known. The customer sees this before choosing. */
export function describeChoice(choice: Choice, item: Impediment, accountType: AccountType) {
  switch (choice) {
    case 'sell': {
      const cash = `$${formatAmount(saleValue(item.amount, item.asset), 'CAD')}`
      return {
        label: 'Sell it and move the cash',
        impact: accountType === 'NON_REGISTERED'
          ? `You would get about ${cash}. You may owe tax if it has gained value.`
          : `You would get about ${cash}. It stays inside your ${accountType}, so selling it is not taxed.`,
      }
    }
    case 'leave': return {
      label: 'Leave it at Northgate',
      impact: 'You would keep an account at Northgate as well, and its fees would still apply.',
    }
    case 'cancel': return {
      label: 'Cancel the whole move',
      impact: 'Everything stays at Northgate, as it is now.',
    }
  }
}
