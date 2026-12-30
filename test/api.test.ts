import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dropDatabase } from '../src/db.ts'
import { customerMessage } from '../src/server/customer.ts'
import type { TransferView } from '../src/server/view.ts'
import type { Queue } from '../src/server/queue.ts'
import { sharedVisits, type Visits } from '../src/server/visits.ts'
import { expectMoved, newTransfer, serve, useTestDatabase } from './helpers.ts'

const db = useTestDatabase()
const control = `test_${randomUUID().slice(0, 8)}_visits`
let visits: Visits
let app: Awaited<ReturnType<typeof serve>>
let priya: Awaited<ReturnType<typeof app.as>>
beforeAll(async () => {
  visits = await sharedVisits(control, db.pool)
  app = await serve(visits)
  priya = await app.as('Priya Nair')
})
afterAll(async () => {
  await app.close()
  await visits.close()
  await dropDatabase(control)
})

const post = (path: string, body: unknown) => priya.post(path, body)
const get = async (path: string): Promise<TransferView> => (await priya.get(path)).body
const getQueue = async (query = ''): Promise<Queue> => (await priya.get(`/transfers${query}`)).body

describe('who may do what', () => {
  it('shows nothing to someone who has not signed in', async () => {
    const id = await newTransfer(db.pool)
    const stranger = app.client()
    expect((await stranger.get('/session')).body.person).toBeNull()
    for (const path of ['/transfers', `/transfers/${id}`, '/my-transfer']) expect((await stranger.get(path)).status).toBe(401)
    expect((await stranger.post('/transfers', {})).status).toBe(401)
    expect((await stranger.send('/transfers', { headers: { cookie: 'visit=made-up' } })).status).toBe(401)
  })

  it('lets a customer read and answer for their own transfer, and nothing else', async () => {
    const { id } = (await post('/transfers', { snag: true })).body
    const other = await newTransfer(db.pool, [{ type: 'WRONG_QUANTITY', nth: 2, how: 'zero_lost' }])
    await post(`/transfers/${id}/clock`, { to: 'attention' })
    const broken: TransferView = (await post(`/transfers/${other}/clock`, { to: 'attention' })).body
    const customer = await app.as('customer', id)

    const own = (await customer.get('/my-transfer')).body
    expect(Object.keys(own).sort()).toEqual(['customer', 'id', 'view']) // no books, breaks or audit trail
    expect(own.id).toBe(id)
    const forbidden = [
      customer.get('/transfers'), customer.get(`/transfers/${id}`), customer.get(`/transfers/${other}`),
      customer.post('/transfers', {}), customer.post('/busy-week', {}), customer.post(`/transfers/${id}/clock`, { to: 'next_day' }),
      customer.post(`/transfers/${id}/faults`, { type: 'LATE_DIVIDEND' }), customer.post(`/breaks/${broken.breaks[0]!.id}/wording`, {}),
      customer.post(`/breaks/${broken.breaks[0]!.id}/decision`, { decision: 'approve' }),
    ]
    expect((await Promise.all(forbidden)).map((r) => r.status)).toEqual(forbidden.map(() => 403))
    expect((await post('/my-transfer/answer', { answer: 'cancel' })).status).toBe(403) // nor staff for the customer
    expect((await get(`/transfers/${other}`)).breaks[0]!.status).toBe('open')
  })

  it('signs with the name of whoever is signed in, whatever the request says', async () => {
    const id = await newTransfer(db.pool, [{ type: 'MISSING_POSITION', nth: 1 }]) // $9,888, so two people
    const view: TransferView = (await post(`/transfers/${id}/clock`, { to: 'attention' })).body
    const path = `/breaks/${view.breaks[0]!.id}/decision`
    expect((await post(path, { decision: 'approve' })).body.outcome).toBe('first_approval')
    expect((await post(path, { decision: 'approve', actor: 'Tom Alvarez' })).body.outcome).toBe('needs_someone_else')
    expect((await get(`/transfers/${id}`)).breaks[0]!.signedBy).toEqual(['Priya Nair'])
    const tom = await app.as('Tom Alvarez')
    expect((await tom.post(path, { decision: 'approve' })).body.outcome).toBe('approved')
  })

  it('forgets who it was after signing out', async () => {
    const client = await app.as('Tom Alvarez')
    expect((await client.get('/transfers')).status).toBe(200)
    await client.post('/session', { as: null })
    expect((await client.get('/transfers')).status).toBe(401)
  })

  it('refuses a customer who does not exist', async () => {
    expect((await app.client().post('/session', { as: 'customer', transfer: 999_999 })).status).toBe(404)
    expect((await app.client().post('/session', { as: 'customer', transfer: '1 OR 1=1' })).status).toBe(400)
  })
})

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

    const approve = { decision: 'approve' }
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
    const approve = () => post(`/breaks/${view.breaks[0]!.id}/decision`, { decision: 'approve' })
    expect((await approve()).body).toEqual({ outcome: 'first_approval' })

    const queue = await getQueue()
    const finished = await getQueue('?show=finished')
    const mine = [...queue.rows, ...finished.rows].filter((row) => [small, large, fine].includes(row.id))
    expect(mine.map((row) => [row.id, row.need, row.value])).toEqual([
      [large, 'second_approval', '$9,888.00'], [small, 'approval', '$1,480.35'], [fine, null, null]])
    expect(mine[0]!.breaks[0]!.signedBy).toEqual(['Priya Nair'])
    expect(mine[2]!.deadline?.status).toBe('met')
    expect(queue.rows.every((row) => row.need !== null)).toBe(true)
    expect(queue.totals.waiting).toBe(queue.rows.length)
  })

  it('fills the queue with a busy week whose records all check out', async () => {
    const before = await getQueue()
    const { status, body } = await post('/busy-week', {})
    expect(status).toBe(201)
    expect(body).toEqual({ added: 24 })
    const after = await getQueue()
    expect(after.counts.all - before.counts.all).toBe(24)
    expect(after.totals.waiting).toBeGreaterThan(before.totals.waiting)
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
    const queue = await getQueue('?show=customer')
    expect(queue.rows.find((row) => row.id === id)).toMatchObject({ need: null, deadline: null }) // staff cannot act

    const customer = await app.as('customer', id)
    for (const answer of [undefined, null, 'sell', [], { ELMF: 'sell' }, { ELMF: 'cancel', FIRG: 'leave' }]) {
      expect((await customer.post('/my-transfer/answer', { answer })).status).toBe(400)
    }
    const answer = { ELMF: 'sell', FIRG: 'leave' }
    const { view } = (await customer.post('/my-transfer/answer', { answer })).body
    expect(view.question).toBeNull()
    expect(view.message).toMatch(/passed your choice on/)
    expect((await customer.post('/my-transfer/answer', { answer })).status).toBe(409)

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
    expect((await post('/breaks/999999/decision', { decision: 'approve' })).status).toBe(404)
    expect((await post('/session', { as: 'Mallory' })).status).toBe(400)
    expect((await post('/breaks/1/decision', { decision: 'reject', reason: ' ' })).status).toBe(400)
    expect((await priya.send(`/transfers/${id}/clock`, { method: 'POST', body: '{"to":"next_day"}' })).status).toBe(400)
    expect((await priya.get('/nothing')).status).toBe(404)
    for (const query of ['show=nope', 'page=0', 'page=1.5', 'page=99999999', 'find=a&find=b', `find=${'x'.repeat(81)}`, 'find=%00']) {
      expect((await priya.get(`/transfers?${query}`)).status).toBe(400)
    }
  })

  it('refuses faults that can no longer happen', async () => {
    const id = await newTransfer(db.pool)
    await post(`/transfers/${id}/clock`, { to: 'attention' })
    const late = await post(`/transfers/${id}/faults`, { type: 'MISSING_POSITION' })
    expect(late).toMatchObject({ status: 409, body: { error: 'Too late: everything has already been sent' } })
  })
})

it('tells the customer about a late dividend without calling it a mismatch', () => {
  expect(customerMessage('RECONCILING', ['LATE_DIVIDEND'])).toMatch(/dividend was paid to your old account/)
  expect(customerMessage('RECONCILING', ['LATE_DIVIDEND', 'WRONG_QUANTITY'])).toMatch(/does not match/)
  expect(customerMessage('ACCEPTED', ['STUCK_TRANSFER'])).toMatch(/longer than usual/)
})
