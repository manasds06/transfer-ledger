# Hosting the public demo for free

The app runs on [Render](https://render.com/docs/free) from [render.yaml](../render.yaml), and its databases are on [Neon](https://neon.com/docs/introduction/plans).

1. In Neon, make a project in **AWS US East (N. Virginia)** with Postgres 17. Copy its connection string with **connection pooling off**, so the address has no `-pooler` in it.
2. In Render, choose **New, Blueprint**, pick this repository, and paste the connection string when it asks for `DATABASE_URL`. That is the only place it goes.

Render then deploys every commit on `main` that passes CI.

What to expect on the free plans:

- **The site sleeps after 15 minutes without visitors.** Render says waking takes about a minute.
- **At most 20 visitors have their own copy at once**, about 10 MB each. Neon allows 1 GB and about 100 connections, and each copy uses up to 4.
- **Everything is made up and short-lived**, so there are no backups.

Tested locally in a container held to a tenth of a CPU and 512 MB, as a database user without superuser rights: 17 s from a restart to answering, 39 MB of memory, and with 5 visitors at once half the requests took under 0.2 s, 95% under 0.7 s, and the slowest 1.6 s.
