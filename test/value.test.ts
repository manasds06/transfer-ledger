import { expect, it } from 'vitest'
import { toCents } from '../src/assets.ts'
import { approvalsNeeded, valueOf } from '../src/recon/value.ts'

const lot = (amount: bigint) => ({ entryId: 1, asset: 'BRCH' as const, amount, at: new Date() })

it('values amounts in whole cents, rounding up', () => {
  expect(toCents(341_862n, 'CAD')).toBe(341_862n)
  expect(toCents(455_000n, 'BRCH')).toBe(164_483n) // 45.5 x $36.15 = $1,644.825
  expect(toCents(1n, 'BRCH')).toBe(1n)
})

it('a wrong quantity is worth the difference, in either direction', () => {
  const wrong = (sent: bigint, booked: bigint) =>
    valueOf({ type: 'WRONG_QUANTITY', asset: 'BRCH', sent: lot(sent), booked: lot(booked) })
  expect(wrong(20_000n, 10_000n)).toBe(3_615n)
  expect(wrong(10_000n, 20_000n)).toBe(3_615n)
})

it('asks for a second person from exactly $5,000', () => {
  expect(approvalsNeeded(null)).toBe(1)
  expect(approvalsNeeded(499_999n)).toBe(1)
  expect(approvalsNeeded(500_000n)).toBe(2)
})
