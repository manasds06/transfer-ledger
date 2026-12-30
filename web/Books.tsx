import type { BookRow, EntryView } from '../src/server/view.ts'
import { formatTime } from '../src/format.ts'

const isZero = (amount: string) => /^-?0(\.0+)?$/.test(amount)

const VERDICT: Record<BookRow['status'], (row: BookRow) => string> = {
  not_sent: () => 'Not sent yet',
  in_transit: (row) => `${row.difference} on the way`,
  match: () => 'Match',
  stays: () => 'Stays at Northgate',
  sold: () => 'Sold, moved as cash',
  off: (row) => {
    if (!isZero(row.difference)) return `Off by ${row.difference.replace('-', '')}`
    return isZero(row.northgateHolds) ? 'Only in total' : `${row.northgateHolds} left behind`
  },
}

export const Books = ({ rows }: { rows: BookRow[] }) => (
  <section aria-labelledby="books-title">
    <h2 id="books-title">Both sets of books</h2>
    <BooksSheet rows={rows} />
  </section>
)

/** Both firms' books, mirrored around the column that says whether they agree. */
export function BooksSheet({ rows }: { rows: BookRow[] }) {
  return (
    <div className="scroll sheet">
      <table className="books">
        <thead>
          <tr>
            <td rowSpan={2} />
            <th colSpan={2} scope="colgroup" className="north">Northgate, sending</th>
            <th rowSpan={2} scope="col" className="spine">Do they agree?</th>
            <th colSpan={2} scope="colgroup" className="harbour">Harbour, receiving</th>
          </tr>
          <tr>
            <th scope="col">Still holds</th><th scope="col">Sent</th>
            <th scope="col" className="left">Received</th><th scope="col" className="left">Now holds</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.asset} className={row.status}>
              <th scope="row">{row.asset}<small>{row.name}</small></th>
              <td>{row.northgateHolds}</td>
              <td>{row.northgateSent}</td>
              <td className="spine">{VERDICT[row.status](row)}</td>
              <td className="left">{row.harbourReceived}</td>
              <td className="left">{row.harbourHolds}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const FIRM = { northgate: 'Northgate', harbour: 'Harbour' }

export function Entries({ entries }: { entries: EntryView[] }) {
  return (
    <details className="entries">
      <summary>All {entries.length} ledger entries</summary>
      <div className="scroll">
        <table>
          <thead>
            <tr><th>Entry</th><th>Firm</th><th>What for</th><th>Account</th><th>Asset</th><th className="num">Debit</th><th className="num">Credit</th></tr>
          </thead>
          {entries.map((entry) => (
            <tbody key={entry.id}>
              {entry.postings.map((p, i) => (
                <tr key={p.account + p.asset}>
                  {i === 0 && <td rowSpan={entry.postings.length}>{entry.id}</td>}
                  {i === 0 && <td rowSpan={entry.postings.length}>{FIRM[entry.broker]}</td>}
                  {i === 0 && (
                    <td rowSpan={entry.postings.length}>
                      {entry.memo}
                      <small>{formatTime(entry.occurredAt)}{entry.breakId && `, approved fix for break ${entry.breakId}`}</small>
                    </td>
                  )}
                  <td>{p.account}</td><td>{p.asset}</td>
                  <td className="num">{p.debit}</td><td className="num">{p.credit}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </details>
  )
}
