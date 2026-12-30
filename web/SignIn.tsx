import { ANALYSTS } from '../src/analysts.ts'

export type SignInAs = (as: string | null, transfer?: number) => void

/** No passwords: everyone is made up, and a visitor plays all of them. */
export function SignIn({ busy, demo, signIn }: { busy: boolean; demo: boolean; signIn: SignInAs }) {
  return (
    <main className="sign-in">
      <h1>Two brokerages, one account on the move, and books that have to agree</h1>
      <p>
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
      <p className="quiet">
        {demo ? 'You get your own copy of the data, so nobody else sees what you do. It is deleted about two hours after you leave. '
          : 'Everyone on this computer shares the same data. '}
        There are no passwords. A cookie remembers who you chose, and you can switch at any time.
      </p>
    </main>
  )
}
