import type { Asset } from '../assets.ts'
import type { Account, Broker, EntryKind } from '../ledger/ledger.ts'
import { awaitedMessage, type ProtocolMessage, type State } from '../transfer/stateMachine.ts'

/** Everything detection is allowed to know. There is nothing here about injected faults. */
export type ReconInput = {
  state: State
  waitingSince: Date
  now: Date
  entries: BookEntry[] // in the order they were posted
  staying: Asset[]     // what the customer chose to leave at Northgate
}

export type BookEntry = {
  id: number
  broker: Broker
  kind: EntryKind
  occurredAt: Date
  reversesId: number | null
  postings: { account: Account; asset: Asset; amount: bigint }[]
}

/** One quantity of one asset, and the entry that booked it. */
export type Lot = { entryId: number; asset: Asset; amount: bigint; at: Date }

export type Finding =
  | { type: 'MISSING_POSITION'; asset: Asset; sent: Lot }
  | { type: 'DUPLICATE_MESSAGE'; asset: Asset; original: Lot; extra: Lot }
  | { type: 'WRONG_QUANTITY'; asset: Asset; sent: Lot; booked: Lot }
  | { type: 'LATE_DIVIDEND'; asset: Asset; amount: bigint; dividends: Lot[] }
  | { type: 'STUCK_TRANSFER'; asset: null; state: State; awaiting: ProtocolMessage; since: Date }
  | { type: 'UNEXPLAINED'; asset: Asset; problem: 'extra_lot'; extra: Lot }
  | { type: 'UNEXPLAINED'; asset: Asset; problem: 'left_behind'; amount: bigint }

/** How long a delivery may take before its absence counts as a break. */
export const DELIVERY_GRACE_HOURS = 24
/** How long a transfer may wait for its next message. */
export const STUCK_AFTER_HOURS = 48

const hoursSince = (then: Date, now: Date) => (now.getTime() - then.getTime()) / 3_600_000

/**
 * Compares the two sets of books. Pure: same input, same findings.
 * `settled` is true once every delivery has had time to arrive, so "no findings" means something.
 */
export function detect(input: ReconInput): { findings: Finding[]; settled: boolean } {
  const findings: Finding[] = []

  const awaiting = awaitedMessage(input.state)
  if (awaiting && hoursSince(input.waitingSince, input.now) >= STUCK_AFTER_HOURS) {
    findings.push({ type: 'STUCK_TRANSFER', asset: null, state: input.state, awaiting, since: input.waitingSince })
  }

  const deliveries = input.entries.filter((e) => e.kind === 'delivery_out')
  const lastSent = deliveries.at(-1)
  if (!lastSent) return { findings, settled: false }

  // An entry that has been reversed, and the reversal itself, no longer count.
  const reversed = new Set(input.entries.map((e) => e.reversesId))
  const live = input.entries.filter((e) => e.kind !== 'reversal' && !reversed.has(e.id))
  const assets = [...new Set(input.entries.flatMap((e) => e.postings.map((p) => p.asset)))].sort()

  for (const asset of assets) {
    if (!input.staying.includes(asset)) findings.push(...findLeftBehind(asset, live))
  }

  const settled = hoursSince(lastSent.occurredAt, input.now) >= DELIVERY_GRACE_HOURS
  if (settled) {
    for (const asset of assets) {
      const sent = lots(live, 'northgate', 'clearing', asset).map((lot) => ({ ...lot, amount: -lot.amount }))
      const booked = lots(live, 'harbour', 'clearing', asset)
      findings.push(...matchLots(asset, sent, booked))
    }
  }
  return { findings, settled }
}

function lots(entries: BookEntry[], broker: Broker, account: Account, asset: Asset): Lot[] {
  return entries.filter((e) => e.broker === broker).flatMap((e) =>
    e.postings
      .filter((p) => p.account === account && p.asset === asset)
      .map((p) => ({ entryId: e.id, asset, amount: p.amount, at: e.occurredAt })))
}

/** Once the account has moved, nothing the customer wanted moved should remain in it at Northgate. */
function findLeftBehind(asset: Asset, live: BookEntry[]): Finding[] {
  const customer = lots(live, 'northgate', 'customer', asset)
  const amount = -customer.reduce((sum, lot) => sum + lot.amount, 0n) // customer balances are credits
  if (amount === 0n) return []

  // Dividends booked after money last left the account explain the amount if they add up to it.
  const lastOut = customer.filter((lot) => lot.amount > 0n).at(-1)
  const dividendIds = new Set(live.filter((e) => e.kind === 'dividend').map((e) => e.id))
  const dividends = customer
    .filter((lot) => dividendIds.has(lot.entryId) && lot.entryId > (lastOut?.entryId ?? 0))
    .map((lot) => ({ ...lot, amount: -lot.amount }))
  const total = dividends.reduce((sum, lot) => sum + lot.amount, 0n)
  return total === amount
    ? [{ type: 'LATE_DIVIDEND', asset, amount, dividends }]
    : [{ type: 'UNEXPLAINED', asset, problem: 'left_behind', amount }]
}

/**
 * Matches what Northgate sent with what Harbour booked, by quantity, because deliveries do not
 * say which of the sender's entries they belong to.
 */
export function matchLots(asset: Asset, sent: Lot[], booked: Lot[]): Finding[] {
  const findings: Finding[] = []

  // 1. Pair equal quantities, earliest first.
  const unmatchedSent = [...sent]
  const matched: Lot[] = []
  const extra: Lot[] = []
  for (const lot of booked) {
    const i = unmatchedSent.findIndex((s) => s.amount === lot.amount)
    if (i >= 0) {
      unmatchedSent.splice(i, 1)
      matched.push(lot)
    } else extra.push(lot)
  }

  // 2. An extra lot equal to one already matched is that lot booked again.
  const odd: Lot[] = []
  for (const lot of extra) {
    const original = matched.find((m) => m.amount === lot.amount)
    if (original) findings.push({ type: 'DUPLICATE_MESSAGE', asset, original, extra: lot })
    else odd.push(lot)
  }

  // 3. An odd lot is the closest unmatched sent lot, booked at the wrong quantity.
  const wrong: Lot[] = []
  for (const lot of odd) {
    const repeated = wrong.find((w) => w.amount === lot.amount)
    if (unmatchedSent.length > 0) {
      const distance = (s: Lot) => (s.amount > lot.amount ? s.amount - lot.amount : lot.amount - s.amount)
      const closest = unmatchedSent.reduce((best, s) => (distance(s) < distance(best) ? s : best))
      unmatchedSent.splice(unmatchedSent.indexOf(closest), 1)
      wrong.push(lot)
      findings.push({ type: 'WRONG_QUANTITY', asset, sent: closest, booked: lot })
    } else if (repeated) {
      findings.push({ type: 'DUPLICATE_MESSAGE', asset, original: repeated, extra: lot })
    } else {
      findings.push({ type: 'UNEXPLAINED', asset, problem: 'extra_lot', extra: lot })
    }
  }

  // 4. Whatever was sent and is still unmatched never arrived.
  for (const lot of unmatchedSent) findings.push({ type: 'MISSING_POSITION', asset, sent: lot })
  return findings
}
