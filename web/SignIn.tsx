import { useEffect, useState } from 'react'
import { ANALYSTS } from '../src/analysts.ts'
import type { BookRow } from '../src/server/view.ts'
import { BooksSheet } from './Books.tsx'

export type SignInAs = (as: string | null, transfer?: number) => void

const agrees = (asset: BookRow['asset'], name: string, amount: string): BookRow => ({
  asset, name, northgateHolds: '0', northgateSent: amount, harbourReceived: amount, harbourHolds: amount, status: 'match', difference: '0',
})
/** An example for the first page, not anyone's account. */
const EXAMPLE: BookRow[] = [
  { ...agrees('CAD', 'Canadian dollars', '8,412.50'), northgateHolds: '0.00' },
  agrees('ALDR', 'Alder Rail', '510'),
  { ...agrees('CEDR', 'Cedar Index Fund', '500'), harbourReceived: '0', harbourHolds: '0', status: 'off', difference: '500' },
  agrees('DOGW', 'Dogwood Foods', '943.448'),
]

/** No passwords: everyone is made up, and a visitor plays all of them. */
export function SignIn({ busy, demo, signIn }: { busy: boolean; demo: boolean; signIn: SignInAs }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!busy) return setSlow(false)
    const timer = setTimeout(() => setSlow(true), 2_000)
    return () => clearTimeout(timer)
  }, [busy])
  return (
    <main className="sign-in">
      <div>
        <h1>When an account changes brokerage, two sets of books have to match</h1>
        <p className="intro">
          Transfer Ledger simulates moving investment accounts from Northgate to Harbour. It finds what went wrong,
          explains it, and proposes a fix that people have to approve. Everyone and everything in it is made up.
        </p>
        <h2>Who do you want to be?</h2>
        <ul>
          {ANALYSTS.map((name, i) => (
            <li key={name}>
              <button className={i === 0 ? 'primary' : ''} disabled={busy} onClick={() => signIn(name)}>{name}</button>
              <span>{i === 0 ? 'Works at Harbour. Reviews problems and approves fixes. Start here.'
                : 'Priya’s colleague. Fixes of $5,000 or more need them both.'}</span>
            </li>
          ))}
          <li>
            <button disabled={busy} onClick={() => signIn('customer')}>A customer</button>
            <span>Owns an account with something in it that cannot move, and has to choose what happens.</span>
          </li>
        </ul>
        <p role="status" className="waking">{slow && 'Getting the data ready. After a quiet spell this can take half a minute.'}</p>
        <p className="small-print">
          {demo ? 'You get your own copy of the data, so nobody else sees what you do. It is deleted about two hours after you leave. '
            : 'Everyone on this computer shares the same data. '}
          There are no passwords. A cookie remembers who you chose, and you can switch at any time.
        </p>
      </div>
      <figure className="example">
        <BooksSheet rows={EXAMPLE} />
        <figcaption>Northgate sent 500 shares that Harbour never recorded. Transfer Ledger finds the mismatch and works out why.</figcaption>
      </figure>
    </main>
  )
}
