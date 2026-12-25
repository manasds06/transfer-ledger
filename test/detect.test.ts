import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { matchLots, type Lot } from '../src/recon/detect.ts'
import { proposeFix } from '../src/recon/fix.ts'
import { START } from './helpers.ts'

const lots = (firstId: number, amounts: number[]): Lot[] =>
  amounts.map((amount, i) => ({ entryId: firstId + i, asset: 'ALDR', amount: BigInt(amount), at: START }))
const match = (sent: number[], booked: number[]) => matchLots('ALDR', lots(1, sent), lots(100, booked))
const types = (sent: number[], booked: number[]) => match(sent, booked).map((f) => f.type)

describe('matching lots by quantity', () => {
  it.each<[string, number[], number[], string[]]>([
    ['equal lots in another order', [60, 40], [40, 60], []],
    ['one lot missing', [60, 40], [60], ['MISSING_POSITION']],
    ['one lot booked twice', [60, 40], [60, 40, 60], ['DUPLICATE_MESSAGE']],
    ['one wrong quantity', [60, 40], [6, 40], ['WRONG_QUANTITY']],
    ['one missing and the other booked twice', [60, 40], [60, 60], ['DUPLICATE_MESSAGE', 'MISSING_POSITION']],
    ['a wrong quantity booked twice', [100], [10, 10], ['WRONG_QUANTITY', 'DUPLICATE_MESSAGE']],
    ['an extra lot like no other', [100], [100, 10], ['UNEXPLAINED']],
    ['two equal lots, one lost and one repeated: the books agree', [50, 50], [50, 50], []],
  ])('%s', (_name, sent, booked, expected) => {
    expect(types(sent, booked)).toEqual(expected)
  })

  it('pairs a wrong quantity with the closest lot sent', () => {
    expect(match([900, 100], [90])).toMatchObject([
      { type: 'WRONG_QUANTITY', sent: { amount: 100n } },
      { type: 'MISSING_POSITION', sent: { amount: 900n } },
    ])
  })

  it('for any two sets of lots, the fixes together make both sides equal', () => {
    const quantities = fc.array(fc.integer({ min: 1, max: 6 }), { maxLength: 7 }) // small, so lots often collide
    fc.assert(fc.property(quantities, quantities, (sent, booked) => {
      const after = lots(100, booked)
      for (const finding of match(sent, booked)) {
        const fix = proposeFix(finding)
        if (fix?.kind !== 'post') throw new Error('expected entries')
        for (const step of fix.steps) {
          if (step.reversesId === null) after.push({ entryId: 0, asset: 'ALDR', amount: step.amount, at: START })
          else after.splice(after.findIndex((lot) => lot.entryId === step.reversesId), 1)
        }
      }
      const sorted = (list: Lot[]) => list.map((l) => Number(l.amount)).sort()
      expect(sorted(after)).toEqual(sorted(lots(1, sent)))
    }), { numRuns: 1000 })
  })
})
