import type { MessageType, State } from './transfer/stateMachine.ts'

const dateTime = new Intl.DateTimeFormat('en-CA', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
})
/** "Dec 27, 1:00 p.m." in UTC, the same in explanations and on screen. */
export const formatTime = (at: Date | string) => dateTime.format(new Date(at))

const day = new Intl.DateTimeFormat('en-CA', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
/** "Mon, Dec 29" in UTC. */
export const formatDay = (at: Date | string) => day.format(new Date(at))

/** ASSET_LIST -> "asset list" */
export const messageName = (type: MessageType) => type.toLowerCase().replace('_', ' ')

export const STATE_NAMES: Record<State, string> = {
  REQUESTED: 'Requested',
  ACCEPTED: 'Accepted',
  LIST_CONFIRMED: 'List confirmed',
  DELIVERING: 'Delivering',
  RECONCILING: 'Checking books',
  COMPLETED: 'Completed',
}
