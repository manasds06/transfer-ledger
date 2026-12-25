import { describeAmount, formatAmount } from '../assets.ts'
import { formatTime, messageName, STATE_NAMES } from '../format.ts'
import { STUCK_AFTER_HOURS, type Finding, type Lot } from './detect.ts'

export type Explanation = { title: string; reason: string; evidence: string[] }

const sentLine = (lot: Lot) =>
  `Northgate entry ${lot.entryId} sent ${describeAmount(lot.amount, lot.asset)} on ${formatTime(lot.at)}`
const bookedLine = (lot: Lot) =>
  `Harbour entry ${lot.entryId} booked ${describeAmount(lot.amount, lot.asset)} on ${formatTime(lot.at)}`

/** Plain templates, filled with facts that detection found. */
export function explain(finding: Finding): Explanation {
  switch (finding.type) {
    case 'MISSING_POSITION': {
      const amount = describeAmount(finding.sent.amount, finding.asset)
      return {
        title: `${amount} never arrived`,
        reason: `Northgate took ${amount} out of the account, but Harbour never booked them. The delivery was probably lost.`,
        evidence: [sentLine(finding.sent), 'Harbour has no entry that matches it'],
      }
    }
    case 'DUPLICATE_MESSAGE': {
      const amount = describeAmount(finding.extra.amount, finding.asset)
      return {
        title: `${amount} booked twice`,
        reason: 'Harbour booked the same quantity once more than Northgate sent it. The delivery was probably sent again under a new message id.',
        evidence: [bookedLine(finding.original), bookedLine(finding.extra), 'Northgate has no second entry to match'],
      }
    }
    case 'WRONG_QUANTITY':
      return {
        title: `${describeAmount(finding.booked.amount, finding.asset)} booked instead of ${formatAmount(finding.sent.amount, finding.asset)}`,
        reason: 'Harbour booked a different quantity from the one Northgate sent. The quantity probably changed on the way.',
        evidence: [sentLine(finding.sent), bookedLine(finding.booked)],
      }
    case 'LATE_DIVIDEND': {
      const amount = describeAmount(finding.amount, finding.asset)
      return {
        title: `${amount} dividend paid to the old account`,
        reason: `A dividend reached Northgate after the account had moved, so ${amount} was left behind.`,
        evidence: finding.dividends.map((lot) =>
          `Northgate entry ${lot.entryId} booked a ${describeAmount(lot.amount, lot.asset)} dividend on ${formatTime(lot.at)}, after the account was sent`),
      }
    }
    case 'STUCK_TRANSFER':
      return {
        title: `No ${messageName(finding.awaiting)} after ${STUCK_AFTER_HOURS} hours`,
        reason: `The next step needs the ${messageName(finding.awaiting)} message, and it has not come. It was probably lost.`,
        evidence: [`Stage: ${STATE_NAMES[finding.state]}`, `Nothing has happened since ${formatTime(finding.since)}`],
      }
    case 'UNEXPLAINED':
      return finding.problem === 'extra_lot'
        ? {
            title: `${describeAmount(finding.extra.amount, finding.asset)} that Northgate never sent`,
            reason: 'Harbour booked a quantity that matches nothing Northgate sent. The cause is unknown, but reversing it makes the books agree.',
            evidence: [bookedLine(finding.extra), 'Everything Northgate sent is already matched'],
          }
        : {
            title: `${describeAmount(finding.amount, finding.asset)} left at Northgate`,
            reason: 'The account at Northgate should be empty, and no dividend accounts for this amount. Someone needs to look into it.',
            evidence: [`Northgate's customer balance is ${describeAmount(finding.amount, finding.asset)}`],
          }
  }
}
