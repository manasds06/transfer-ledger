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

The code checks these too, but the triggers and constraints in `db/migrations` are the backstop:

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
| Nothing is sent before the customer has answered, or against the answer, and nothing is sold without it | trigger on `postings` that reads `impediments` |
| The customer's answer cannot be changed | trigger on `impediments` |
| A large correction needs two different people | trigger on `approvals` that counts sign-offs; one person counts once |
| Nobody can lower the number of people needed, or change the fix | trigger on `breaks` |

A database superuser could still disable a trigger. These rules stop bugs. The record chain below is for the hostile case.

## The transfer

```
REQUESTED -> ACCEPTED -> LIST_CONFIRMED -> DELIVERING -> RECONCILING -> COMPLETED
                          |         ^
                          v         | sell or leave
                        AWAITING_CUSTOMER -> CANCELLED
```

| Message | From | Effect |
|---|---|---|
| `TRANSFER_REQUEST` | Harbour | Northgate accepts and sends `ASSET_LIST` |
| `ASSET_LIST` | Northgate | Harbour confirms and sends `DELIVERY_INSTRUCTION`, or asks the customer first |
| `DELIVERY_INSTRUCTION` | Harbour | Northgate debits the customer and sends one `DELIVERY` per lot, then `DELIVERY_COMPLETE` |
| `DELIVERY` | Northgate | Harbour credits the customer |
| `DELIVERY_COMPLETE` | Northgate | the transfer moves to `RECONCILING` |
| `TRANSFER_CANCELLED` | Harbour | Northgate is told that the customer cancelled; no books change |

A transfer is `COMPLETED` only when reconciliation finds nothing wrong. If a problem turns up later, it goes back to `RECONCILING`.

- **Retries:** the receiver records each message id in `inbox` in the same transaction as its effect. A second copy with the same id does nothing.
- **Out of order:** a message that arrives before the transfer is ready for it goes back in the queue. Deliveries may arrive in any order, including after `DELIVERY_COMPLETE`.
- **Restarts:** all state, including the simulated clock and the message queue, is in Postgres. Each message is one transaction.

## When something cannot move

Harbour checks the asset list as it arrives. Two made-up investments cannot move: a fund that only Northgate offers, and a deposit that is locked until it matures. The transfer then waits in `AWAITING_CUSTOMER`, for as long as it takes.

| Choice | Offered for | What happens |
|---|---|---|
| Sell it and move the cash | the fund | Northgate posts a `sale` entry, and the cash goes with the rest |
| Leave it at Northgate | both | it is left out of the delivery, and reconciliation does not report it as left behind |
| Cancel | the whole move | nothing is posted, and the transfer ends in `CANCELLED` |

- **What was offered is stored** with the answer (`impediments`), so it is on record later. The answer is also in the audit trail, and so in the record chain.
- **One answer counts.** Answering locks the transfer first, so a double click or a second device is told there is nothing left to decide.
- **Staff can see the question but not answer it.** The API refuses anyone who is not signed in as that customer.
- **Tax wording depends on the account type.** A sale inside a TFSA or RRSP is not taxed; in a non-registered account it may be. No amount is given, because there is no cost basis.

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

### Two people for large corrections

A break is worth the money out of place: the lot that is missing or extra, or the difference if a quantity was wrong. Prices are fixed and made up. From $5,000 up, two people must approve before anything is posted.

- The first approval is recorded and posts nothing. The same person cannot give the second.
- Either person can reject. If the break is reopened, earlier approvals no longer count, because they were given before the objection.
- Resending a lost message posts nothing, so one person is enough.

### Tamper-evident records

`record_chain` holds one row for each ledger entry and audit line of a transfer. Its hash covers the record's content and the hash before it, so a change to any record breaks its link. `verify_chain` recomputes everything and names the first record that does not fit. The tests switch the triggers off, as an administrator could, then edit, delete and insert records, and check that each is noticed.

There is one chain per transfer, because changes to one transfer already happen one at a time. A single global chain would make every transfer wait for every other. What it cannot catch is someone who removes the newest records with their links, or rebuilds the chain from the point they changed. The usual answer is to copy the last hash somewhere the administrator cannot reach. The screen shows it as the "seal", but nothing here stores it elsewhere.

## Deadlines

They follow CIRO's proposal of July 23, 2026:

| Step | Proposed limit | Counted here from |
|---|---|---|
| Tell the delivering firm | 1 clearing day | the customer's request |
| Return the asset list | 2 clearing days | Northgate accepting the request |
| Settle | 5 clearing days, once no impediment remains | Harbour confirming the list, or the customer's answer |

These were proposals when this was written, not rules in force. The proposal also gives firms 2 clearing days to find impediments. Here Harbour finds them the moment the list arrives, so that step has no deadline of its own. The settlement clock does not run while the customer decides: it starts from their answer. Holidays are a fixed list for 2026 and 2027, and days end at midnight UTC, which a real system would not do.

A transfer that settled on time stays on time if a dividend turns up later.

## The customer's view

`src/server/customer.ts` turns the same data into what the owner should see. It has five rules: never sell or leave anything behind without an answer, never show an amount in doubt as final, change the message as soon as a problem is found, give no date before one is known, and use no internal words. While the books disagree it shows what Northgate sent, marked as being checked.

## Who is acting

