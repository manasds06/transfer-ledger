import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyDatabase, DATABASE_URL, dropDatabase, listDatabases, openPool, type Pool } from '../src/db.ts'
import { limiter } from '../src/server/limits.ts'
import { DemoFull, sandboxVisits, type SandboxOptions } from '../src/server/visits.ts'
import { newTransfer, serve } from './helpers.ts'

let prefix: string
let closers: (() => Promise<unknown>)[]
beforeEach(() => {
  prefix = `test_${randomUUID().slice(0, 8)}`
  closers = []
})
afterEach(async () => {
  for (const close of closers) await close()
  for (const name of await listDatabases()) if (name.startsWith(prefix)) await dropDatabase(name)
})

const ours = async (part: string) => (await listDatabases()).filter((name) => name.startsWith(`${prefix}_${part}`))
const prepare = async (pool: Pool) => { await newTransfer(pool) }

async function open(options: Partial<SandboxOptions> = {}) {
  const visits = await sandboxVisits({ prefix, prepare, most: 5, ...options })
  let closed = false
  const close = async () => { if (!closed) { closed = true; await visits.close() } }
  closers.push(close)
  return { ...visits, close }
}
/** Pretends that everybody was last seen this long ago. */
async function age(minutes: number) {
  const control = openPool(`${prefix}_visits`)
  await control.query('UPDATE visits SET last_seen = now() - make_interval(mins => $1)', [minutes])
  await control.end()
}
async function ageOriginal() {
  const control = openPool(`${prefix}_visits`)
  await control.query(`UPDATE originals SET made_at = now() - interval '25 hours'`)
  await control.end()
}
const countTransfers = async (pool: Pool) => (await pool.query('SELECT count(*)::int AS n FROM transfers')).rows[0].n

describe('the public demo', () => {
  it('gives each visitor their own copy, with the ledger rules still in force', async () => {
    const visits = await open()
    const app = await serve(visits)
    closers.unshift(app.close)
    const [a, b] = await Promise.all([app.as('Priya Nair'), app.as('Priya Nair')])
    await a!.post('/transfers', {})
    await a!.post('/transfers/1/clock', { to: 'next_day' })
    expect((await a!.get('/transfers?show=all')).body.rows).toHaveLength(2)
    expect((await b!.get('/transfers?show=all')).body.rows).toHaveLength(1)
    expect((await b!.get('/transfers/2')).status).toBe(404)
    expect((await b!.get('/transfers/1')).body.state).toBe('REQUESTED')
    expect((await a!.get('/transfers/1')).body.state).not.toBe('REQUESTED')

    const [copy] = await ours('copy')
    const pool = openPool(copy!)
    await expect(pool.query('UPDATE entries SET memo = $1', ['x'])).rejects.toThrow()
    await pool.end()
  })

  it('drops a copy once its visitor has been away, and tells them so', async () => {
    const visits = await open({ idleMinutes: 60 })
    const [away, here] = [await visits.start(), await visits.start()]
    await age(61)
    expect(await visits.find(here)).not.toBeNull() // being here counts as being seen
    await visits.cleanUp()
    expect(await visits.find(away)).toBeNull()
    expect(await countTransfers((await visits.find(here))!.pool)).toBe(1)
    expect(await ours('copy')).toHaveLength(1)
  })

  it('when full, makes room by dropping an idle copy but never one in use', async () => {
    const visits = await open({ most: 2, busyMinutes: 15 })
    await Promise.all([visits.start(), visits.start()])
    await expect(visits.start()).rejects.toThrow(DemoFull)
    await age(16)
    await visits.start()
    expect(await ours('copy')).toHaveLength(2)
  })

  it('keeps to the limit when many arrive at once', async () => {
    const visits = await open({ most: 3 })
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => visits.start()))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(await ours('copy')).toHaveLength(3)
  })

  it('picks up where it was after a restart, and drops what a crash left behind', async () => {
    const first = await open()
    const token = await first.start()
    await newTransfer((await first.find(token))!.pool)
    await first.close()
    await copyDatabase(`${prefix}_original`, `${prefix}_copy_leftover`)

    const second = await open({ prepare: async () => { throw new Error('should not prepare again') } })
    expect(await countTransfers((await second.find(token))!.pool)).toBe(2)
    expect(await ours('copy')).toHaveLength(1)
  })

  it('replaces the original without disturbing anyone', async () => {
    let round = 0
    const visits = await open({ prepare: async (pool) => { for (let i = 0; i <= round; i++) await newTransfer(pool) } })
    const before = await visits.start()
    round = 1
    await visits.refreshIfOld() // too soon, so nothing changes
    await ageOriginal()
    const [, during] = await Promise.all([visits.refreshIfOld(), visits.start()])
    const after = await visits.start()
    const count = async (token: string) => countTransfers((await visits.find(token))!.pool)
    expect([await count(before), await count(during), await count(after)]).toEqual([1, 1, 2])
  })

  it('prepares a new original at the start if the server slept past its day', async () => {
    await (await open()).close()
    await ageOriginal()
    let prepared = 0
    await open({ prepare: async () => { prepared++ } })
    expect(prepared).toBe(1)
  })

  it('stores only a hash of the cookie, which scripts cannot read and other sites cannot send', async () => {
    const visits = await open()
    const app = await serve(visits, { demo: { copiesPerHour: 9, requestsPerMinute: 99, proxies: 1 } })
    closers.unshift(app.close)
    const { setCookie } = await app.client().post('/session', { as: 'Priya Nair' })
    expect(setCookie).toMatch(/HttpOnly/)
    expect(setCookie).toMatch(/Secure/)
    expect(setCookie).toMatch(/SameSite=Lax/)
    const token = /visit=([^;]+)/.exec(setCookie!)![1]!
    const control = openPool(`${prefix}_visits`)
    const { rows } = await control.query('SELECT v::text AS row FROM visits v')
    await control.end()
    expect(rows[0].row).not.toContain(token)
    expect(rows[0].row).not.toContain(Buffer.from(token).toString('hex'))
  })

  it('limits how many copies and requests one address can ask for', async () => {
    const visits = await open()
    const app = await serve(visits, { demo: { copiesPerHour: 2, requestsPerMinute: 8, proxies: 1 } })
    closers.unshift(app.close)
    const from = (ip: string) => app.client().post('/session', { as: 'Priya Nair' }, { 'x-forwarded-for': ip })
    expect([(await from('1.1.1.1')).status, (await from('1.1.1.1')).status, (await from('1.1.1.1')).status]).toEqual([200, 200, 429])
    // A visitor can put anything in front, but only the last address, added by the host, counts.
    expect((await from('9.9.9.9, 1.1.1.1')).status).toBe(429)
    expect((await from('2.2.2.2')).status).toBe(200)
    const many = await Promise.all(Array.from({ length: 10 }, () => app.client().send('/session', { headers: { 'x-forwarded-for': '3.3.3.3' } })))
    expect(many.filter((r) => r.status === 429)).toHaveLength(2)
    expect((await app.client().get('/health')).status).toBe(200)
  })
})

