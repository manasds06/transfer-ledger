import Anthropic from '@anthropic-ai/sdk'
import type { Explanation } from './explain.ts'

/** Either the model's wording, or the template with nothing changed. */
export type Wording = { source: 'ai' | 'template'; text: string }
export type Reworder = (breakId: number, explanation: Explanation) => Promise<Wording>

const INSTRUCTIONS = `You reword one explanation for an operations analyst at a brokerage.
You get a title, a reason and the evidence. Rewrite the reason in one to three short, plain sentences.
- Use only facts given to you. Add no causes, advice, amounts, dates or names.
- Copy every number exactly, in digits.
- If the reason says something is probable or unknown, keep it that way.
- Keep straight which firm sent and which firm booked.
Reply with the rewritten reason only, as plain text.`

const numbersIn = (text: string) =>
  (text.match(/\d[\d,]*(\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ''))
const tickersIn = (text: string) => text.match(/\b[A-Z]{3,}\b/g) ?? []
const UNCERTAIN = /\b(probably|likely|may|might|could|unknown|unclear|not known)\b/i

/**
 * Says why a rewording cannot be shown, or null if it passes. These checks catch invented
 * numbers and lost doubt. They cannot prove the meaning is the same, so the screen always
 * shows the original evidence next to it.
 */
export function problemWith(text: string, { title, reason, evidence }: Explanation): string | null {
  if (text === '') return 'it is empty'
  if (text.length > 500) return 'it is too long'
  const source = [title, reason, ...evidence].join('\n')
  const numbers = new Set(numbersIn(source))
  if (numbersIn(text).some((n) => !numbers.has(n))) return 'it has a number that is not in the facts'
  const tickers = new Set(tickersIn(source))
  if (tickersIn(text).some((t) => !tickers.has(t))) return 'it has a name that is not in the facts'
  if (UNCERTAIN.test(reason) && !UNCERTAIN.test(text)) return 'it sounds more certain than the facts'
  return null
}

/**
 * Asks Claude to reword explanations. Any failure gives the template instead, so nothing
 * depends on this working. Results are kept in memory only, never in the database.
 */
export function createReworder(makeClient = () => new Anthropic()): Reworder {
  const ready = new Map<number, Promise<Wording>>()

  async function ask(explanation: Explanation): Promise<Wording> {
    const response = await makeClient().messages.create({
      model: 'claude-opus-5-6',
      max_tokens: 4000, // includes the model's thinking
      output_config: { effort: 'low' },
      system: INSTRUCTIONS,
      messages: [{ role: 'user', content: JSON.stringify(explanation) }],
    }, { timeout: 20_000, maxRetries: 0 }) // someone is waiting, and the template is ready
    if (response.stop_reason !== 'end_turn') throw new Error(`the model stopped early: ${response.stop_reason}`)
    const text = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(' ').replace(/\s+/g, ' ').trim()
    const problem = problemWith(text, explanation)
    if (problem) throw new Error(`the wording was refused because ${problem}`)
    return { source: 'ai', text }
  }

  return (breakId, explanation) => {
    const known = ready.get(breakId)
    if (known) return known
    const wording = ask(explanation).catch((err: Error): Wording => {
      console.warn(`Break ${breakId} keeps its standard wording: ${err.message}`)
      ready.delete(breakId) // so that a later click tries again
      return { source: 'template', text: explanation.reason }
    })
    ready.set(breakId, wording) // stored before it finishes, so a double click asks once
    return wording
  }
}
