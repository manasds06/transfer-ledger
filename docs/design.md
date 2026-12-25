# Design

## The problem

When a customer moves an investment account, two firms each keep their own books. Messages between them can be lost, repeated or garbled, and money can arrive at the old firm after the account has left. The books then disagree, and someone has to find out why and correct them without editing history.

This project simulates one such move between two made-up brokerages: **Northgate** delivers the account and **Harbour** receives it. It is not based on any real firm's systems.

## The ledger

- Every amount is an integer in the asset's smallest unit: cents for CAD, 1/10,000 of a share for shares. No floats.
- An **entry** belongs to one brokerage and has two or more **postings**. A positive posting is a debit and a negative one is a credit. Each entry must sum to zero for every asset.
- Entries are never edited. A mistake is fixed by a **reversal** (the exact negation of one entry) and, if needed, a new correct entry.

Each brokerage has three kinds of account:

| Account | Meaning | Normal side |
|---|---|---|
| `custody` | what the firm holds | debit |
| `customer` | what the firm owes the customer | credit |
| `clearing` | what is owed to or by the other brokerage | either |

A delivery of 100 shares is two entries, one in each firm's books:

| Books | Debit | Credit |
|---|---|---|
| Northgate | customer 100 | clearing 100 |
| Harbour | clearing 100 | customer 100 |

So there are two simple questions to ask once a move is finished. **Do the two clearing accounts cancel out? Is the customer's account at Northgate empty?** Settling the clearing balance through a depository is out of scope.

### Rules the database enforces

The code checks these too, but `db/schema.sql` is the backstop:

| Rule | How |
|---|---|
| Entries balance per asset | constraint trigger that runs at commit |
| No update, delete or truncate | triggers on entries, postings, approvals and the audit log |
| No adding postings to an old entry | postings must be written in the same database transaction as their entry |
| A posting's account belongs to the entry's brokerage | composite foreign keys |
| A reversal exactly negates its entry, once | commit-time trigger and a unique constraint |
| A message is booked at most once | unique constraint on the message id |
| No correction without an approval | corrections must reference a row in `approvals` |
| A break is approved at most once | `approvals` has the break id as its primary key |

A database superuser could still disable a trigger. These rules stop bugs, not a hostile administrator.

## The transfer

```
REQUESTED -> ACCEPTED -> LIST_CONFIRMED -> DELIVERING -> RECONCILING -> COMPLETED
```

| Message | From | Effect |
|---|---|---|
| `TRANSFER_REQUEST` | Harbour | Northgate accepts and sends `ASSET_LIST` |
| `ASSET_LIST` | Northgate | Harbour confirms and sends `DELIVERY_INSTRUCTION` |
| `DELIVERY_INSTRUCTION` | Harbour | Northgate debits the customer and sends one `DELIVERY` per lot, then `DELIVERY_COMPLETE` |
| `DELIVERY` | Northgate | Harbour credits the customer |
| `DELIVERY_COMPLETE` | Northgate | the transfer moves to `RECONCILING` |

A transfer is `COMPLETED` only when reconciliation finds nothing wrong. If a problem turns up later, it goes back to `RECONCILING`.

- **Retries:** the receiver records each message id in `inbox` in the same transaction as its effect. A second copy with the same id does nothing.
- **Out of order:** a message that arrives before the transfer is ready for it goes back in the queue. Deliveries may arrive in any order, including after `DELIVERY_COMPLETE`.
- **Restarts:** all state, including the simulated clock and the message queue, is in Postgres. Each message is one transaction.

## Reconciliation

`src/recon/detect.ts` is a pure function: books and a clock in, breaks out. Deliveries carry an asset and a quantity but not the sender's entry number, so Northgate's and Harbour's lots are matched by quantity.

| Break | What the books show | Proposed fix |
|---|---|---|
| Missing position | Northgate sent a lot, Harbour has no match | credit it at Harbour |
| Duplicate message | Harbour has an extra lot equal to one already matched | reverse the extra |
| Wrong quantity | one unmatched lot on each side | reverse, then rebook at the sent quantity |
| Late dividend | cash reached Northgate after the account left | forward it: one entry in each book |
| Stuck transfer | no progress for 48 hours | resend the awaited message, with its original id |
| Unexplained | Harbour has an extra lot that fits none of these | reverse it, and say the cause is unknown |

Lots are only compared 24 hours after sending, so that normal delays are not reported.

**The detector cannot see the injected faults.** Its data is read under a Postgres role, `reconciler`, that has no access to the fault, message queue or outbox tables.

**Approval.** Approving locks the transfer, runs detection again, and posts only if the same break with the same fix is still there. If a delayed message has since arrived, nothing is posted. Two people approving at once is therefore safe: the second is told who got there first.

## Main choices

| Choice | Why |
|---|---|
| Both books in one database | The subject is the reconciliation logic. Real firms would exchange statements instead. |
| Northgate's ledger is taken as the truth for what was sent | Harbour can only record what it was told. A mistake in Northgate's own books would not be found. |
| Matching by quantity | It keeps the duplicate problem real: a retry under a new id looks like a second genuine lot, so the receiver cannot simply refuse it. |
| Simulated clock per transfer | Days of delay can be tested in milliseconds. |
| Node runs the TypeScript directly | No server build step. |
| Plain SQL through `pg`, no ORM | The constraints are the point, so they should be visible. |

Left out: sign-in, partial or rejected transfers, cost basis, currency conversion and trade settlement.

## Optional AI wording

By default every explanation comes from a template in `src/recon/explain.ts`. With `AI_WORDING=on`, an open break also has a **Say it in simpler words** button, which asks Claude to reword the reason (`src/recon/reword.ts`).

By then the code has already found and classified the break and proposed the fix. The model gets only the finished explanation: title, reason and evidence. It has no tools and no database access, and its text is never stored, so it cannot match, classify or post anything.

The template stays if the call fails, takes over 20 seconds or is refused, or if the text:

- is empty, or longer than 500 characters
- contains a number or security that is not in the facts
- drops the doubt from a reason that says "probably" or "unknown"

These checks cannot prove that the meaning is unchanged. For example, they would not notice the two firms' names being swapped. That is why the text is labelled as AI, the original evidence and fix stay beside it, and one click brings the standard text back.
