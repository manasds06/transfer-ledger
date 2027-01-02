# Running on AWS

[infra/app.ts](../infra/app.ts) describes everything: the database, the website and a spending alert. The website is ready but not live yet.

- **Aurora PostgreSQL Serverless**, in Ohio. It sleeps after five quiet minutes, when only storage is billed, and cannot grow past one unit ($0.12 an hour).
- **No password.** With `DATABASE_LOGIN=aws`, [src/db.ts](../src/db.ts) asks AWS for a token that lasts 15 minutes. The database has a public address, but accepts only AWS identities that have permission.
- **The website** is the same Express server, run by Lambda as a Web Function. It starts when somebody visits and stops when nobody does. AWS may run two at once at most, and accepts 100 requests a second.
- **Few permissions.** The website may write its own logs and log in to this one database, and nothing else.
- **Nothing keeps the database awake.** There are no timers on Lambda. Opening the page wakes the database, makes new data once a day, and the next person to sign in clears away abandoned copies. A robot that only reads the page wakes nothing.
- **An email at $5 a month.** It counts usage before credits, since credits would otherwise hide it. It warns and does not stop anything.

## Use it

Sign in with `aws login`, run `npm ci --prefix infra`, and put `ALERT_EMAIL` in `.env`. Then:

| Command | What it does |
|---|---|
| `npm run aws:up` | Packages the app, then creates or updates everything |
| `npm run aws:check` | Tries what the demo needs, with the app's own code, and removes what it made |
| `npm run aws:down` | Deletes the website, and the database with its data, and lists what is left. The free alert stays |

## What was measured

On January 2, 2027, from a laptop about 29 ms away from the database:

| | |
|---|---|
| Create the database | 26 s |
| Copy it for one visitor | 0.7 s |
| Copy it for three visitors at once | 3.2 s |
| Prepare the original, two dozen transfers | 64 s |
| Fall asleep after the last use | about 6 minutes |
| Wake up | 20 s |

The ledger's rules still hold inside a copy: it refuses to edit or delete an entry.

**One surprise.** Creating this kind of database through CloudFormation failed twice with an internal error at AWS. It worked once the database had a tag, which is a [known problem](https://github.com/aws/aws-cdk/pull/39676).
