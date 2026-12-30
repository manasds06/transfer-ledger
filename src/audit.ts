import type { Tx } from './db.ts'

export type AuditAction =
  | 'transfer_created' | 'state_changed' | 'message_ignored' | 'message_postponed'
  | 'customer_asked' | 'customer_decided'
  | 'break_opened' | 'break_cleared' | 'break_first_approval' | 'break_approved' | 'break_rejected' | 'break_reopened'

/** Adds a line to the audit trail, in the same transaction as the thing it describes. */
export async function audit(
  tx: Tx,
  transfer: { id: number; sim_now: Date },
  line: { actor: string; action: AuditAction; detail: string; breakId?: number },
) {
  await tx.query(
    `INSERT INTO audit_log (transfer_id, break_id, actor, action, detail, sim_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [transfer.id, line.breakId ?? null, line.actor, line.action, line.detail, transfer.sim_now])
}
