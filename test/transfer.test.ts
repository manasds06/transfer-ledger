import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { passTime, runUntilAttention } from '../src/service.ts'
import { advanceTo, deliverNext, steadyNetwork, type Network } from '../src/transfer/simulator.ts'
import { awaitedMessage, decide, PROTOCOL, STEPS, type MessageType } from '../src/transfer/stateMachine.ts'
import { addHours } from '../src/transfer/transfers.ts'
import { balanceMap, expectMoved, getBreaks, getTransfer, newTransfer, START, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()

describe('state machine', () => {
  it('each protocol message moves exactly one state, one step forward', () => {
    for (const [type, { from, to }] of Object.entries(PROTOCOL)) {
      for (const state of STEPS) {
        const decision = decide(state, type as MessageType)
        if (state === from) expect(decision).toEqual({ kind: 'move', to })
        else expect(decision.kind).toBe(STEPS.indexOf(state) < STEPS.indexOf(from) ? 'too_early' : 'stale')
      }
      expect(STEPS.indexOf(to)).toBe(STEPS.indexOf(from) + 1)
      expect(awaitedMessage(from)).toBe(type)
    }
  })

  it('sends nothing on from a transfer that is cancelled or waiting for its customer', () => {
    for (const type of Object.keys(PROTOCOL) as MessageType[]) {
      expect(decide('CANCELLED', type).kind).toBe('stale')
      expect(decide('AWAITING_CUSTOMER', type).kind).not.toBe('move')
    }
    expect(decide('CANCELLED', 'DELIVERY').kind).toBe('stale')
    expect(awaitedMessage('AWAITING_CUSTOMER')).toBeNull()
  })

  it('takes deliveries in any state after they were sent, and never before', () => {
    expect(STEPS.map((s) => decide(s, 'DELIVERY').kind))
      .toEqual(['too_early', 'too_early', 'too_early', 'accept', 'accept', 'accept'])
  })
})

describe('a transfer', () => {
  it('goes from requested to completed and moves everything', async () => {
    const id = await newTransfer(db.pool)
    await runUntilAttention(db.pool, id)
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    expect(await getBreaks(db.pool, id)).toEqual([])
    await expectMoved(db.pool, id)
  })

  it('ends the same whatever the delays, order and repeats', async () => {
    const delays = fc.array(fc.integer({ min: 0, max: 23 }), { minLength: 12, maxLength: 12 })
    const repeats = fc.array(fc.boolean(), { minLength: 12, maxLength: 12 })
    await fc.assert(fc.asyncProperty(delays, repeats, async (delay, repeat) => {
      let sent = 0
      const network: Network = {
        delayHours: () => delay[sent++ % delay.length]!,
        redelivers: () => repeat[sent % repeat.length]!,
      }
      const id = await newTransfer(db.pool, [], network)
      await runUntilAttention(db.pool, id, network)
      expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
      expect(await getBreaks(db.pool, id)).toEqual([]) // no false alarms along the way either
      await expectMoved(db.pool, id)
    }), { numRuns: 40 })
  })

  it('puts a message that arrives too early back in the queue', async () => {
    const id = await newTransfer(db.pool)
    const { rows } = await db.pool.query(
      `INSERT INTO messages VALUES (gen_random_uuid(), $1, 'northgate', 'harbour', 'DELIVERY_COMPLETE', '{}', $2) RETURNING id`,
      [id, START])
    await db.pool.query(
      `INSERT INTO wire (message_id, transfer_id, payload, arrives_at, status) VALUES ($1, $2, '{}', $3, 'queued')`,
      [rows[0].id, id, START])
    await advanceTo(db.pool, id, addHours(START, 1))
    expect((await getTransfer(db.pool, id)).state).toBe('REQUESTED')
    await runUntilAttention(db.pool, id)
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    await expectMoved(db.pool, id)
  })

  it('includes a dividend paid before the account was sent', async () => {
    const id = await newTransfer(db.pool)
    const { rows } = await db.pool.query(
      `INSERT INTO messages VALUES (gen_random_uuid(), $1, 'issuer', 'northgate', 'DIVIDEND_PAID', $2, $3) RETURNING id, payload`,
      [id, { asset: 'CAD', amount: '4250', paidBy: 'Alder Rail' }, START])
    await db.pool.query(
      `INSERT INTO wire (message_id, transfer_id, payload, arrives_at, status) VALUES ($1, $2, $3, $4, 'queued')`,
      [rows[0].id, id, rows[0].payload, addHours(START, 3)]) // after the asset list, before delivery
    await runUntilAttention(db.pool, id)
    expect(await getBreaks(db.pool, id)).toEqual([])
    await expectMoved(db.pool, id, 4_250n)
  })

  it('loses nothing if the process stops while handling a message', async () => {
    const id = await newTransfer(db.pool)
    const crashing: Network = { ...steadyNetwork, delayHours: () => { throw new Error('crash') } }
    await advanceTo(db.pool, id, addHours(START, 4)) // up to the delivery instruction
    const before = await balanceMap(db.pool, id)
    // Handling the instruction posts to the ledger, then fails while sending the replies.
    await expect(deliverNext(db.pool, id, addHours(START, 6), crashing)).rejects.toThrow('crash')
    expect(await balanceMap(db.pool, id)).toEqual(before)
    expect((await getTransfer(db.pool, id)).state).toBe('LIST_CONFIRMED')
    await runUntilAttention(db.pool, id)
    await expectMoved(db.pool, id)
  })

  it('is safe when two people advance it at the same moment', async () => {
    const id = await newTransfer(db.pool)
    for (let i = 0; i < 8; i++) {
      await Promise.all([1, 2, 3].map(() => passTime(db.pool, id, 6)))
    }
    expect((await getTransfer(db.pool, id)).state).toBe('COMPLETED')
    expect(await getBreaks(db.pool, id)).toEqual([])
    await expectMoved(db.pool, id)
  })
})