it('works for a database owner who is not a superuser, as on a hosted database', async () => {
  const role = `${prefix}_owner`
  const admin = new pg.Client({ connectionString: DATABASE_URL })
  await admin.connect()
  await admin.query(`CREATE ROLE ${role} LOGIN CREATEDB CREATEROLE PASSWORD 'test'`)
  await admin.query(`GRANT reconciler TO ${role} WITH ADMIN OPTION, SET FALSE`) // what creating the role gives its creator
  const url = new URL(DATABASE_URL)
  url.username = role
  url.password = 'test'
  try {
    // The connection address is read once, at the start, so this needs a process of its own.
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const code = `
      import { sandboxVisits } from './src/server/visits.ts'
      import { createTransfer } from './src/transfer/simulator.ts'
      import { runUntilAttention } from './src/service.ts'
      const visits = await sandboxVisits({ prefix: '${prefix}', most: 2, prepare: async (pool) => {
        await createTransfer(pool, { customer: 'A', startsAt: new Date(), holdings: [{ asset: 'CAD', amount: 100n }] }) } })
      const { pool } = await visits.find(await visits.start())
      await runUntilAttention(pool, 1)
      console.log((await pool.query('SELECT state, current_setting(\\'is_superuser\\') AS super FROM transfers')).rows[0])
      await visits.close()`
    const { stdout } = await promisify(execFile)('node', ['--input-type=module-typescript', '-e', code],
      { env: { ...process.env, DATABASE_URL: url.toString() } })
    expect(stdout).toContain(`{ state: 'COMPLETED', super: 'off' }`)
  } finally {
    for (const name of await listDatabases()) if (name.startsWith(prefix)) await dropDatabase(name)
    await admin.query(`DROP OWNED BY ${role}`)
    await admin.query(`DROP ROLE ${role}`)
    await admin.end()
  }
})

it('forgives everyone when the window is over', () => {
  let now = 0
  const allow = limiter(2, 1000, () => now)
  expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true])
  now = 1000
  expect(allow('a')).toBe(true)
})
