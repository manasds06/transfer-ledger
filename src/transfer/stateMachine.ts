/** The steps of a move, in order. */
export const STEPS = [
  'REQUESTED', 'ACCEPTED', 'LIST_CONFIRMED', 'DELIVERING', 'RECONCILING', 'COMPLETED',
] as const
/** A move can also leave that path: to ask the customer something, or for good. */
export type State = (typeof STEPS)[number] | 'AWAITING_CUSTOMER' | 'CANCELLED'

/** How far along the path a state is. Both side states branch off once the list is confirmed. */
export function stepOf(state: State): number {
  return STEPS.indexOf(state === 'AWAITING_CUSTOMER' || state === 'CANCELLED' ? 'LIST_CONFIRMED' : state)
}

/** Messages that move the transfer along, each from exactly one state to the next. */
export const PROTOCOL = {
  TRANSFER_REQUEST: { from: 'REQUESTED', to: 'ACCEPTED' },
  ASSET_LIST: { from: 'ACCEPTED', to: 'LIST_CONFIRMED' },
  DELIVERY_INSTRUCTION: { from: 'LIST_CONFIRMED', to: 'DELIVERING' },
  DELIVERY_COMPLETE: { from: 'DELIVERING', to: 'RECONCILING' },
} as const satisfies Record<string, { from: State; to: State }>
export type ProtocolMessage = keyof typeof PROTOCOL

/** These do not move the transfer along. DELIVERY and DIVIDEND_PAID do change the books. */
export type MessageType = ProtocolMessage | 'DELIVERY' | 'DIVIDEND_PAID' | 'TRANSFER_CANCELLED'

export type Decision =
  | { kind: 'move'; to: State } // handle it and change state
  | { kind: 'accept' }          // handle it, same state
  | { kind: 'too_early' }       // put it back in the queue
  | { kind: 'stale' }           // already past this point, ignore it

/** Decides what an arriving message may do. Every message goes through here. */
export function decide(state: State, type: MessageType): Decision {
  const now = stepOf(state)
  if (type === 'DIVIDEND_PAID' || type === 'TRANSFER_CANCELLED') return { kind: 'accept' }
  if (state === 'CANCELLED') return { kind: 'stale' }
  if (type === 'DELIVERY') {
    return now >= stepOf('DELIVERING') ? { kind: 'accept' } : { kind: 'too_early' }
  }
  const { from, to } = PROTOCOL[type]
  if (state === from) return { kind: 'move', to }
  return now < stepOf(from) ? { kind: 'too_early' } : { kind: 'stale' }
}

/** The message a transfer is waiting for, or null if it is not waiting for one. */
export function awaitedMessage(state: State): ProtocolMessage | null {
  const types = Object.keys(PROTOCOL) as ProtocolMessage[]
  return types.find((type) => PROTOCOL[type].from === state) ?? null
}
