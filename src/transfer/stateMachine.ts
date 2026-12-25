export const STATES = [
  'REQUESTED', 'ACCEPTED', 'LIST_CONFIRMED', 'DELIVERING', 'RECONCILING', 'COMPLETED',
] as const
export type State = (typeof STATES)[number]

/** Messages that move the transfer along, each from exactly one state to the next. */
export const PROTOCOL = {
  TRANSFER_REQUEST: { from: 'REQUESTED', to: 'ACCEPTED' },
  ASSET_LIST: { from: 'ACCEPTED', to: 'LIST_CONFIRMED' },
  DELIVERY_INSTRUCTION: { from: 'LIST_CONFIRMED', to: 'DELIVERING' },
  DELIVERY_COMPLETE: { from: 'DELIVERING', to: 'RECONCILING' },
} as const satisfies Record<string, { from: State; to: State }>
export type ProtocolMessage = keyof typeof PROTOCOL

/** DELIVERY and DIVIDEND_PAID change the books but not the state. */
export type MessageType = ProtocolMessage | 'DELIVERY' | 'DIVIDEND_PAID'

export type Decision =
  | { kind: 'move'; to: State } // handle it and change state
  | { kind: 'accept' }          // handle it, same state
  | { kind: 'too_early' }       // put it back in the queue
  | { kind: 'stale' }           // already past this point, ignore it

/** Decides what an arriving message may do. Every message goes through here. */
export function decide(state: State, type: MessageType): Decision {
  const now = STATES.indexOf(state)
  if (type === 'DIVIDEND_PAID') return { kind: 'accept' }
  if (type === 'DELIVERY') {
    return now >= STATES.indexOf('DELIVERING') ? { kind: 'accept' } : { kind: 'too_early' }
  }
  const { from, to } = PROTOCOL[type]
  if (state === from) return { kind: 'move', to }
  return now < STATES.indexOf(from) ? { kind: 'too_early' } : { kind: 'stale' }
}

/** The message a transfer is waiting for, or null if it is not waiting for one. */
export function awaitedMessage(state: State): ProtocolMessage | null {
  const types = Object.keys(PROTOCOL) as ProtocolMessage[]
  return types.find((type) => PROTOCOL[type].from === state) ?? null
}
