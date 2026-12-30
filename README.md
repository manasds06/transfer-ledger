# Transfer Ledger

When a customer moves an investment account from one brokerage to another, the two firms' books can end up disagreeing: a delivery is lost, a message is booked twice, a dividend lands in the old account. Transfer Ledger simulates those moves on a double-entry ledger. It asks the customer when something cannot move, finds out when and why the books stop matching, puts the problems in a queue by deadline and value, and proposes corrections that people have to approve.

![The work queue: transfers that need a person, with what is wrong, the money out of place and the deadline](docs/queue.png)

Everything is simulated. Northgate and Harbour are invented brokerages, the customers, securities, prices and amounts are made up, and the project is not connected to or based on any real firm.

## Why this problem

Account transfers are being reworked in Canada right now. In July 2026 the investment regulator, CIRO, [republished proposed rules](https://www.bcsc.bc.ca/-/media/PWS/New-Resources/Industry/Marketplaces-SROs-and-Market-Infrastructure/SROs/2026/CIRO--Rules-Bulletin--RFC--Modernization-of-requirements-for-account-transfers-and-bulk-account-movements-July-23-2026.pdf) with a deadline for each step, saying that transfers still rely too much on manual work. Its [white paper](https://www.ciro.ca/sites/default/files/2025-07/CIRO-White-Paper-Enhancing-Timely-and-Efficient-Account-Transfers-in-Canada.pdf) lists leftover dividends, manual errors and poor status tracking among the causes of delay. This project uses the proposed deadlines and tackles those three on a small scale.

## Run it

With Docker:

```sh
docker compose up --build   # http://localhost:4310
```

Or with Node 24 or newer, and Docker only for Postgres:

```sh
npm install
npm run db:up      # Postgres in a container, on port 55432
npm run build
npm start          # http://localhost:4310
```

The first start sets up two dozen made-up transfers.

## A two-minute tour

1. **The queue.** Choose **Priya Nair**, then open the transfer marked **Second approval**. It is worth more than $5,000, and Tom has already approved the fix.
2. **Two people.** Press **Switch person** and become Tom: he cannot approve twice. Switch back to Priya, approve, and watch the books agree again. The wrong entry is still there under **All ledger entries**, next to its reversal.
3. **The customer.** Open **What the customer sees** on a transfer with a problem. It never shows a number that is in doubt.
4. **A snag.** Press **New transfer with a snag**, then **Run until something happens**. Two investments cannot move. Staff cannot answer for the customer, so sign in as them: sell, leave behind or cancel, each with what it would mean.
5. **Break one yourself.** Press **New transfer**, then **Garble a quantity**, then **Run until something happens**.

| One transfer, its problem and the proposed fix | The same transfer on the customer's phone |
|---|---|
| ![A wrong booking, its evidence, the proposed fix and the audit trail](docs/transfer.png) | ![Plain progress steps, with amounts in doubt marked as being checked](docs/customer.png) |

<img src="docs/decision.png" width="390" alt="The customer is asked what to do with a fund that cannot move, with what each choice would mean">

### Optional: AI wording

Explanations come from plain templates. If you like, Claude can put one into simpler words when you ask. It never finds, classifies or fixes a break, and if it is unavailable or its text fails a check, you keep the standard wording.

```sh
cp .env.example .env
ant auth login     # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm start
```

Each request sends that one (made-up) explanation to the Claude API and is billed to your account.

## How well it works

`npm run eval` plays 1,500 seeded transfers through the real code and database: 300 without faults, 500 with one, 400 with two or three, and 300 in which something cannot move and the customer sells it, leaves it or cancels.

| Measure | Result |
|---|---|
| Faults noticed | 97.4% (1737 of 1783) |
| Faults given the right cause | 96.2% (1715 of 1783) |
| Fault-free transfers with a false alarm | 5.7% (23 of 406) |
| Books exactly right after approving the fixes | 100% (1500 of 1500) |

The misses are mostly pairs of faults that cancel each other out. The false alarms come mainly from messages that are slower than the detector allows for. [The full report](docs/evaluation.md) breaks this down and lists seeds to replay. These numbers describe this simulation, not real transfers.

### With 50,000 transfers

`npm run scale -- --transfers 50000` plays that many through the real code, then times it. This was on a laptop (Apple M5, with Postgres in a container limited to 3 cores):

| Measure | Result |
|---|---|
| Size | 50,000 transfers, 1.0 million ledger entries, 1.1 GB |
| Work queue, first page | half under 17 ms, 95% under 28 ms |
| Opening one transfer | half under 13 ms, 95% under 74 ms |
| Checking one transfer after another | 268 a second |
| Checking every transfer in batches | 7.8 s, or 6,405 a second |

Making the data took 17 minutes, about 48 transfers a second. [The design note](docs/design.md#volume) explains what had to change and what would slow down next.

## How it works

- **Ledger.** Amounts are integers, every entry balances per asset, and nothing is ever edited. Corrections are new entries. Postgres enforces all of this as well as the code: see [`db/migrations`](db/migrations).
- **Transfer.** An explicit state machine driven by messages. Repeated, reordered and delayed messages are safe, and so is stopping the server halfway.
- **Detection.** A pure function that compares the two sets of books. It reads through a database role that has no access to the injected faults.
- **Approval.** No correction can exist without an approval record, and from $5,000 up that takes two different people. Postgres refuses anything else. Approving checks the books again first, so double clicks, two approvers and late messages cannot post a fix twice.
- **Tamper evidence.** Every ledger entry and audit line is hashed together with the one before it. If someone with full database access switches the rules off and edits a record, `npm run verify` names the record.
- **Snags.** If the new firm cannot take an investment, nothing leaves until the customer has said what to do with it. Postgres refuses to send or sell anything the customer has not agreed to.
- **Sign-in.** The server decides who is acting from a cookie, never from the request, so nobody can sign with another name. Customers can read and answer for their own transfer and nothing else. There are no passwords, because everyone is made up.
- **Public demo.** With `DEMO=on`, every visitor gets a private copy of the database (about 40 ms to make), which is dropped after they leave.
- **Nightly check.** `npm run reconcile` compares every transfer's books in batches without locking, then locks and updates only those where something is new. It is safe to stop, repeat or run twice at once.
- **Deadlines.** Each step has a due date in clearing days, skipping weekends and market holidays.

[The design note](docs/design.md) explains the choices and what was left out.

| Folder | What is in it |
|---|---|
| `src/ledger` | posting and reversing entries |
| `src/transfer` | state machine, message handlers, what cannot move and the customer's answer, deadlines, simulated network, faults |
| `src/recon` | detection, fixes, values, explanations, approval |
| `src/eval` | scenario generator and scoring |
| `src/scale` | large volumes of transfers, and how long things take with them |
| `src/server`, `web` | API, sign-in, visitors' copies, queue, customer's view and screens |
| `db/migrations` | tables, and the rules Postgres enforces |

## Check it

```sh
npm run typecheck
npm test           # needs the database running
npm run eval       # under a minute
npm run verify     # recomputes the record chain of your local data
npm run eval -- --seed 393
npm run reconcile  # checks the books of every transfer in your local data
npm run scale      # makes 3,000 transfers in a separate database and times them, in about a minute
```

The tests include property-based checks of the ledger rules, and run against real Postgres in throwaway databases.

## Limits

- Sign-in has roles but no passwords: anyone can choose to be anyone. A real firm would connect its own staff and customer sign-in at that point.
- Both firms' books sit in one database, and Northgate's record of what it sent is assumed to be right.
- The record chain shows that something was changed, not who did it. Someone who rewrote the whole chain could only be caught by comparing its last hash with a copy kept elsewhere, which this project does not keep.
- The volume figures are from one laptop and simulated transfers, with a few requests at a time. They are not a claim about production load.
- One currency and no cost basis, so the customer is told that a sale may be taxed but not how much.
- Which investments cannot move is a fixed list, and sales happen at once at a fixed price.
