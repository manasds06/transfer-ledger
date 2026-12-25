import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.ts'
import { customerMessage, type TransferView } from '../src/server/view.ts'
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
    expect(broken.customerMessage).toMatch(/correcting it/)

    const approve = { decision: 'approve', actor: 'Priya Nair' }
    const results = await Promise.all([1, 2].map(() => post(`/breaks/${broken.breaks[0]!.id}/decision`, approve)))
    expect(results.map((r) => r.body.outcome).sort()).toEqual(['already_decided', 'approved'])

    const fixed = await get(`/transfers/${id}`)
    expect(fixed.state).toBe('COMPLETED')
    expect(fixed.books.every((row) => row.status === 'match' && row.northgateHolds.replace('.00', '') === '0')).toBe(true)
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
