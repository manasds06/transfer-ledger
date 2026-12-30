import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.ts'
import { customerMessage } from '../src/server/customer.ts'
import type { TransferView } from '../src/server/view.ts'
import type { Queue } from '../src/server/queue.ts'
import { expectMoved, newTransfer, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()
let server: Server
let base: string
beforeAll(async () => {
  server = createApp(db.pool).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
})
afterAll(() => { server.close() })

async function post(path: string, body: unknown) {
  const res = await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
const get = async (path: string): Promise<TransferView> => (await fetch(base + path)).json()

describe('the api', () => {
  it('runs the whole demo: fault, break, double-clicked approval, completed', async () => {
    const id = await newTransfer(db.pool)
    expect((await post(`/transfers/${id}/faults`, { type: 'WRONG_QUANTITY' })).status).toBe(200)
    const broken: TransferView = (await post(`/transfers/${id}/clock`, { to: 'attention' })).body
    expect(broken.breaks).toMatchObject([{ type: 'WRONG_QUANTITY', status: 'open', fix: { kind: 'post' } }])
    expect(broken.books.filter((row) => row.status === 'off')).toHaveLength(1)
    expect(broken.customerView.message).toMatch(/correcting it/)
    // The customer is never shown the wrong 4.55, only what was sent, marked as being checked.
    expect(broken.customerView.holdings).toContainEqual({ name: 'Birch Energy', amount: '45.5 shares', status: 'checking' })
    expect(JSON.stringify(broken.customerView)).not.toContain('4.55')

    const approve = { decision: 'approve', actor: 'Priya Nair' }
    const results = await Promise.all([1, 2].map(() => post(`/breaks/${broken.breaks[0]!.id}/decision`, approve)))
    expect(results.map((r) => r.body.outcome).sort()).toEqual(['already_decided', 'approved'])

    const fixed = await get(`/transfers/${id}`)
    expect(fixed.state).toBe('COMPLETED')
    expect(fixed.books.every((row) => row.status === 'match' && row.northgateHolds.replace('.00', '') === '0')).toBe(true)
    expect(fixed.records).toMatchObject({ problem: null })
    expect(fixed.customerView.holdings.every((h) => h.status === 'arrived')).toBe(true)
    expect(fixed.breaks[0]!.decision!.by).toBe('Priya Nair')
    await expectMoved(db.pool, id)
  })

  it('shows goods on the way as in transit, not as a problem', async () => {
    const id = await newTransfer(db.pool)
    for (let i = 0; i < 3; i++) await post(`/transfers/${id}/clock`, { to: 'next_message' })
    const view = await get(`/transfers/${id}`)
    expect(view.state).toBe('DELIVERING')
    expect(view.books.every((row) => row.status === 'in_transit')).toBe(true)
    expect(view.breaks).toEqual([])
  })

  it('puts transfers that need a person first, with what they are worth', async () => {
    const small = await newTransfer(db.pool, [{ type: 'WRONG_QUANTITY', nth: 2, how: 'zero_lost' }]) // BRCH
    const large = await newTransfer(db.pool, [{ type: 'MISSING_POSITION', nth: 1 }])                  // 120 ALDR
    const fine = await newTransfer(db.pool)
    for (const id of [small, large, fine]) await post(`/transfers/${id}/clock`, { to: 'attention' })
    const view = await get(`/transfers/${large}`)
    expect(view.breaks[0]).toMatchObject({ value: '$9,888.00', approvalsNeeded: 2, signedBy: [] })
    const approve = () => post(`/breaks/${view.breaks[0]!.id}/decision`, { decision: 'approve', actor: 'Priya Nair' })
    expect((await approve()).body).toEqual({ outcome: 'first_approval' })

    const queue: Queue = await (await fetch(`${base}/transfers`)).json()
    const mine = queue.rows.filter((row) => [small, large, fine].includes(row.id))
    expect(mine.map((row) => [row.id, row.need, row.value])).toEqual([
      [large, 'second_approval', '$9,888.00'], [small, 'approval', '$1,480.35'], [fine, null, null]])
    expect(mine[0]!.breaks[0]!.signedBy).toEqual(['Priya Nair'])
    expect(mine[2]!.deadline?.status).toBe('met')
    expect(queue.totals.waiting).toBe(queue.rows.filter((row) => row.need).length)
  })

  it('fills the queue with a busy week whose records all check out', async () => {
    const before: Queue = await (await fetch(`${base}/transfers`)).json()
    const { status, body } = await post('/busy-week', {})
    expect(status).toBe(201)
    expect(body.rows.length - before.rows.length).toBe(24)
    expect(body.totals.waiting).toBeGreaterThan(before.totals.waiting)
    const checks = await db.pool.query('SELECT v.problem FROM transfers t, verify_chain(t.id) v')
    expect(checks.rows.every((row) => row.problem === null)).toBe(true)
  })

  it('asks the customer, says what each choice means, and does what they chose', async () => {
    const { id } = (await post('/transfers', { snag: true })).body
    const asked: TransferView = (await post(`/transfers/${id}/clock`, { to: 'attention' })).body
    expect(asked).toMatchObject({ state: 'AWAITING_CUSTOMER', deadline: null, breaks: [] })
    expect(asked.customerView.headline).toBe('We need a decision from you')
    expect(asked.customerView.question!.map((q) => [q.name, q.options.map((o) => o.choice)])).toEqual([
      ['Elm Growth Fund', ['sell', 'leave', 'cancel']], ['Fir Term Deposit', ['leave', 'cancel']]])
    const queue: Queue = await (await fetch(`${base}/transfers`)).json()
    expect(queue.rows.find((row) => row.id === id)).toMatchObject({ need: null, deadline: null }) // staff cannot act

    for (const answer of [undefined, null, 'sell', [], { ELMF: 'sell' }, { ELMF: 'cancel', FIRG: 'leave' }]) {
      expect((await post(`/transfers/${id}/answer`, { answer })).status).toBe(400)
    }
    const answer = { ELMF: 'sell', FIRG: 'leave' }
    const { customerView } = (await post(`/transfers/${id}/answer`, { answer })).body
    expect(customerView.question).toBeNull()
    expect(customerView.message).toMatch(/passed your choice on/)
    expect((await post(`/transfers/${id}/answer`, { answer })).status).toBe(409)

    const done: TransferView = (await post(`/transfers/${id}/clock`, { to: 'attention' })).body
    expect(done.state).toBe('COMPLETED')
    expect(done.customerView.message).toMatch(/Fir Term Deposit stayed at Northgate/)
    expect(done.books.filter((b) => b.status !== 'match').map((b) => [b.asset, b.status])).toEqual([['ELMF', 'sold'], ['FIRG', 'stays']])
    expect(done.records.problem).toBeNull()
  })

  it('refuses bad input with a clear message', async () => {
    const id = await newTransfer(db.pool)
    expect((await post(`/transfers/${id}/faults`, { type: 'NOPE' })).status).toBe(400)
    expect((await post('/transfers/abc/clock', { to: 'next_day' })).status).toBe(400)
    expect((await post('/transfers/999999/clock', { to: 'next_day' })).status).toBe(404)
    expect((await post('/breaks/999999/decision', { decision: 'approve', actor: 'Tom Alvarez' })).status).toBe(404)
    expect((await post('/breaks/1/decision', { decision: 'approve', actor: 'Mallory' })).status).toBe(400)
    expect((await post('/breaks/1/decision', { decision: 'reject', actor: 'Tom Alvarez', reason: ' ' })).status).toBe(400)
    expect((await fetch(`${base}/transfers/${id}/clock`, { method: 'POST', body: '{"to":"next_day"}' })).status).toBe(400)
    expect((await fetch(`${base}/nothing`)).status).toBe(404)
  })

  it('refuses faults that can no longer happen', async () => {
    const id = await newTransfer(db.pool)
    await post(`/transfers/${id}/clock`, { to: 'attention' })
    const late = await post(`/transfers/${id}/faults`, { type: 'MISSING_POSITION' })
    expect(late).toEqual({ status: 409, body: { error: 'Too late: everything has already been sent' } })
  })
})

it('tells the customer about a late dividend without calling it a mismatch', () => {
  expect(customerMessage('RECONCILING', ['LATE_DIVIDEND'])).toMatch(/dividend was paid to your old account/)
  expect(customerMessage('RECONCILING', ['LATE_DIVIDEND', 'WRONG_QUANTITY'])).toMatch(/does not match/)
  expect(customerMessage('ACCEPTED', ['STUCK_TRANSFER'])).toMatch(/longer than usual/)
})
