import { formatDay } from '../src/format.ts'
import type { CustomerView } from '../src/server/customer.ts'

const STATUS: Record<CustomerView['holdings'][number]['status'], string> = {
  at_northgate: 'At Northgate',
  on_the_way: 'On the way',
  arrived: 'Arrived',
  checking: 'Being checked',
}

/** The same transfer on the customer's phone. */
export function Customer({ name, view }: { name: string; view: CustomerView }) {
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
        <ol>
          {view.steps.map((step, i) => (
            <li key={step.name} className={step.at ? 'done' : i === next ? 'next' : ''}>
              {step.name}<small>{step.at ? formatDay(step.at) : i === next ? 'Next' : ''}</small>
            </li>
          ))}
        </ol>
        <h3>What is moving</h3>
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
        <h2>What this page never does</h2>
        <ul>
          <li><strong>Show a number in doubt.</strong> While the books disagree, it shows what Northgate sent and says it is being checked.</li>
          <li><strong>Go quiet.</strong> The message changes as soon as a problem is found, before anyone has fixed it.</li>
          <li><strong>Promise too early.</strong> There is no date until Northgate has confirmed the account, and none once that date has passed.</li>
          <li><strong>Use internal words.</strong> No breaks, clearing or reversals.</li>
        </ul>
      </aside>
    </div>
  )
}
