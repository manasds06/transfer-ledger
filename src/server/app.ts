import express, { type NextFunction, type Request, type Response } from 'express'
import { ANALYSTS } from '../analysts.ts'
import type { Pool } from '../db.ts'
import { BUSY_WEEK_SIZE, createBusyWeek, createDemoTransfer } from '../demo.ts'
import { approveBreak, rejectBreak, reopenBreak } from '../recon/reconcile.ts'
import type { Reworder } from '../recon/reword.ts'
import { nextMessage, passTime, runUntilAttention } from '../service.ts'
import { answerForCustomer, BadAnswer, NotAsked } from '../transfer/decisions.ts'
import { FaultNotPossible, type FaultType } from '../transfer/faults.ts'
import { injectDemoFault } from '../transfer/simulator.ts'
import { NotFound } from '../transfer/transfers.ts'
import type { CustomerView } from './customer.ts'
import { limiter } from './limits.ts'
import { readQueue, SHOWS, type QueueRequest } from './queue.ts'
import { viewTransfer } from './view.ts'
import { DemoFull, type Person, type Visit, type Visits } from './visits.ts'

class BadRequest extends Error {}
class Full extends Error {}
class NotSignedIn extends Error {}
class NotAllowed extends Error {}
class TooMany extends Error {}

export type Session = { person: Person | null; aiWording: boolean; demo: boolean }

/** What a signed-in customer gets. */
export type OwnTransfer = { id: number; customer: string; view: CustomerView }

const FAULTS: FaultType[] =
  ['MISSING_POSITION', 'DUPLICATE_MESSAGE', 'WRONG_QUANTITY', 'LATE_DIVIDEND', 'STUCK_TRANSFER']

function idOf(req: Request): number {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) throw new BadRequest('That id is not valid')
  return id
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) throw new BadRequest(`${what} must be one of: ${allowed.join(', ')}`)
  return value as T
}

/** Which part of the queue to show: ?show=waiting&page=1&find=maya, all optional. */
function queueRequest({ show = 'waiting', page = '1', find = '' }: Request['query']): QueueRequest {
  if (typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) throw new BadRequest('That page is not valid')
  if (typeof find !== 'string' || find.length > 80 || find.includes('\0')) throw new BadRequest('Search for up to 80 characters')
  return { show: oneOf(show, SHOWS, 'show'), page: Number(page), find }
}

/** The customer of one transfer or, if none is named, one who has a decision to make. */
async function findCustomer(pool: Pool, transfer: unknown): Promise<Person> {
  if (transfer !== undefined && !Number.isInteger(transfer)) throw new BadRequest('That transfer is not valid')
  const find = async (where: string, values: unknown[] = []) => (await pool.query(
    `SELECT id, customer_name AS name FROM transfers WHERE ${where} ORDER BY id DESC LIMIT 1`, values)).rows[0]
  const found = transfer !== undefined ? await find('id = $1::bigint', [transfer])
    : await find(`state = 'AWAITING_CUSTOMER'`) ?? await find('true')
  if (!found) throw new NotFound('There is no such customer')
  return { role: 'customer', name: found.name, transferId: found.id }
}

async function ownTransfer(pool: Pool, id: number): Promise<OwnTransfer> {
  const { customer, customerView } = await viewTransfer(pool, id)
  return { id, customer, view: customerView }
}

/** The cookie's value, without a library: we only ever set this one. */
function tokenOf(req: Request): string | null {
  return /(?:^|;\s*)visit=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null
}

type Options = {
  webFolder?: string
  reword?: Reworder
  /** Set for the public demo, which needs limits that your own computer does not. */
  demo?: { copiesPerHour: number; requestsPerMinute: number; proxies: number }
}

