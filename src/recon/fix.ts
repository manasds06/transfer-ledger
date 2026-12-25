import type { Asset } from '../assets.ts'
import type { Account, Broker } from '../ledger/ledger.ts'
import type { ProtocolMessage } from '../transfer/stateMachine.ts'
import type { Finding, Lot } from './detect.ts'

/** One ledger entry: debit one account, credit another, same broker, same amount. */
export type Step = {
  broker: Broker
  asset: Asset
  amount: bigint
  debit: Account
  credit: Account
  memo: string
  reversesId: number | null
}

export type Fix =
  | { kind: 'post'; steps: Step[] }
  | { kind: 'resend'; message: ProtocolMessage }

const bookAtHarbour = (asset: Asset, amount: bigint, memo: string): Step => ({
  broker: 'harbour', asset, amount, debit: 'clearing', credit: 'customer', memo, reversesId: null,
})

const undoAtHarbour = (lot: Lot): Step => ({
  broker: 'harbour', asset: lot.asset, amount: lot.amount, debit: 'customer', credit: 'clearing',
  memo: `Reverse entry ${lot.entryId}`, reversesId: lot.entryId,
})

/** The correction for a finding, or null when a person has to work it out. */
export function proposeFix(finding: Finding): Fix | null {
  switch (finding.type) {
    case 'MISSING_POSITION':
      return { kind: 'post', steps: [
        bookAtHarbour(finding.asset, finding.sent.amount, 'Credit the missing delivery'),
      ] }
    case 'DUPLICATE_MESSAGE':
      return { kind: 'post', steps: [undoAtHarbour(finding.extra)] }
    case 'WRONG_QUANTITY':
      return { kind: 'post', steps: [
        undoAtHarbour(finding.booked),
        bookAtHarbour(finding.asset, finding.sent.amount, 'Rebook at the quantity sent'),
      ] }
    case 'LATE_DIVIDEND':
      return { kind: 'post', steps: [
        {
          broker: 'northgate', asset: finding.asset, amount: finding.amount,
          debit: 'customer', credit: 'clearing', memo: 'Forward the late dividend', reversesId: null,
        },
        bookAtHarbour(finding.asset, finding.amount, 'Credit the late dividend'),
      ] }
    case 'STUCK_TRANSFER':
      return { kind: 'resend', message: finding.awaiting }
    case 'UNEXPLAINED':
      return finding.problem === 'extra_lot' ? { kind: 'post', steps: [undoAtHarbour(finding.extra)] } : null
  }
}
