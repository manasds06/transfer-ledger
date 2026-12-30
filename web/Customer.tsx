import { useState } from 'react'
import { formatDay } from '../src/format.ts'
import type { CustomerView } from '../src/server/customer.ts'
import type { ImpedimentView } from '../src/server/view.ts'

const STATUS: Record<CustomerView['holdings'][number]['status'], string> = {
  at_northgate: 'At Northgate',
  on_the_way: 'On the way',
  arrived: 'Arrived',
  checking: 'Being checked',
  stays: 'Staying at Northgate',
  sold: 'Sold',
}

type AnswerBody = 'cancel' | Record<string, string>

/** What each choice would mean, side by side, with nothing chosen in advance. */
function Question({ items, busy, answer }: { items: ImpedimentView[]; busy: boolean; answer: (answer: AnswerBody) => void }) {
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [cancelling, setCancelling] = useState(false)
  const cancel = items[0]!.options.find((o) => o.choice === 'cancel')!
  return (
    <form className="question" onSubmit={(e) => { e.preventDefault(); answer(choices) }}>
      {items.map((item) => (
        <fieldset key={item.asset} disabled={busy}>
          <legend>{item.name}<small>{item.amount}</small></legend>
          <p>{item.reason}</p>
          {item.options.filter((o) => o.choice !== 'cancel').map((o) => (
            <label key={o.choice}>
              <input type="radio" name={item.asset} required checked={choices[item.asset] === o.choice}
                onChange={() => setChoices({ ...choices, [item.asset]: o.choice })} />
              <span>{o.label}<small>{o.impact}</small></span>
            </label>
          ))}
        </fieldset>
      ))}
      <button className="primary" disabled={busy || items.some((i) => !choices[i.asset])}>Confirm and continue the move</button>
      {cancelling ? (
        <div className="cancel" role="group" aria-label={cancel.label}>
          <p>{cancel.impact} This cannot be undone here.</p>
          <button type="button" disabled={busy} onClick={() => answer('cancel')}>{cancel.label}</button>
          <button type="button" disabled={busy} onClick={() => setCancelling(false)}>Go back</button>
        </div>
      ) : <button type="button" className="plain" disabled={busy} onClick={() => setCancelling(true)}>{cancel.label}</button>}
    </form>
  )
}

/** The same transfer on the customer's phone. */
export function Customer({ name, view, busy, answer, signIn }: {
  name: string; view: CustomerView; busy: boolean
  answer?: (answer: AnswerBody) => void // only the customer can answer
  signIn?: () => void                   // offered to staff instead
}) {
  const next = view.steps.findIndex((step) => !step.at)
  return (
    <div className="customer">
      <section className="phone" aria-label={`What ${name} sees`}>
        <header>
          <p>Harbour</p>
          <h2>{view.headline}</h2>
          <p>{view.message}</p>
          {view.expectedBy && <p className="expected">Expected by <strong>{formatDay(view.expectedBy)}</strong></p>}
        </header>
        {view.question && <Question items={view.question} busy={busy || !answer} answer={answer ?? (() => {})} />}
        <ol>
          {view.steps.map((step, i) => (
            <li key={step.name} className={step.at ? 'done' : i === next ? 'next' : ''}>
              {step.name}<small>{step.at ? formatDay(step.at) : i === next ? 'Next' : ''}</small>
            </li>
          ))}
        </ol>
        <h3>What you own</h3>
        <ul>
          {view.holdings.map((h) => (
            <li key={h.name}>
              <span>{h.name}<small className={h.status}>{STATUS[h.status]}</small></span>
              <strong>{h.amount}</strong>
            </li>
          ))}
        </ul>
      </section>
      <aside>
        {view.question && signIn && (
          <p className="preview">You are looking at {name}’s page as staff, so you cannot answer for them. <button disabled={busy} onClick={signIn}>Sign in as {name}</button></p>
        )}
        <h2>What this page never does</h2>
        <ul>
          <li><strong>Show a number in doubt.</strong> While the books disagree, it shows what Northgate sent and says it is being checked.</li>
          <li><strong>Decide for them.</strong> Nothing is sold or left behind unless the customer says so. They see what each choice means first.</li>
          <li><strong>Go quiet.</strong> The message changes as soon as a problem is found, before anyone has fixed it.</li>
          <li><strong>Promise too early.</strong> There is no date until Northgate has confirmed the account, and none once that date has passed.</li>
          <li><strong>Use internal words.</strong> No breaks, clearing or reversals.</li>
        </ul>
      </aside>
    </div>
  )
}
