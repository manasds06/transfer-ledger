import { createHash } from 'node:crypto'
import { audit } from '../audit.ts'
import { inTx, type Pool, type Tx } from '../db.ts'
import { move, postEntry, reverseEntry } from '../ledger/ledger.ts'
import { resend, steadyNetwork, type Network } from '../transfer/simulator.ts'
import type { State } from '../transfer/stateMachine.ts'
import { lockTransfer, NotFound, setState, type Transfer } from '../transfer/transfers.ts'
import { detect, type BookEntry, type Finding, type ReconInput } from './detect.ts'
import { explain } from './explain.ts'
import { proposeFix, type Fix } from './fix.ts'
import { approvalsNeeded, valueOf } from './value.ts'

export const toJson = (value: unknown) =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v))

/** Identifies a break by its facts and its fix. If either changes, it is a different break. */
const fingerprint = (finding: Finding, fix: Fix | null) =>
  createHash('sha256').update(toJson([finding, fix])).digest('hex')

/**
 * Reads the books of every transfer from `first` to `last`, by id. It does so as the
 * `reconciler` role, which cannot see faults, the wire or the outbox.
 */
export async function loadReconInputs(tx: Tx, first: number, last: number): Promise<Map<number, ReconInput>> {
  const range = [first, last]
  await tx.query('SET LOCAL ROLE reconciler')
  const transfers = await tx.query(
    'SELECT id, state, waiting_since, sim_now FROM transfers WHERE id BETWEEN $1 AND $2 ORDER BY id', range)
  const entries = await tx.query<Omit<BookEntry, 'postings'> & { transfer_id: number }>(
    `SELECT transfer_id, id, broker, kind, occurred_at AS "occurredAt", reverses_id AS "reversesId"
     FROM entries WHERE transfer_id BETWEEN $1 AND $2 ORDER BY id`, range)
  const postings = await tx.query<BookEntry['postings'][number] & { entry_id: number }>(
    `SELECT entry_id, account, asset, amount FROM postings
     WHERE entry_id IN (SELECT id FROM entries WHERE transfer_id BETWEEN $1 AND $2)`, range)
  const staying = await tx.query(
    `SELECT transfer_id, asset FROM impediments WHERE transfer_id BETWEEN $1 AND $2 AND choice = 'leave'`, range)
  await tx.query('RESET ROLE')

  const postingsOf = Map.groupBy(postings.rows, (p) => p.entry_id)
  const entriesOf = Map.groupBy(entries.rows, (e) => e.transfer_id)
  const stayingOf = Map.groupBy(staying.rows, (s) => s.transfer_id)
  return new Map(transfers.rows.map((t) => [t.id, {
    state: t.state, waitingSince: t.waiting_since, now: t.sim_now,
    staying: (stayingOf.get(t.id) ?? []).map((row) => row.asset),
    entries: (entriesOf.get(t.id) ?? []).map(({ transfer_id: _, ...e }) => ({ ...e, postings: postingsOf.get(e.id) ?? [] })),
  }]))
}

const loadReconInput = async (tx: Tx, id: number) => (await loadReconInputs(tx, id, id)).get(id)!

/** What the list of breaks and the state should be, going by the books alone. */
export function assess(input: ReconInput) {
  const { findings, settled } = detect(input)
  const found = new Map(findings.map((finding) => {
    const fix = proposeFix(finding)
    return [fingerprint(finding, fix), { finding, fix }]
  }))
  const moveTo: State | null =
    input.state === 'RECONCILING' && settled && found.size === 0 ? 'COMPLETED'
    : input.state === 'COMPLETED' && found.size > 0 ? 'RECONCILING'
    : null
  return { found, moveTo }
}

