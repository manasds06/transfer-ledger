import { afterEach, expect, it, vi } from 'vitest'
import { connectionTo, DATABASE_URL } from '../src/db.ts'

afterEach(() => vi.unstubAllEnvs())

it('uses the address as it is, unless told to log in through AWS', () => {
  expect(connectionTo()).toEqual({ connectionString: new URL(DATABASE_URL).toString() })
})

it('logs in through AWS with a fresh token over a checked connection', async () => {
  vi.stubEnv('DATABASE_LOGIN', 'aws')
  vi.stubEnv('AWS_REGION', 'us-east-2')
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'made-up')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'made-up')
  const { password, connectionString, ...rest } = connectionTo('books')
  const url = new URL(DATABASE_URL)
  expect(connectionString).toBeUndefined() // a password in it would win over the token
  expect(rest).toEqual({ host: url.hostname, port: Number(url.port), user: url.username, database: 'books', ssl: true })
  const token = await (password as () => Promise<string>)()
  expect(token).toMatch(new RegExp(`^${url.host}/\\?.*Action=connect`))
  expect(token).toContain('X-Amz-Expires=900')
})
