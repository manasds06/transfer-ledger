import Anthropic from '@anthropic-ai/sdk'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Explanation } from '../src/recon/explain.ts'
import { createReworder, problemWith } from '../src/recon/reword.ts'
import { createApp } from '../src/server/app.ts'
import { runUntilAttention } from '../src/service.ts'
import { getBreaks, newTransfer, useTestDatabase } from './helpers.ts'

const explanation: Explanation = {
  title: '4.55 BRCH shares booked instead of 45.5',
  reason: 'Harbour booked a different quantity from the one Northgate sent. The quantity probably changed on the way.',
  evidence: ['Northgate entry 7 sent 45.5 BRCH shares on Dec 25, 8:00 a.m.', 'Harbour entry 12 booked 4.55 BRCH shares on Dec 25, 10:00 a.m.'],
}
const GOOD = 'Northgate sent 45.5 BRCH shares but Harbour booked 4.55. The number probably changed on the way.'

/** Stands in for the Claude API, so the real SDK is used but nothing leaves the machine. */
let api: Server
let reply: { status?: number; text?: string; stop?: string; hang?: boolean }
let requests: { system: string; model: string; messages: { content: string }[] }[]
const client = (timeout?: number) => {
  const real = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` })
  if (timeout) {
    const create = real.messages.create.bind(real.messages)
    real.messages.create = ((body: never, options: object) => create(body, { ...options, timeout })) as never
  }
  return real
}
beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  api = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    if (reply.hang) return
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply.status ? { type: 'error', error: { type: 'api_error', message: 'no' } } : {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_sequence: null,
      stop_reason: reply.stop ?? 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      content: reply.text === undefined ? [] : [{ type: 'text', text: reply.text }],
    }))
  }).listen(0, '127.0.0.1')
  await new Promise((resolve) => api.once('listening', resolve))
})
beforeEach(() => { reply = { text: GOOD }; requests = [] })
afterAll(() => { api.closeAllConnections(); api.close() })

const standard = { source: 'template', text: explanation.reason }

describe('checking a rewording', () => {
  it.each<[string, string, RegExp | null]>([
    ['the same facts', GOOD, null],
    ['a changed number', GOOD.replace('4.55', '4.5'), /number/],
    ['an invented date', `${GOOD} This was on Dec 31.`, /number/],
    ['another security', GOOD.replace('BRCH', 'ALDR'), /name/],
    ['lost doubt', 'Northgate sent 45.5 but Harbour booked 4.55 because the message changed.', /certain/],
    ['nothing', '', /empty/],
    ['an essay', `${GOOD} `.repeat(9), /long/],
  ])('%s', (_name, text, problem) => {
    const found = problemWith(text, explanation)
    if (problem) expect(found).toMatch(problem)
    else expect(found).toBeNull()
  })
})

describe('asking for a rewording', () => {
  it('returns the new words, and sends only the explanation', async () => {
    expect(await createReworder(client)(1, explanation)).toEqual({ source: 'ai', text: GOOD })
    expect(JSON.parse(requests[0]!.messages[0]!.content)).toEqual(explanation)
  })

  it.each<[string, typeof reply]>([
    ['the API is down', { status: 500 }],
    ['the key is wrong', { status: 401 }],
    ['the rate limit is reached', { status: 429 }],
    ['the model refuses', { text: '', stop: 'refusal' }],
    ['the answer is cut off', { text: GOOD, stop: 'max_tokens' }],
    ['a number is invented', { text: `${GOOD} That is 999 short.` }],
    ['there is no text', {}],
  ])('uses the template when %s', async (_name, bad) => {
    reply = bad
    expect(await createReworder(client)(1, explanation)).toEqual(standard)
  })

  it('uses the template when the API does not answer in time', async () => {
    reply = { hang: true }
    expect(await createReworder(() => client(100))(1, explanation)).toEqual(standard)
  })

  it('uses the template when there are no credentials', async () => {
    const reword = createReworder(() => { throw new Error('no credentials') })
    expect(await reword(1, explanation)).toEqual(standard)
  })

  it('asks once for a double click, and again after a failure', async () => {
    const reword = createReworder(client)
    reply = { status: 500 }
    await reword(1, explanation)
    reply = { text: GOOD }
    const both = await Promise.all([reword(1, explanation), reword(1, explanation)])
    expect(both.map((w) => w.source)).toEqual(['ai', 'ai'])
    expect(requests).toHaveLength(2)
  })
})

describe('through the api', () => {
  const db = useTestDatabase()

  it.each([true, false])('changes nothing in the database (AI wording on: %s)', async (on) => {
    const id = await newTransfer(db.pool, [{ type: 'WRONG_QUANTITY', nth: 2, how: 'zero_lost' }])
    await runUntilAttention(db.pool, id)
    const [found] = await getBreaks(db.pool, id, 'open')
    const everything = async () => (await db.pool.query(
      `SELECT (SELECT json_agg(b) FROM breaks b) b, (SELECT json_agg(e) FROM entries e) e,
              (SELECT json_agg(a) FROM audit_log a) a, (SELECT json_agg(t) FROM transfers t) t`)).rows[0]
    const before = await everything()

    reply = { text: 'The quantity probably changed on the way to Harbour.' }
    const server = createApp(db.pool, on ? { reword: createReworder(client) } : {}).listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
    const post = (path: string) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(await (await fetch(`${base}/settings`)).json()).toEqual({ aiWording: on })
    expect(await (await post(`/breaks/${found!.id}/wording`)).json()).toMatchObject({ source: on ? 'ai' : 'template' })
    expect((await post('/breaks/999999/wording')).status).toBe(404)
    server.close()

    expect(requests).toHaveLength(on ? 1 : 0)
    expect(await everything()).toEqual(before)
  })
})
