import { createHash, randomBytes } from 'node:crypto'
import { copyDatabase, dropDatabase, inTx, listDatabases, openDatabase, openPool, renameDatabase, withLock, type Pool } from '../db.ts'

/*
 * Who is signed in, and which data they see.
 *
 * On your own computer everybody shares one database. In the public demo each visitor gets a
 * private copy of a prepared one, which is dropped some time after they leave. A visitor's
 * requests only ever reach their own database, so no query has to remember to filter by visitor.
 */

export type Person =
  | { role: 'analyst'; name: string }
  | { role: 'customer'; name: string; transferId: number }

export type Visit = { id: Buffer; pool: Pool; person: Person | null }

export class DemoFull extends Error {}

export type Visits = {
  /** The visit a cookie belongs to, or null if there is none or it has expired. */
  find(token: string): Promise<Visit | null>
  /** Starts a visit and returns the token for its cookie. */
  start(): Promise<string>
  setPerson(visit: Visit, person: Person | null): Promise<void>
  /** Drops the copies nobody uses any more. */
  cleanUp(): Promise<void>
  close(): Promise<void>
  /** Somebody is looking at the page and will probably sign in: start getting the data ready. */
  wake?(): Promise<void> | void
}

/**
 * Opens the visits when they are first needed, so the server can answer at once. Requests that need them wait.
 * If opening fails, the next request tries again.
 */
export function whenReady(open: () => Promise<Visits>): Visits & { ready(): Promise<Visits> } {
  let opening: Promise<Visits> | undefined
  const ready = () => opening ??= open().catch((err: Error) => {
    opening = undefined
    throw err
  })
  return {
    ready,
    wake: () => {
      ready().then((visits) => visits.wake?.())
        .catch((err: Error) => console.error('the data could not be prepared:', err.message))
    },
    find: async (token) => (await ready()).find(token),
    start: async () => (await ready()).start(),
    setPerson: async (visit, person) => (await ready()).setPerson(visit, person),
    cleanUp: async () => (await ready()).cleanUp(),
    close: async () => { await (await opening)?.close() },
  }
}

/** Only the hash is stored, so reading the table does not let anyone take over a visit. */
const hash = (token: string) => createHash('sha256').update(token).digest()

async function openControl(name: string): Promise<Pool> {
  const control = await openDatabase(name, { max: 4 }, null)
  await inTx(control, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(1)')
    await tx.query(`CREATE TABLE IF NOT EXISTS visits (
      id        bytea PRIMARY KEY,
      database  text NOT NULL,
      person    jsonb,
      last_seen timestamptz NOT NULL DEFAULT now())`)
    // When the original was last prepared. Only the public demo uses it.
    await tx.query('CREATE TABLE IF NOT EXISTS originals (made_at timestamptz NOT NULL DEFAULT now())')
  })
  return control
}

type Row = { id: Buffer; database: string; person: Person | null; stale: boolean }

function readAndWrite(control: Pool, poolFor: (database: string) => Pool) {
  return {
    async find(token: string): Promise<Visit | null> {
      const { rows: [row] } = await control.query<Row>(
        `SELECT id, database, person, last_seen < now() - interval '1 minute' AS stale FROM visits WHERE id = $1`,
        [hash(token)])
      if (!row) return null
      if (row.stale) await control.query('UPDATE visits SET last_seen = now() WHERE id = $1', [row.id])
      return { id: row.id, pool: poolFor(row.database), person: row.person }
    },
    async setPerson(visit: Visit, person: Person | null) {
      await control.query('UPDATE visits SET person = $2 WHERE id = $1', [visit.id, person])
    },
    async save(database: string): Promise<string> {
      const token = randomBytes(32).toString('base64url')
      await control.query('INSERT INTO visits (id, database) VALUES ($1, $2)', [hash(token), database])
      return token
    },
  }
}

/** For your own computer: everyone who signs in shares `pool`. */
export async function sharedVisits(controlName: string, pool: Pool): Promise<Visits> {
  const control = await openControl(controlName)
  const { save, ...rest } = readAndWrite(control, () => pool)
  return {
    ...rest,
    start: () => save('shared'),
    async cleanUp() { await control.query(`DELETE FROM visits WHERE last_seen < now() - interval '30 days'`) },
    close: () => control.end(),
  }
}

export type SandboxOptions = {
  prefix: string                          // every database this makes starts with it
  prepare: (pool: Pool) => Promise<void>  // fills the original that visitors get copies of
  most: number                            // copies at once
  idleMinutes?: number                    // how long a copy is kept after its visitor was last seen
  busyMinutes?: number                    // when full, only copies idle this long make room for others
}