Choosing a person starts a **visit**: a random token in a cookie that scripts cannot read, with only its hash stored. The server looks up the person for every request. The name on an approval comes from there and never from the request, so sending someone else's name does nothing.

| Role | May do |
|---|---|
| Staff | see everything, decide on breaks, run the simulation |
| Customer | see their own page and answer the question on it |

There are no passwords. Every person is invented and a visitor is meant to play all of them, so a password would protect nothing and would mean handling real people's secrets. What is real is everything after that point.

## The public demo

With `DEMO=on`, each visitor gets a **database of their own**, copied from a prepared one with `CREATE DATABASE ... TEMPLATE`.

| Alternative | Why not |
|---|---|
| A visitor column on every table | Every query would have to remember to filter by it, and one that forgot would leak. |
| Deleting a visitor's rows afterwards | The ledger refuses deletes, on purpose. Dropping the whole copy needs no exception to that. |

- Copies are dropped two hours after the visitor was last seen. At most 40 exist at once. When full, one that has been idle for 15 minutes makes room, and otherwise new visitors are asked to come back.
- Two servers can share one database, as happens while a new version takes over. Making and dropping copies happens one at a time under a Postgres lock, so a server that is starting never drops a copy another is still making. Postgres releases the lock if its holder stops. After a crash, copies that belong to nobody are dropped at the next start.
- The server listens before its data is ready. The first page needs no data, and signing in waits.
- One address may start 10 copies an hour and send 240 requests a minute. These counts are in memory, so each server keeps its own and two servers allow up to twice as much.
- It runs as an ordinary database owner, since hosted databases do not hand out superusers. A test does exactly that.

The prepared original is made again once a day, because its dates are relative to the day it was made.

Measured on a laptop with all 40 copies made and 36 visitors active for 20 seconds, each making about three requests a second: half the requests took under 13 ms and 95% under 72 ms, with 188 MB of memory for the server and 387 MB of disk for the databases.

## Volume

The first version of the queue loaded the newest 300 transfers and sorted them in the server. That was not only a speed problem: anything older was missing. With 50,000 transfers it reported 5 that needed a person when there were 860.

| Change | Why |
|---|---|
| Postgres counts, sorts and pages the queue | Every transfer is covered, and only 50 rows leave the database |
| `due_at` and `settled_at` are stored on the transfer | The deadline used to be worked out from the audit trail, so finding the late ones meant reading all of it |
| Partial indexes on open breaks and on transfers under way | Finished transfers pile up, but the ones that need work stay few |
| The nightly check reads 500 transfers at a time | One at a time, most of the work is round trips to the database |

**The nightly check** (`src/recon/batch.ts`) works in two steps. It reads a batch in one snapshot, without locks, and compares what the books call for with what is on record. Only where these differ does it go through the same locked path as everything else, which looks again before it changes anything. A stale read can therefore never cause a wrong change. At worst a transfer that changed during the run waits for the next one. One that cannot be checked is reported and does not stop the rest.

What would slow down next:

- **Counting for the filter buttons reads every transfer.** It takes about 18 ms at 50,000 and grows in step with the number of transfers, so in the millions the counts would have to be kept up to date instead.
- **Pages are found by skipping rows.** The last of nearly 1,000 pages takes 30 ms instead of 17. A row can also shift between pages while the queue changes.
- **Playing a transfer through takes many small transactions**, about 48 transfers a second here, because every message is its own transaction and every record is hashed into its chain.
- **`npm run verify` recomputes every hash**, one transfer after another: 27 s for 1.4 million records.

## Main choices

| Choice | Why |
|---|---|
| Both books in one database | The subject is the reconciliation logic. Real firms would exchange statements instead. |
| Northgate's ledger is taken as the truth for what was sent | Harbour can only record what it was told. A mistake in Northgate's own books would not be found. |
| Matching by quantity | It keeps the duplicate problem real: a retry under a new id looks like a second genuine lot, so the receiver cannot simply refuse it. |
| Simulated clock per transfer | Days of delay can be tested in milliseconds. |
| Node runs the TypeScript directly | No server build step. |
| Numbered SQL files for migrations | Existing data survives an upgrade, and 30 lines replace a tool. A test upgrades a database from the first version. |
| Plain SQL through `pg`, no ORM | The constraints are the point, so they should be visible. |
| Black and white screens with one yellow | It works like a highlighter on a printed ledger. Yellow marks only what does not match or is waiting for an answer, always next to words that say so. |

Left out: passwords, a transfer refused by the old firm, cost basis, currency conversion and trade settlement.

## Optional AI wording

By default every explanation comes from a template in `src/recon/explain.ts`. With `AI_WORDING=on`, an open break also has a **Say it in simpler words** button, which asks Claude to reword the reason (`src/recon/reword.ts`).

By then the code has already found and classified the break and proposed the fix. The model gets only the finished explanation: title, reason and evidence. It has no tools and no database access, and its text is never stored, so it cannot match, classify or post anything.

The template stays if the call fails, takes over 20 seconds or is refused, or if the text:

- is empty, or longer than 500 characters
- contains a number or security that is not in the facts
- drops the doubt from a reason that says "probably" or "unknown"

These checks cannot prove that the meaning is unchanged. For example, they would not notice the two firms' names being swapped. That is why the text is labelled as AI, the original evidence and fix stay beside it, and one click brings the standard text back.
