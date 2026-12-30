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
import { readQueue } from './queue.ts'
import { viewTransfer } from './view.ts'

class BadRequest extends Error {}
class Full extends Error {}

const MOST_TRANSFERS = 300 // the queue shows them all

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

export function createApp(pool: Pool, options: { webFolder?: string; reword?: Reworder } = {}) {
  const { webFolder, reword } = options
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '10kb' }))
  // Requiring JSON means another website cannot post here from the user's browser.
  app.use('/api', (req, _res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) throw new BadRequest('Send JSON')
    next()
  })

  app.get('/api/settings', (_req, res) => { res.json({ aiWording: reword !== undefined }) })

  app.get('/api/transfers', async (_req, res) => { res.json(await readQueue(pool)) })

  app.post('/api/transfers', async (req, res) => {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
    if (rows[0].n >= MOST_TRANSFERS) throw new Full('There are already enough transfers to look at')
    res.status(201).json(await viewTransfer(pool, await createDemoTransfer(pool, req.body.snag === true)))
  })

  app.post('/api/busy-week', async (_req, res) => {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM transfers')
    if (rows[0].n + BUSY_WEEK_SIZE > MOST_TRANSFERS) throw new Full('There are already enough transfers to look at')
    await createBusyWeek(pool)
    res.status(201).json(await readQueue(pool))
  })

  app.get('/api/transfers/:id', async (req, res) => { res.json(await viewTransfer(pool, idOf(req))) })

  app.post('/api/transfers/:id/clock', async (req, res) => {
    const id = idOf(req)
    const to = oneOf(req.body.to, ['next_message', 'next_day', 'attention'], 'to')
    if (to === 'next_message') await nextMessage(pool, id)
    else if (to === 'next_day') await passTime(pool, id, 24)
    else await runUntilAttention(pool, id)
    res.json(await viewTransfer(pool, id))
  })

  app.post('/api/transfers/:id/faults', async (req, res) => {
    const id = idOf(req)
    await injectDemoFault(pool, id, oneOf(req.body.type, FAULTS, 'type'))
    res.json(await viewTransfer(pool, id))
  })

  // The customer's own decision, so there is no analyst's name on it.
  app.post('/api/transfers/:id/answer', async (req, res) => {
    const id = idOf(req)
    const { answer } = req.body
    if (answer !== 'cancel' && (typeof answer !== 'object' || answer === null)) throw new BadRequest('Send an answer')
    await answerForCustomer(pool, id, answer)
    res.json(await viewTransfer(pool, id))
  })

  app.post('/api/breaks/:id/decision', async (req, res) => {
    const id = idOf(req)
    const actor = oneOf(req.body.actor, ANALYSTS, 'actor')
    const decision = oneOf(req.body.decision, ['approve', 'reject', 'reopen'], 'decision')
    if (decision === 'approve') res.json(await approveBreak(pool, id, actor))
    else if (decision === 'reject') {
      const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : ''
      if (!reason || reason.length > 500) throw new BadRequest('Give a reason of up to 500 characters')
      res.json(await rejectBreak(pool, id, actor, reason))
    } else {
      await reopenBreak(pool, id, actor)
      res.json({ outcome: 'reopened' })
    }
  })

  // Changes nothing: it reads the stored explanation and returns other words for it.
  app.post('/api/breaks/:id/wording', async (req, res) => {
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
      : err instanceof BadRequest || err instanceof BadAnswer ? 400
      : err instanceof FaultNotPossible || err instanceof NotAsked || err instanceof Full ? 409
      : err.status ?? 500 // express.json sets a status for malformed bodies
    if (status >= 500) console.error(err)
    res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server. Check where things stand before trying again.' : err.message })
  })
  return app
}