/** For the public demo: everyone who signs in gets a copy of their own. */
export async function sandboxVisits(options: SandboxOptions): Promise<Visits & { refreshIfOld(): Promise<void> }> {
  const { prefix, prepare, most, idleMinutes = 120, busyMinutes = 15 } = options
  const original = `${prefix}_original`
  const isCopy = (database: string) => database.startsWith(`${prefix}_copy_`)
  const control = await openControl(`${prefix}_visits`)
  const pools = new Map<string, Pool>()
  const poolFor = (database: string) => {
    let pool = pools.get(database)
    if (!pool) pools.set(database, pool = openPool(database, { max: 4, idleTimeoutMillis: 10_000 }))
    return pool
  }

  /** First a queue within this server, so that waiting takes up one connection. Then a lock shared with the others. */
  const waiting: Promise<unknown>[] = []
  function oneAtATime(lock: number) {
    waiting[lock] = Promise.resolve()
    return <T>(work: () => Promise<T>): Promise<T> => {
      const result = waiting[lock]!.then(() => withLock(control, lock, work))
      waiting[lock] = result.catch(() => {})
      return result
    }
  }
  // Making and dropping databases happens one at a time, so a copy is never taken from an original
  // that is being replaced, and a copy that is not written down yet is never taken for a leftover.
  const inTurn = oneAtATime(2)
  // Preparing an original is slow, so it has its own lock and visitors do not wait for it.
  const preparing = oneAtATime(3)

  async function drop(database: string) {
    await control.query('DELETE FROM visits WHERE database = $1', [database]) // first, so nobody is sent there
    await pools.get(database)?.end()
    pools.delete(database)
    await dropDatabase(database)
  }

  async function dropIdle(minutes: number, limit: number | null = null) {
    const { rows } = await control.query<{ database: string }>(
      'SELECT database FROM visits WHERE last_seen < now() - make_interval(mins => $1) ORDER BY last_seen LIMIT $2',
      [minutes, limit])
    for (const { database } of rows) await drop(database)
  }

  async function dropLeftovers() {
    const { rows } = await control.query<{ database: string }>('SELECT database FROM visits')
    const known = new Set(rows.map((row) => row.database))
    for (const database of await listDatabases()) if (isCopy(database) && !known.has(database)) await drop(database)
    for (const [database, pool] of pools) { // dropped by another server
      if (known.has(database)) continue
      pools.delete(database)
      await pool.end()
    }
  }

  /** Prepares a new original beside the old one, then swaps them, so visitors do not have to wait. */
  async function refreshOriginal() {
    const next = `${prefix}_next`
    await dropDatabase(next)
    const pool = await openDatabase(next)
    try {
      await prepare(pool)
    } finally {
      await pool.end() // Postgres only copies a database that nobody is connected to
    }
    await inTurn(async () => {
      await dropDatabase(original)
      await renameDatabase(next, original)
      await control.query('DELETE FROM originals')
      await control.query('INSERT INTO originals DEFAULT VALUES')
    })
  }

  /** The dates in the original are relative to the day it was made, so it is made again every day. */
  async function refreshIfOld() {
    const isFresh = async () => {
      const { rows } = await control.query(`SELECT 1 FROM originals WHERE made_at > now() - interval '1 day'`)
      return rows.length > 0 && (await listDatabases()).includes(original)
    }
    if (await isFresh()) return
    await preparing(async () => {
      if (!await isFresh()) await refreshOriginal() // another server may have done it while this one waited
    })
  }

  await inTurn(async () => {
    await dropLeftovers()
    // Left by an earlier run, perhaps of an older version: opening them brings their tables up to date.
    for (const database of await listDatabases()) {
      if (database === original || isCopy(database)) await (await openDatabase(database)).end()
    }
  })
  await refreshIfOld() // a host that sleeps between visitors may never run a daily timer

  const { save, ...rest } = readAndWrite(control, poolFor)
  return {
    ...rest,
    refreshIfOld,
    wake: refreshIfOld, // asking how old it is also wakes a database that sleeps
    start: () => inTurn(async () => {
      await dropIdle(idleMinutes) // where no timer does it
      const { rows } = await control.query<{ n: number }>('SELECT count(*)::int AS n FROM visits')
      if (rows[0]!.n >= most) await dropIdle(busyMinutes, 1)
      const { rows: after } = await control.query<{ n: number }>('SELECT count(*)::int AS n FROM visits')
      if (after[0]!.n >= most) throw new DemoFull('The demo is full right now. Try again in a few minutes')
      const database = `${prefix}_copy_${randomBytes(8).toString('hex')}`
      await copyDatabase(original, database)
      return save(database)
    }),
    cleanUp: () => inTurn(async () => {
      await dropIdle(idleMinutes)
      await dropLeftovers()
    }),
    async close() {
      await Promise.all(waiting)
      await Promise.all([...pools.values()].map((pool) => pool.end()))
      await control.end()
    },
  }
}
