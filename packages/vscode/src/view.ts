import type { Refusal } from './service.ts'

export const LIVE_MAX_MESSAGES = 1000
export const LIVE_MAX_BYTES = 5 * 1024 * 1024
const KEPT = 100
/** Connections lost in a row before a view gives up. */
export const MAX_LOST = 5

/** What a live document shows and what ends it: the part a WebSocket subscription and Carbon Stream share. */
export abstract class View {
  abstract readonly method: string
  messages = 0
  bytes = 0
  state = 'connecting'
  /** Set once it has ended: why, in one line. */
  ended: string | undefined
  /** The newest messages, newest first, numbers as sent. */
  readonly latest: unknown[] = []
  protected lost = 0
  protected readonly changed: () => void
  readonly #onRefusal: (refusal: Refusal) => void

  constructor(changed: () => void, onRefusal: (refusal: Refusal) => void) {
    this.changed = changed
    this.#onRefusal = onRefusal
  }

  abstract get credits(): number
  /** Closes the connection, once. */
  protected abstract hangUp(): void

  stop(why = 'stopped'): void {
    if (this.ended !== undefined) return
    this.ended = why
    this.hangUp()
    this.changed()
  }
  protected end(refusal: Refusal): void {
    if (this.ended !== undefined) return
    this.stop(refusal.text)
    this.#onRefusal(refusal)
  }

  protected keep(message: unknown): void {
    this.messages++
    this.latest.unshift(message)
    this.latest.length = Math.min(this.latest.length, KEPT)
  }
  protected checkCaps(): void {
    if (this.messages >= LIVE_MAX_MESSAGES) this.stop(`stopped at ${LIVE_MAX_MESSAGES.toLocaleString('en-US')} messages`)
    else if (this.bytes >= LIVE_MAX_BYTES) this.stop('stopped at 5 MiB received')
  }
}
