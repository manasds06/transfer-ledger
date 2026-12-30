import type { Asset } from '../assets.ts'
import type { Answer } from '../transfer/decisions.ts'
import type { AccountType } from '../transfer/impediments.ts'
import type { Fault, FaultType, Garble } from '../transfer/faults.ts'
import type { Holding, Network } from '../transfer/simulator.ts'
import { PROTOCOL, type ProtocolMessage } from '../transfer/stateMachine.ts'

export type Random = {
  next(): number                       // 0 <= n < 1
  int(min: number, max: number): number
  pick<T>(items: readonly T[]): T
}

/** mulberry32: a small seeded generator, so a seed always gives the same scenario. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  return { next, int, pick: (items) => items[int(0, items.length - 1)]! }
}

export type Group = 'clean' | 'single' | 'combined' | 'snag'
export type Scenario = {
  seed: number; group: Group; holdings: Holding[]; faults: Fault[]; network: Network
  accountType: AccountType
  answer: Answer | null // what the customer says if something cannot move
}

const FAULT_TYPES: FaultType[] =
  ['MISSING_POSITION', 'DUPLICATE_MESSAGE', 'WRONG_QUANTITY', 'LATE_DIVIDEND', 'STUCK_TRANSFER']

export function makeScenario(seed: number, group: Group): Scenario {
  const random = seededRandom(seed)
  const types: FaultType[] = []
  const several = random.int(2, 3) // drawn for every group, so that each seed keeps its scenario
  const count = { clean: 0, single: 1, combined: several, snag: group === 'snag' ? random.int(0, 2) : 0 }[group]
  while (types.length < count) {
    const type = random.pick(FAULT_TYPES)
    // The same delivery fault can strike twice. Dividends and stalls happen once.
    if ((type === 'LATE_DIVIDEND' || type === 'STUCK_TRANSFER') && types.includes(type)) continue
    types.push(type)
  }
  const holdings = makeHoldings(random)
  const faults = types.map((type) => makeFault(type, random))
  const snag = group === 'snag' ? makeSnag(random) : { holdings: [], accountType: 'NON_REGISTERED' as const, answer: null }
  return {
    seed, group, faults,
    holdings: [...holdings, ...snag.holdings],
    accountType: snag.accountType, answer: snag.answer,
    network: {
      // Mostly within a day. One message in a hundred takes longer than the detector allows for.
      delayHours: () => (random.next() < 0.01 ? random.int(25, 60) : random.int(1, 20)),
      redelivers: () => random.next() < 0.1,
    },
  }
}

function makeHoldings(random: Random): Holding[] {
  const holdings: Holding[] = [{ asset: 'CAD', amount: BigInt(random.int(1, 5_000_000)) }]
  for (const asset of ['ALDR', 'BRCH', 'CEDR', 'DOGW'] satisfies Asset[]) {
    if (asset !== 'ALDR' && random.next() < 0.4) continue
    for (let lots = random.int(1, 3); lots > 0; lots--) {
      // Real holdings are often round, which makes lots harder to tell apart.
      const amount = random.next() < 0.6
        ? random.pick([10, 20, 50, 100, 200, 500]) * 10_000
        : random.int(1, 10_000_000)
      holdings.push({ asset, amount: BigInt(amount) })
    }
  }
  return holdings
}

/** One or two investments that cannot move, and a customer who sells, leaves or cancels. */
function makeSnag(random: Random): { holdings: Holding[]; accountType: AccountType; answer: Answer } {
  const assets = random.pick<Asset[]>([['ELMF'], ['ELMF'], ['FIRG'], ['ELMF', 'FIRG']])
  const holdings = assets.map((asset) => ({ asset, amount: BigInt(random.int(1_000, 5_000_000)) }))
  const accountType = random.pick<AccountType>(['NON_REGISTERED', 'TFSA', 'RRSP'])
  if (random.next() < 0.1) return { holdings, accountType, answer: 'cancel' }
  return {
    holdings, accountType,
    answer: Object.fromEntries(assets.map((asset) =>
      [asset, asset === 'ELMF' && random.next() < 0.6 ? 'sell' : 'leave'])),
  }
}

function makeFault(type: FaultType, random: Random): Fault {
  const nth = random.int(0, 20)
  switch (type) {
    case 'MISSING_POSITION':
    case 'DUPLICATE_MESSAGE':
      return { type, nth }
    case 'WRONG_QUANTITY':
      return { type, nth, how: random.pick<Garble>(['zero_lost', 'zero_added', 'one_share_more', 'digits_swapped']) }
    case 'LATE_DIVIDEND':
      return { type, amount: String(random.int(1, 50_000)), hoursLate: random.int(1, 120) }
    case 'STUCK_TRANSFER':
      return { type, message: random.pick(Object.keys(PROTOCOL) as ProtocolMessage[]) }
  }
}
