import { readFileSync } from 'node:fs'
import pg from 'pg'

export type Pool = pg.Pool
export type Tx = pg.PoolClient

export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:ledger@127.0.0.1:55432/postgres'

// Read bigint columns as BigInt, never as a rounded number.
pg.types.setTypeParser(pg.types.builtins.INT8, BigInt)

export function openPool(database: string, options: pg.PoolConfig = {}): Pool {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${database}`
  const pool = new pg.Pool({ connectionString: url.toString(), ...options })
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

async function asAdmin(work: (admin: pg.Client) => Promise<void>) {
  const admin = new pg.Client({ connectionString: DATABASE_URL })
  await admin.connect()
  try {
    await work(admin)
  } finally {
    await admin.end()
  }
}

/** Creates the database and its tables if they are not there yet. */
export async function openDatabase(name: string, options: pg.PoolConfig = {}): Promise<Pool> {
  await asAdmin(async (admin) => {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])
    if (found.rowCount === 0) await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`)
  })
  const pool = openPool(name, options)
  await inTx(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(1)') // two servers starting at once
    const { rows } = await tx.query(`SELECT to_regclass('transfers') IS NOT NULL AS ready`)
    if (!rows[0].ready) {
      await tx.query(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'))
    }
  })
  return pool
}

export async function dropDatabase(name: string) {
  await asAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`)
  })
}
