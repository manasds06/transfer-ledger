import type { Asset } from '../assets.ts'
import type { Tx } from '../db.ts'

export type Broker = 'northgate' | 'harbour'
export type Account = 'custody' | 'customer' | 'clearing'
export type EntryKind =
  | 'opening' | 'dividend' | 'sale' | 'delivery_out' | 'delivery_in' | 'correction' | 'reversal'

/** Positive amounts are debits, negative amounts are credits. */
export type Posting = { account: Account; asset: Asset; amount: bigint }

export type NewEntry = {
  transferId: number
  broker: Broker
  kind: EntryKind
  memo: string
  occurredAt: Date
  postings: Posting[]
  messageId?: string
  reversesId?: number
  approvalId?: number
}

/** The two postings that move `amount` of one asset between two accounts. */
export function move(asset: Asset, amount: bigint, debit: Account, credit: Account): Posting[] {
  return [
    { account: debit, asset, amount },
    { account: credit, asset, amount: -amount },
  ]
}

export function assertBalanced(postings: Posting[]) {
  if (postings.length === 0) throw new Error('An entry needs postings')
  const totals = new Map<Asset, bigint>()
  for (const { asset, amount } of postings) {
    if (amount === 0n) throw new Error('A posting cannot be zero')
    totals.set(asset, (totals.get(asset) ?? 0n) + amount)
  }
  for (const [asset, total] of totals) {
    if (total !== 0n) throw new Error(`Entry does not balance: ${asset} is off by ${total}`)
  }
}

/** The only function that writes to the ledger. */
export async function postEntry(tx: Tx, entry: NewEntry): Promise<number> {
  assertBalanced(entry.postings)
  const { rows } = await tx.query(
    `INSERT INTO entries (transfer_id, broker, kind, memo, occurred_at, message_id, reverses_id, approval_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [entry.transferId, entry.broker, entry.kind, entry.memo, entry.occurredAt,
      entry.messageId ?? null, entry.reversesId ?? null, entry.approvalId ?? null],
  )
  const id: number = rows[0].id
  await tx.query(
    `INSERT INTO postings (entry_id, broker, account, asset, amount)
     SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::bigint[])`,
    [id, entry.broker,
      entry.postings.map((p) => p.account),
      entry.postings.map((p) => p.asset),
      entry.postings.map((p) => p.amount)],
  )
  return id
}

/** Posts the exact negation of an earlier entry. The original stays as it was. */
export async function reverseEntry(
  tx: Tx,
  entryId: number,
  details: { memo: string; occurredAt: Date; approvalId: number },
): Promise<number> {
  const original = await tx.query('SELECT transfer_id, broker FROM entries WHERE id = $1', [entryId])
  if (!original.rows[0]) throw new Error(`There is no entry ${entryId}`)
  const postings = await tx.query<Posting>(
    'SELECT account, asset, amount FROM postings WHERE entry_id = $1', [entryId])
  return postEntry(tx, {
    ...details,
    transferId: original.rows[0].transfer_id,
    broker: original.rows[0].broker,
    kind: 'reversal',
    reversesId: entryId,
    postings: postings.rows.map((p) => ({ ...p, amount: -p.amount })),
  })
}

export type Balance = { broker: Broker; account: Account; asset: Asset; amount: bigint }

export async function getBalances(tx: Tx, transferId: number): Promise<Balance[]> {
  const { rows } = await tx.query<Balance>(
    `SELECT broker, account, asset, amount FROM balances WHERE transfer_id = $1
     ORDER BY broker, account, asset`, [transferId])
  return rows
}
