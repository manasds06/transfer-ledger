import { useState } from 'react'
import type { Explanation } from '../src/recon/explain.ts'
import type { Wording } from '../src/recon/reword.ts'
import type { BreakView } from '../src/server/view.ts'
import { api } from './api.ts'
import { formatTime, messageName } from '../src/format.ts'

const TYPE: Record<BreakView['type'], string> = {
  MISSING_POSITION: 'Missing position',
  DUPLICATE_MESSAGE: 'Duplicate message',
  WRONG_QUANTITY: 'Wrong quantity',
  LATE_DIVIDEND: 'Late dividend',
  STUCK_TRANSFER: 'Stuck transfer',
  UNEXPLAINED: 'Unexplained',
}
const FIRM = { northgate: 'Northgate', harbour: 'Harbour' }

export type Decide = (breakId: number, decision: 'approve' | 'reject' | 'reopen', reason?: string) => void
type Props = { breaks: BreakView[]; actor: string; busy: boolean; decide: Decide; aiWording: boolean }

export function Breaks({ breaks, ...rest }: Props) {
  const unsolved = breaks.filter((b) => b.status === 'open' || b.status === 'rejected')
  const past = breaks.filter((b) => b.status === 'fixed' || b.status === 'cleared')
  return (
    <section aria-labelledby="breaks-title">
      <h2 id="breaks-title">{unsolved.length === 0 ? 'No open breaks' : `Breaks to resolve: ${unsolved.length}`}</h2>
      {unsolved.map((b) => <OpenBreak key={b.id} item={b} {...rest} />)}
      {past.length > 0 && (
        <ul className="past">
          {past.map((b) => (
            <li key={b.id}>
              <strong>{b.explanation.title}</strong>
              <span>{b.status === 'fixed' ? `Fix approved by ${b.decision?.by}` : 'Went away without a fix'}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function OpenBreak({ item, actor, busy, decide, aiWording }: { item: BreakView } & Omit<Props, 'breaks'>) {
  const [reason, setReason] = useState<string | null>(null) // null until Reject is pressed
  const { explanation, fix } = item
  const rejected = item.status === 'rejected'
  const signed = item.signedBy.includes(actor)
  return (
    <article className="break">
      <header>
        <h3>{explanation.title}</h3>
        <p>{TYPE[item.type]}, found {formatTime(item.detectedAt)}</p>
        {item.value && <p className="value"><mark>{item.value}</mark><small>out of place</small></p>}
      </header>
      <div className="why">
        <Reason breakId={item.id} explanation={explanation} aiWording={aiWording} />
        <ul>{explanation.evidence.map((line) => <li key={line}>{line}</li>)}</ul>
      </div>
      <div className="fix">
        <h4>{fix ? 'Proposed fix' : 'No automatic fix'}</h4>
        {!fix && <p>Someone has to find the cause. This closes by itself once the books agree.</p>}
        {fix?.kind === 'resend' && (
          <p>Send the {messageName(fix.message)} again with its original id. If the first copy turns up later, it will be ignored.</p>
        )}
        {fix?.kind === 'post' && (
          <table>
            <thead><tr><th>New entry</th><th>Debit</th><th>Credit</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {fix.steps.map((step) => (
                <tr key={step.memo}>
                  <td>{step.memo}<small>{FIRM[step.broker]}</small></td>
                  <td>{step.debit}</td><td>{step.credit}</td>
                  <td className="num">{step.amount} {step.asset}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rejected ? (
          <div className="actions">
            <p>Rejected by {item.decision?.by}. {item.decision?.detail.split('Reason: ')[1]}</p>
            <button disabled={busy} onClick={() => decide(item.id, 'reopen')}>Reopen</button>
          </div>
        ) : reason === null ? (
          <div className="actions">
            {fix && item.approvalsNeeded === 2 && (
              <p className="two">{item.signedBy.length > 0
                ? `${item.signedBy[0]} approved. A second person has to agree before anything is posted.`
                : item.value ? 'This is $5,000 or more, so two people have to approve it.'
                  : 'This was found before values were recorded, so two people have to approve it.'}</p>
            )}
            {fix && <button className="primary" disabled={busy || signed} onClick={() => decide(item.id, 'approve')}>
              {signed ? 'Waiting for someone else' : `Approve as ${actor}`}</button>}
            <button disabled={busy} onClick={() => setReason('')}>Reject</button>
          </div>
        ) : (
          <form className="actions" onSubmit={(e) => { e.preventDefault(); decide(item.id, 'reject', reason); setReason(null) }}>
            <label>Why reject it?
              <input autoFocus required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <button className="primary" disabled={busy || !reason.trim()}>Reject as {actor}</button>
            <button type="button" onClick={() => setReason(null)}>Cancel</button>
          </form>
        )}
      </div>
    </article>
  )
}

/** The standard reason. If AI wording is on, a person can ask for simpler words and switch back. */
function Reason({ breakId, explanation, aiWording }: { breakId: number; explanation: Explanation; aiWording: boolean }) {
  const [wording, setWording] = useState<Wording | 'asking' | null>(null)
  const reworded = wording !== null && wording !== 'asking' && wording.source === 'ai' ? wording : null

  async function ask() {
    setWording('asking')
    const standard: Wording = { source: 'template', text: explanation.reason }
    setWording(await api<Wording>(`/breaks/${breakId}/wording`, {}).catch(() => standard))
  }

  return (
    <div aria-live="polite">
      <p>{reworded?.text ?? explanation.reason}</p>
      {aiWording && (
        <p className="wording">
          {reworded ? 'Reworded by AI. The evidence below comes from the books.'
            : wording !== null && wording !== 'asking' ? 'Simpler words are not available right now. This is the standard text.' : ''}
          {reworded
            ? <button onClick={() => setWording(null)}>Show the standard text</button>
            : <button disabled={wording === 'asking'} onClick={() => void ask()}>
                {wording === 'asking' ? 'Rewording' : 'Say it in simpler words'}
              </button>}
        </p>
      )}
    </div>
  )
}
