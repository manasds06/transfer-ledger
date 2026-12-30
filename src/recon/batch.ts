import { inTx, type Pool } from '../db.ts'
import { assess, loadReconInputs, reconcileTransfer } from './reconcile.ts'

export type BatchResult = { checked: number; changed: number; failed: { id: number; error: string }[] }

/**
 * Checks every transfer, as a firm would each night. Most have nothing new, so it first reads the
 * books many at a time without locking, and works out what should be on record. Only where that
 * differs does it lock the transfer and go through `reconcileTransfer`, which checks again. A
 * transfer that changes during the run is therefore safe, and stopping halfway or running twice does no harm.
 */
export async function reconcileAll(pool: Pool, { size = 500, atOnce = 4 } = {}): Promise<BatchResult> {
  const { rows } = await pool.query('SELECT coalesce(max(id), 0) AS last FROM transfers')
  const last: number = rows[0].last
  const result: BatchResult = { checked: 0, changed: 0, failed: [] }
  let next = 1
  const worker = async () => {
    while (next <= last) {
      const first = next
      next += size
      const { ids, outdated } = await findOutdated(pool, first, first + size - 1, result)
      for (const id of outdated) {
        try {
          await reconcileTransfer(pool, id)
          result.changed++
        } catch (err) {
          result.failed.push({ id, error: (err as Error).message }) // one bad transfer must not stop the rest
        }
      }
      result.checked += ids
    }
  }
  await Promise.all(Array.from({ length: atOnce }, worker))
  return result
}

/** The transfers whose recorded breaks or state are not what their books call for. */
async function findOutdated(pool: Pool, first: number, last: number, result: BatchResult) {
  const { inputs, known } = await inTx(pool, async (tx) => {
    // One snapshot, so that an entry is never read without its postings.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const inputs = await loadReconInputs(tx, first, last)
    const { rows } = await tx.query<{ transfer_id: number; fingerprint: string }>(
      `SELECT transfer_id, fingerprint FROM breaks
       WHERE transfer_id BETWEEN $1 AND $2 AND status IN ('open', 'rejected')`, [first, last])
    return { inputs, known: Map.groupBy(rows, (row) => row.transfer_id) }
  })
  const outdated: number[] = []
  for (const [id, input] of inputs) {
    try {
      const { found, moveTo } = assess(input)
      const recorded = known.get(id) ?? []
      const same = recorded.length === found.size && recorded.every((b) => found.has(b.fingerprint))
      if (moveTo || !same) outdated.push(id)
    } catch (err) {
      result.failed.push({ id, error: (err as Error).message })
    }
  }
  return { ids: inputs.size, outdated }
}
