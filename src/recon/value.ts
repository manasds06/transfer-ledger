import { toCents, type Asset } from '../assets.ts'
import type { Finding } from './detect.ts'

/** From this amount up, a correction needs two different people. $5,000. */
export const TWO_PERSON_LIMIT_CENTS = 500_000n

/** What a break is worth: the money out of place, in cents. Null when nothing is, as in a stall. */
export function valueOf(finding: Finding): bigint | null {
  const value = (amount: bigint, asset: Asset) => toCents(amount < 0n ? -amount : amount, asset)
  switch (finding.type) {
    case 'MISSING_POSITION': return value(finding.sent.amount, finding.asset)
    case 'DUPLICATE_MESSAGE': return value(finding.extra.amount, finding.asset)
    case 'WRONG_QUANTITY': return value(finding.sent.amount - finding.booked.amount, finding.asset)
    case 'LATE_DIVIDEND': return value(finding.amount, finding.asset)
    case 'STUCK_TRANSFER': return null
    case 'UNEXPLAINED':
      return value(finding.problem === 'extra_lot' ? finding.extra.amount : finding.amount, finding.asset)
  }
}

export const approvalsNeeded = (valueCents: bigint | null) =>
  valueCents !== null && valueCents >= TWO_PERSON_LIMIT_CENTS ? 2 : 1