/** Runs detection and brings the list of breaks up to date. The transfer must be locked. */
async function reconcile(tx: Tx, transfer: Transfer) {
  const { found, moveTo } = assess(await loadReconInput(tx, transfer.id))

  const known = await tx.query<{ id: number; fingerprint: string }>(
    `SELECT id, fingerprint FROM breaks WHERE transfer_id = $1 AND status IN ('open', 'rejected')`, [transfer.id])
  for (const { id, fingerprint: print } of known.rows) {
    if (found.delete(print)) continue // still there, nothing to change
    await tx.query(`UPDATE breaks SET status = 'cleared' WHERE id = $1`, [id])
    await audit(tx, transfer, {
      actor: 'system', action: 'break_cleared', breakId: id, detail: 'The books changed and this no longer applies',
    })
  }

  for (const [print, { finding, fix }] of found) {
    const explanation = explain(finding)
    const value = valueOf(finding)
    const { rows } = await tx.query(
      `INSERT INTO breaks (transfer_id, type, asset, fingerprint, explanation, fix, detected_at, value_cents, approvals_needed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [transfer.id, finding.type, finding.asset, print, explanation, fix && toJson(fix), transfer.sim_now,
        value, approvalsNeeded(value)])
    await audit(tx, transfer, {
      actor: 'system', action: 'break_opened', breakId: rows[0].id, detail: explanation.title,
    })
  }

  if (moveTo) await setState(tx, transfer, moveTo)
}

export async function reconcileTransfer(pool: Pool, transferId: number) {
  await inTx(pool, async (tx) => reconcile(tx, await lockTransfer(tx, transferId)))
}

export type DecisionResult =
  | { outcome: 'approved' | 'rejected' }
  | { outcome: 'first_approval' }      // recorded, but a second person has to agree
  | { outcome: 'needs_someone_else' }  // this person has already signed
  | { outcome: 'already_decided'; status: 'fixed' | 'rejected'; by: string }
  | { outcome: 'out_of_date' }  // the books changed since this break was shown
  | { outcome: 'no_fix' }       // there is nothing to approve

type BreakRow = {
  id: number; transfer_id: number; status: string; fingerprint: string; title: string
  round: number; approvals_needed: number
}

/** Locks the transfer, brings its breaks up to date, then reads the break. */
async function openForDecision(tx: Tx, breakId: number) {
  const found = await tx.query('SELECT transfer_id FROM breaks WHERE id = $1', [breakId])
  if (!found.rows[0]) throw new NotFound(`There is no break ${breakId}`)
  const transfer = await lockTransfer(tx, found.rows[0].transfer_id)
  await reconcile(tx, transfer)
  const { rows } = await tx.query<BreakRow>(
    `SELECT id, transfer_id, status, fingerprint, round, approvals_needed, explanation->>'title' AS title FROM breaks WHERE id = $1`, [breakId])
  return { transfer, row: rows[0]! }
}

async function notOpen(tx: Tx, row: BreakRow): Promise<DecisionResult> {
  if (row.status === 'cleared') return { outcome: 'out_of_date' }
  const { rows } = await tx.query(
    `SELECT actor FROM audit_log WHERE break_id = $1 AND action IN ('break_approved', 'break_rejected')
     ORDER BY id DESC LIMIT 1`, [row.id])
  return { outcome: 'already_decided', status: row.status as 'fixed' | 'rejected', by: rows[0].actor }
}

/**
 * Records one person's approval, and posts the fix once enough people have approved.
 * The transfer is locked and detection runs again first, so a
 * double click, a second approver or a late message can never post it twice or post a stale fix.
 */
export async function approveBreak(
  pool: Pool, breakId: number, actor: string, network: Network = steadyNetwork,
): Promise<DecisionResult> {
  return inTx(pool, async (tx) => {
    const { transfer, row } = await openForDecision(tx, breakId)
    if (row.status !== 'open') return notOpen(tx, row)

    const { found } = assess(await loadReconInput(tx, transfer.id))
    const fix = found.get(row.fingerprint)?.fix
    if (!fix) return { outcome: 'no_fix' }

    const signed = await tx.query(
      'INSERT INTO signoffs (break_id, round, signed_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [breakId, row.round, actor])
    if (signed.rowCount === 0) return { outcome: 'needs_someone_else' }
    const signoffs = await tx.query(
      'SELECT 1 FROM signoffs WHERE break_id = $1 AND round = $2', [breakId, row.round])
    if (signoffs.rowCount! < row.approvals_needed) {
      await audit(tx, transfer, { actor, action: 'break_first_approval', breakId, detail: row.title })
      return { outcome: 'first_approval' }
    }

    await tx.query('INSERT INTO approvals (break_id, approved_by) VALUES ($1, $2)', [breakId, actor])
    if (fix.kind === 'resend') {
      await resend(tx, transfer, fix.message)
    } else {
      for (const step of fix.steps) {
        const details = { memo: step.memo, occurredAt: transfer.sim_now, approvalId: breakId }
        if (step.reversesId !== null) await reverseEntry(tx, step.reversesId, details)
        else {
          await postEntry(tx, {
            ...details, transferId: transfer.id, broker: step.broker, kind: 'correction',
            postings: move(step.asset, step.amount, step.debit, step.credit),
          })
        }
      }
    }
    await tx.query(`UPDATE breaks SET status = 'fixed' WHERE id = $1`, [breakId])
    await audit(tx, transfer, { actor, action: 'break_approved', breakId, detail: row.title })
    await reconcile(tx, transfer)
    return { outcome: 'approved' }
  })
}

/** Declines the proposed fix. The books still disagree, so the transfer cannot complete. */
export async function rejectBreak(
  pool: Pool, breakId: number, actor: string, reason: string,
): Promise<DecisionResult> {
  return inTx(pool, async (tx) => {
    const { transfer, row } = await openForDecision(tx, breakId)
    if (row.status !== 'open') return notOpen(tx, row)
    await tx.query(`UPDATE breaks SET status = 'rejected' WHERE id = $1`, [breakId])
    await audit(tx, transfer, { actor, action: 'break_rejected', breakId, detail: `${row.title}. Reason: ${reason}` })
    return { outcome: 'rejected' }
  })
}

/**
 * Puts a rejected break back in front of the analysts. Does nothing if it is not rejected.
 * Earlier approvals no longer count, because they were given before the objection.
 */
export async function reopenBreak(pool: Pool, breakId: number, actor: string) {
  await inTx(pool, async (tx) => {
    const { transfer, row } = await openForDecision(tx, breakId)
    if (row.status !== 'rejected') return
    await tx.query(`UPDATE breaks SET status = 'open', round = round + 1 WHERE id = $1`, [breakId])
    await audit(tx, transfer, { actor, action: 'break_reopened', breakId, detail: row.title })
  })
}