export function createApp(visits: Visits, options: Options = {}) {
  const { webFolder, reword, demo } = options
  const mostTransfers = demo ? 80 : Infinity // each visitor's copy takes up room on the host
  const app = express()
  app.disable('x-powered-by')
  if (demo) app.set('trust proxy', demo.proxies) // so that req.ip is the visitor and not the host's proxy
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    })
    next()
  })
  app.get('/api/health', (_req, res) => { res.json({ ok: true }) }) // before the limits, for the host's checks

  const allowRequest = demo ? limiter(demo.requestsPerMinute, 60_000) : () => true
  const allowCopy = demo ? limiter(demo.copiesPerHour, 3_600_000) : () => true
  app.use((req, _res, next) => { // the page's own files too: sending them is not free everywhere
    if (!allowRequest(req.ip ?? '')) throw new TooMany('That is a lot of requests. Wait a minute, then try again')
    next()
  })
  app.use(express.json({ limit: '10kb' }))
  // Requiring JSON means another website cannot post here from the user's browser.
  app.use('/api', async (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) throw new BadRequest('Send JSON')
    const token = tokenOf(req)
    res.locals.visit = token && await visits.find(token)
    next()
  })

  /* Who is asking comes from the visit, never from the request, so nobody can sign with another name. */
  const visitOf = (res: Response) => res.locals.visit as Visit | null
  const staff = (res: Response) => {
    const visit = visitOf(res)
    if (!visit?.person) throw new NotSignedIn('Sign in first')
    if (visit.person.role !== 'analyst') throw new NotAllowed('Only staff can do this')
    return { pool: visit.pool, name: visit.person.name }
  }
  const customer = (res: Response) => {
    const visit = visitOf(res)
    if (!visit?.person) throw new NotSignedIn('Sign in first')
    if (visit.person.role !== 'customer') throw new NotAllowed('Only the customer can do this')
    return { pool: visit.pool, transferId: visit.person.transferId }
  }

  // The page asks for this first. A robot that only reads the page does not, so it never wakes the database.
  app.get('/api/session', (_req, res) => {
    visits.wake?.()
    const session: Session = { person: visitOf(res)?.person ?? null, aiWording: reword !== undefined, demo: demo !== undefined }
    res.json(session)
  })

  /**
   * There are no passwords: everyone here is made up, and a visitor plays all of them.
   * Send { as: a staff name }, { as: 'customer', transfer? } or { as: null } to sign out.
   */
  app.post('/api/session', async (req, res) => {
    const as = req.body.as === null ? null : oneOf(req.body.as, [...ANALYSTS, 'customer'], 'as')
    let visit = visitOf(res)
    if (!visit) {
      if (as === null) return void res.json({ person: null })
      if (!allowCopy(req.ip ?? '')) throw new TooMany('You have started several demos already. Try again in an hour')
      const token = await visits.start()
      res.cookie('visit', token, { httpOnly: true, sameSite: 'lax', secure: demo !== undefined, maxAge: 30 * 86_400_000 })
      visit = (await visits.find(token))!
    }
    const person: Person | null = as === null ? null
      : as === 'customer' ? await findCustomer(visit.pool, req.body.transfer) : { role: 'analyst', name: as }
    await visits.setPerson(visit, person)
    res.json({ person })
  })

  // All a customer can read: their own page, without the books, the breaks or the audit trail.
  app.get('/api/my-transfer', async (_req, res) => {
    const { pool, transferId } = customer(res)
    res.json(await ownTransfer(pool, transferId))
  })
  app.post('/api/my-transfer/answer', async (req, res) => {
    const { pool, transferId } = customer(res)
    const { answer } = req.body
    if (answer !== 'cancel' && (typeof answer !== 'object' || answer === null)) throw new BadRequest('Send an answer')
    await answerForCustomer(pool, transferId, answer)
    res.json(await ownTransfer(pool, transferId))
  })

  app.get('/api/transfers', async (req, res) => {
    res.json(await readQueue(staff(res).pool, queueRequest(req.query)))
  })

  app.post('/api/transfers', async (req, res) => {
    const { pool } = staff(res)
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
    if (rows[0].n >= mostTransfers) throw new Full('There are already enough transfers to look at')
    res.status(201).json(await viewTransfer(pool, await createDemoTransfer(pool, req.body.snag === true)))
  })

  app.post('/api/busy-week', async (_req, res) => {
    const { pool } = staff(res)
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
    if (rows[0].n + BUSY_WEEK_SIZE > mostTransfers) throw new Full('There are already enough transfers to look at')
    await createBusyWeek(pool)
    res.status(201).json({ added: BUSY_WEEK_SIZE })
  })

  app.get('/api/transfers/:id', async (req, res) => { res.json(await viewTransfer(staff(res).pool, idOf(req))) })

  app.post('/api/transfers/:id/clock', async (req, res) => {
    const { pool } = staff(res)
    const id = idOf(req)
    const to = oneOf(req.body.to, ['next_message', 'next_day', 'attention'], 'to')
    if (to === 'next_message') await nextMessage(pool, id)
    else if (to === 'next_day') await passTime(pool, id, 24)
    else await runUntilAttention(pool, id)
    res.json(await viewTransfer(pool, id))
  })

  app.post('/api/transfers/:id/faults', async (req, res) => {
    const { pool } = staff(res)
    const id = idOf(req)
    await injectDemoFault(pool, id, oneOf(req.body.type, FAULTS, 'type'))
    res.json(await viewTransfer(pool, id))
  })

  app.post('/api/breaks/:id/decision', async (req, res) => {
    const { pool, name } = staff(res)
    const id = idOf(req)
    const decision = oneOf(req.body.decision, ['approve', 'reject', 'reopen'], 'decision')
    if (decision === 'approve') res.json(await approveBreak(pool, id, name))
    else if (decision === 'reject') {
      const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : ''
      if (!reason || reason.length > 500) throw new BadRequest('Give a reason of up to 500 characters')
      res.json(await rejectBreak(pool, id, name, reason))
    } else {
      await reopenBreak(pool, id, name)
      res.json({ outcome: 'reopened' })
    }
  })

  // Changes nothing: it reads the stored explanation and returns other words for it.
  app.post('/api/breaks/:id/wording', async (req, res) => {
    const { pool } = staff(res)
    const id = idOf(req)
    const { rows } = await pool.query('SELECT explanation FROM breaks WHERE id = $1', [id])
    if (!rows[0]) throw new NotFound(`There is no break ${id}`)
    const { explanation } = rows[0]
    res.json(reword ? await reword(id, explanation) : { source: 'template', text: explanation.reason })
  })

  app.use('/api', () => { throw new NotFound('There is nothing at this address') })
  if (webFolder) app.use(express.static(webFolder))

  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof NotFound ? 404
      : err instanceof NotSignedIn ? 401
      : err instanceof NotAllowed ? 403
      : err instanceof TooMany ? 429
      : err instanceof DemoFull ? 503
      : err instanceof BadRequest || err instanceof BadAnswer ? 400
      : err instanceof FaultNotPossible || err instanceof NotAsked || err instanceof Full ? 409
      : err.status ?? 500 // express.json sets a status for malformed bodies
    const unexpected = status >= 500 && !(err instanceof DemoFull)
    if (unexpected) console.error(err)
    res.status(status).json({ error: unexpected ? 'Something went wrong on the server. Check where things stand before trying again.' : err.message })
  })
  return app
}
