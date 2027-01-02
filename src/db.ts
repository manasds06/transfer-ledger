import { readdirSync, readFileSync } from 'node:fs'
import { Signer } from '@aws-sdk/rds-signer'
import pg from 'pg'

export type Pool = pg.Pool
export type Tx = pg.PoolClient

export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:ledger@127.0.0.1:55432/postgres'

/** Which set of books to use. `npm run scale` makes another one. */
export const DATABASE_NAME = process.env.LEDGER_DB ?? 'transfer_ledger'

// Read bigint columns as BigInt, never as a rounded number.
pg.types.setTypeParser(pg.types.builtins.INT8, BigInt)

/** How to reach one database: by the address as it is or, with DATABASE_LOGIN=aws, with a token instead of a password. */
export function connectionTo(database?: string): pg.ClientConfig {
  const url = new URL(DATABASE_URL)
  if (database) url.pathname = `/${database}`
  if (process.env.DATABASE_LOGIN !== 'aws') return { connectionString: url.toString() }
  const address = { hostname: url.hostname, port: Number(url.port || 5432), username: url.username }
  const signer = new Signer(address)
  return {
    host: address.hostname,
    port: address.port,
    user: address.username,
    database: url.pathname.slice(1),
    ssl: true, // also checks that the certificate belongs to this address
    password: () => signer.getAuthToken(), // asked for each new connection, because a token lasts 15 minutes
  }
}

export function openPool(database: string, options: pg.PoolConfig = {}): Pool {
  const pool = new pg.Pool({ ...connectionTo(database), ...options })
  // Without this, losing an idle connection would crash the process.
  pool.on('error', (err) => console.error('database connection lost:', err.message))
  return pool
}

/** Runs `work` in one transaction: all of it is saved, or none of it. */
export async function inTx<T>(pool: Pool, work: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let failure: Error | undefined
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => { failure = e })
    throw err
  } finally {
    client.release(failure)
  }
}

/**
 * Runs `work` while holding a lock that every server on this database shares, so only one of them
 * does it at a time. Postgres lets go of the lock by itself if the server holding it stops.
 * Number 1 is taken by the migrations.
 */
export async function withLock<T>(pool: Pool, number: number, work: () => Promise<T>): Promise<T> {
  return inTx(pool, async (tx) => {
    // This connection sits idle while `work` runs. If it is lost, saving below fails; without this, the process would stop.
    const lost = (err: Error) => console.error('database connection lost:', err.message)
    tx.on('error', lost)
    try {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [number])
      return await work()
    } finally {
      tx.off('error', lost)
    }
  })
}

async function asAdmin<T>(work: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client(connectionTo())
  await admin.connect()
  try {
    return await work(admin)
  } finally {
    await admin.end()
  }
}

const MIGRATIONS = new URL('../db/migrations/', import.meta.url)

/** Applies each file in db/migrations once, in order. All of them succeed or none do. */
async function migrate(tx: Tx) {
  await tx.query('SELECT pg_advisory_xact_lock(1)') // two servers starting at once
  await tx.query(`CREATE TABLE IF NOT EXISTS migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`)
  const applied = await tx.query<{ name: string }>('SELECT name FROM migrations')
  const done = new Set(applied.rows.map((row) => row.name))
  // Databases made before this list existed already have the first file.
  const { rows } = await tx.query(`SELECT to_regclass('transfers') IS NOT NULL AS started`)
  if (done.size === 0 && rows[0].started) {
    await tx.query(`INSERT INTO migrations VALUES ('001_ledger.sql')`)
    done.add('001_ledger.sql')
  }
  for (const name of readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    if (done.has(name)) continue
    await tx.query(readFileSync(new URL(name, MIGRATIONS), 'utf8'))
    await tx.query('INSERT INTO migrations VALUES ($1)', [name])
  }
}

/** Creates the database if it is not there yet, and brings its tables up to date, unless `setUp` is null. */
export async function openDatabase(
  name: string, options: pg.PoolConfig = {}, setUp: ((tx: Tx) => Promise<void>) | null = migrate,
): Promise<Pool> {
  await asAdmin(async (admin) => {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])
    if (found.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`).catch((err: pg.DatabaseError) => {
        // Another server made it in the meantime. Postgres reports that in one of two ways.
        if (err.code !== '42P04' && err.code !== '23505') throw err
      })
    }
  })
  const pool = openPool(name, options)
  if (setUp) await inTx(pool, setUp)
  return pool
}

export async function dropDatabase(name: string) {
  await asAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`)
  })
}

/** Copies a whole database, triggers and all. Nobody may be connected to the one being copied. */
export async function copyDatabase(from: string, to: string) {
  await asAdmin((admin) =>
    admin.query(`CREATE DATABASE ${pg.escapeIdentifier(to)} TEMPLATE ${pg.escapeIdentifier(from)}`))
}

export async function renameDatabase(from: string, to: string) {
  await asAdmin((admin) => admin.query(`ALTER DATABASE ${pg.escapeIdentifier(from)} RENAME TO ${pg.escapeIdentifier(to)}`))
}

export async function listDatabases(): Promise<string[]> {
  return asAdmin(async (admin) => (await admin.query('SELECT datname FROM pg_database')).rows.map((row) => row.datname))
}
