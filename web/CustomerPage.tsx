import type { OwnTransfer } from '../src/server/app.ts'
import { api } from './api.ts'
import { Customer } from './Customer.tsx'
import type { Run } from './App.tsx'
import { usePolling } from './usePolling.ts'

/** What a signed-in customer gets: their own transfer and nothing else. */
export function CustomerPage({ run, busy, onError }: { run: Run; busy: boolean; onError: (err: Error | null) => void }) {
  const [own, setOwn] = usePolling<OwnTransfer>('/my-transfer', busy, onError)
  if (!own) return <p className="loading">Loading your transfer</p>
  return (
    <main className="own">
      <Customer name={own.customer} view={own.view} busy={busy}
        answer={(answer) => run(async () => setOwn(await api<OwnTransfer>('/my-transfer/answer', { answer })))} />
    </main>
  )
}
