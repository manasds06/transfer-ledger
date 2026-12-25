import { audit } from '../audit.ts'
import type { Tx } from '../db.ts'
import type { State } from './stateMachine.ts'

export type Transfer = {
  id: number
  customer_name: string
  state: State
  waiting_since: Date
  sim_now: Date
}

const HOUR = 3_600_000
export const addHours = (date: Date, hours: number) => new Date(date.getTime() + hours * HOUR)
export const hoursBetween = (from: Date, to: Date) => (to.getTime() - from.getTime()) / HOUR

export class NotFound extends Error {}

/**
 * Loads a transfer and locks it until the transaction ends. Everything that changes a
 * transfer starts here, so changes to one transfer happen one at a time.
 */
export async function lockTransfer(tx: Tx, id: number): Promise<Transfer> {
  const { rows } = await tx.query<Transfer>(
    'SELECT id, customer_name, state, waiting_since, sim_now FROM transfers WHERE id = $1 FOR UPDATE', [id])
  if (!rows[0]) throw new NotFound(`There is no transfer ${id}`)
  return rows[0]
}

export async function setState(tx: Tx, transfer: Transfer, to: State) {
  await tx.query('UPDATE transfers SET state = $2, waiting_since = $3 WHERE id = $1',
    [transfer.id, to, transfer.sim_now])
  await audit(tx, transfer, { actor: 'system', action: 'state_changed', detail: to })
  transfer.state = to
  transfer.waiting_since = transfer.sim_now
}
