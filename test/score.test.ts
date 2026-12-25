import { expect, it } from 'vitest'
import { makeScenario } from '../src/eval/scenario.ts'
import { score } from '../src/eval/score.ts'

const label = (type: string, asset: string | null = null) => ({ type, asset })

it('scores right causes, wrong causes, misses and false alarms separately', () => {
  const result = score(
    [label('MISSING_POSITION', 'ALDR'), label('WRONG_QUANTITY', 'BRCH'), label('STUCK_TRANSFER')],
    [label('MISSING_POSITION', 'ALDR'), label('UNEXPLAINED', 'BRCH'), label('DUPLICATE_MESSAGE', 'CAD')])
  expect(result).toEqual({
    correct: [label('MISSING_POSITION', 'ALDR')],
    misclassified: [{ fault: label('WRONG_QUANTITY', 'BRCH'), as: label('UNEXPLAINED', 'BRCH') }],
    missed: [label('STUCK_TRANSFER')],
    falseAlarms: [label('DUPLICATE_MESSAGE', 'CAD')],
  })
})

it('counts one break for one fault only', () => {
  const twice = [label('MISSING_POSITION', 'ALDR'), label('MISSING_POSITION', 'ALDR')]
  expect(score(twice, twice.slice(0, 1))).toMatchObject({ correct: { length: 1 }, missed: { length: 1 } })
})

it('gives the same scenario for the same seed', () => {
  const plain = (seed: number) => ({ ...makeScenario(seed, 'combined'), network: null })
  expect(plain(7)).toEqual(plain(7))
  expect(plain(7)).not.toEqual(plain(8))
})
