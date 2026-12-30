import { ASSETS, type Asset } from '../assets.ts'
import { audit } from '../audit.ts'
import { inTx, type Pool } from '../db.ts'
import type { Quantity } from './handlers.ts'
import type { Choice } from './impediments.ts'
import { send, steadyNetwork, type Network } from './simulator.ts'
import { lockTransfer, setState } from './transfers.ts'

/** Either one choice for each investment that cannot move, or cancel everything. */
export type Answer = 'cancel' | Partial<Record<Asset, Exclude<Choice, 'cancel'>>>

export class NotAsked extends Error {}
export class BadAnswer extends Error {}

const CHOSE: Record<Choice, string> = { sell: 'sell', leave: 'leave behind', cancel: 'cancel' }

/**
 * Records the customer's decision and acts on it. The transfer is locked and the decision
 * counts once, so a double click or a second device cannot give two answers.
 */
export async function answerForCustomer(pool: Pool, transferId: number, answer: Answer, network: Network = steadyNetwork) {
  await inTx(pool, async (tx) => {
    const transfer = await lockTransfer(tx, transferId)
    if (transfer.state !== 'AWAITING_CUSTOMER') throw new NotAsked('There is nothing to decide on this transfer now')
    const { rows: found } = await tx.query<{ asset: Asset; options: Choice[] }>(
      'SELECT asset, options FROM impediments WHERE transfer_id = $1 ORDER BY asset', [transferId])

    const choices = found.map(({ asset, options }) => {
      const choice: Choice | undefined = answer === 'cancel' ? 'cancel' : answer[asset]
      // One investment cannot cancel the move by itself: that would leave the others half decided.
      const allowed = answer === 'cancel' || choice !== 'cancel'
      if (!choice || !allowed || !options.includes(choice)) throw new BadAnswer(`Choose what happens to ${ASSETS[asset].name}`)
      return { asset, choice }
    })
    const chosen = (wanted: Choice) => choices.filter((c) => c.choice === wanted).map((c) => c.asset)

    // The list Northgate sent, without what cannot move.
    const list = await tx.query<{ payload: { positions: Quantity[] } }>(
      `SELECT payload FROM inbox WHERE transfer_id = $1 AND type = 'ASSET_LIST'`, [transferId])
    const positions = list.rows[0]!.payload.positions.filter((p) => !found.some((f) => f.asset === p.asset))
    if (answer !== 'cancel' && positions.length === 0 && chosen('sell').length === 0) {
      throw new BadAnswer('That would leave nothing to move. Cancel the move instead')
    }

    for (const { asset, choice } of choices) {
      await tx.query('UPDATE impediments SET choice = $3, decided_at = $4 WHERE transfer_id = $1 AND asset = $2',
        [transferId, asset, choice, transfer.sim_now])
    }
    await audit(tx, transfer, {
      actor: transfer.customer_name, action: 'customer_decided',
      detail: answer === 'cancel' ? 'cancel the move'
        : choices.map((c) => `${CHOSE[c.choice]} ${ASSETS[c.asset].name}`).join(', '),
    })

    if (answer === 'cancel') {
      await setState(tx, transfer, 'CANCELLED')
      await send(tx, transfer, [{ type: 'TRANSFER_CANCELLED', payload: {} }], network)
    } else {
      await setState(tx, transfer, 'LIST_CONFIRMED') // nothing stands in the way any more
      await send(tx, transfer, [{
        type: 'DELIVERY_INSTRUCTION', payload: { positions, sell: chosen('sell'), leave: chosen('leave') },
      }], network)
    }
  })
}
