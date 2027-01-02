import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyDatabase, DATABASE_URL, dropDatabase, listDatabases, openDatabase, openPool, withLock, type Pool } from '../src/db.ts'
import { limiter } from '../src/server/limits.ts'
import { DemoFull, sandboxVisits, whenReady, type SandboxOptions, type Visits } from '../src/server/visits.ts'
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

  it('drops abandoned copies when somebody new arrives, where no timer does it', async () => {
    const visits = await open({ idleMinutes: 60 })
    await visits.start()
    const [old] = await ours('copy')
    await age(61)
    await visits.start()
    const left = await ours('copy')
    expect(left).toHaveLength(1)
    expect(left).not.toContain(old)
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
    const page = await app.client().send('/../', { headers: { 'x-forwarded-for': '3.3.3.3' } })
    expect(page.status).toBe(429) // the page's own files count too
    expect((await app.client().get('/health')).status).toBe(200)
  })
})

describe('two servers on one database', () => {
  /** Runs `during` at the moment a copy has been made but not yet written down. */
  async function whileCopying(start: () => Promise<string>, during: () => Promise<void>) {
    const control = openPool(`${prefix}_visits`)
    const tx = await control.connect()
    await tx.query('BEGIN')
    await tx.query('LOCK TABLE visits IN SHARE MODE') // others can read it, but not write
    const before = (await ours('copy')).length
    const token = start()
    await vi.waitFor(async () => expect(await ours('copy')).toHaveLength(before + 1), { timeout: 10_000 })
    await during()
    await tx.query('COMMIT')
    tx.release()
    await control.end()
    return token
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('one can start while the other is still making a copy', async () => {
    const first = await open()
    let second!: ReturnType<typeof open>
    const token = await whileCopying(first.start, async () => {
      second = open()
      await pause(500) // long enough for it to find the copy, if nothing held it back
    })
    for (const server of [first, await second]) {
      expect(await countTransfers((await server.find(token))!.pool)).toBe(1)
    }
  })

  it('one can tidy up while the other is still making a copy', async () => {
    const [first, second] = [await open(), await open()]
    let tidied!: Promise<void>
    const token = await whileCopying(first.start, async () => {
      tidied = second.cleanUp()
      await pause(500)
    })
    await tidied
    expect(await countTransfers((await second.find(token))!.pool)).toBe(1)
  })

  it('both can start on an empty database, and the data is prepared once', async () => {
    let prepared = 0
    const slowly = async (pool: Pool) => { prepared++; await pause(300); await newTransfer(pool) }
    const servers = await Promise.all([open({ prepare: slowly }), open({ prepare: slowly })])
    expect(prepared).toBe(1)
    const token = await servers[0].start()
    expect(await countTransfers((await servers[1].find(token))!.pool)).toBe(1)
  })

  it('replace an old original once, while both take visitors', async () => {
    let prepared = 0
    const counting = async (pool: Pool) => { prepared++; await newTransfer(pool) }
    const [a, b] = [await open({ prepare: counting }), await open({ prepare: counting })]
    await ageOriginal()
    const [, , ...tokens] = await Promise.all([a.refreshIfOld(), b.refreshIfOld(), a.start(), b.start()])
    expect(prepared).toBe(2) // once at the start, and once now
    for (const token of tokens) expect(await countTransfers((await a.find(token as string))!.pool)).toBe(1)
  })

  it('keep to one limit between them', async () => {
    const [a, b] = [await open({ most: 3 }), await open({ most: 3 })]
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).start()))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(results.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof DemoFull)).toBe(true)
    expect(await ours('copy')).toHaveLength(3)
  })

  it('carry on when the one holding the lock is cut off', async () => {
    const pool = await openDatabase(`${prefix}_new`)
    const holder = withLock(pool, 2, () => pause(300))
    const failed = expect(holder).rejects.toThrow()
    await pause(100)
    const other = withLock(pool, 2, async () => 'done')
    await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
    expect(await other).toBe('done')
    await failed
    await pool.end()
  })

  it('can both open a database that does not exist yet', async () => {
    const pools = await Promise.all(Array.from({ length: 4 }, () => openDatabase(`${prefix}_new`)))
    expect(await countTransfers(pools[0]!)).toBe(0)
    await Promise.all(pools.map((pool) => pool.end()))
  })
})

describe('a server whose data is not ready yet', () => {
  it('shows the first page at once, and a visitor who signs in waits', async () => {
    let ready!: (visits: Visits) => void
    const app = await serve(whenReady(() => new Promise((resolve) => { ready = resolve })))
    closers.unshift(app.close)
    expect((await app.client().get('/health')).status).toBe(200)
    expect((await app.client().get('/session')).body.person).toBeNull()
    const visitor = app.client()
    const signingIn = visitor.post('/session', { as: 'Priya Nair' })
    ready(await open())
    expect((await signingIn).status).toBe(200)
    expect((await visitor.get('/transfers?show=all')).body.rows).toHaveLength(1)
  })

  it('wakes the database once the page asks who is signed in, and not before', async () => {
    const opened = vi.fn(() => open())
    const app = await serve(whenReady(opened))
    closers.unshift(app.close)
    const robot = app.client()
    await robot.get('/health')
    await robot.get('/wp-login.php')
    expect(opened).not.toHaveBeenCalled()
    await robot.get('/session')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('prepares new data when somebody opens the page a day later, where no timer does it', async () => {
    const visits = await open()
    const app = await serve(whenReady(async () => visits))
    closers.unshift(app.close)
    const prepared = vi.spyOn(visits, 'wake')
    await app.client().get('/session')
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledTimes(1))
  })

  it('tries again if the data could not be prepared', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const opened = vi.fn(() => open()).mockRejectedValueOnce(new Error('the database is still waking up'))
    const app = await serve(whenReady(opened))
    closers.unshift(app.close)
    const visitor = app.client()
    expect((await visitor.post('/session', { as: 'Priya Nair' })).status).toBe(500)
    expect((await visitor.post('/session', { as: 'Priya Nair' })).status).toBe(200)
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
