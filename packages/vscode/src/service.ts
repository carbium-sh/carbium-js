import { checkCost, Redactor } from '@carbium/mcp'
import { CarbiumError, createCarbium, isCarbiumError, SUBSCRIPTIONS, type ClientOptions, type MethodName, type SubscriptionName, type WebSocketConstructor } from '@carbium/sdk'
import WebSocket from 'ws'
import { routerHint } from '../../mcp/src/refusal.ts'
import { field, parseExact } from './exact.ts'
import { OFFERED } from './schema.ts'

/** Every string shown goes through this one: it also knows the exact stored keys. */
export const redactor = new Redactor()

export type Action = 'keys' | 'free-key' | 'service-keys' | 'modules' | 'account' | 'plans' | 'trust'
/** One plain line, and what the reader can do next. */
export interface Refusal { text: string; actions: Action[] }

export const isLive = (method: string): method is SubscriptionName => (SUBSCRIPTIONS as readonly string[]).includes(method)

/** Why a method in the file cannot run, or undefined. */
export function notOffered(method: string): string | undefined {
  if (OFFERED.includes(method)) return undefined
  return method === 'sendTransaction' ? 'This extension does not send transactions: sign and send with your own wallet.' : `${method} is not a method Carbium serves. Completion in the file lists every one.`
}

const object = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** The question to ask before a request that can spend many credits, or undefined. The params themselves are never changed. */
export function costQuestion(method: string, params: unknown): string | undefined {
  const p: unknown[] = Array.isArray(params) ? (JSON.parse(JSON.stringify(params)) as unknown[]) : []
  const config = object(p[1])
  switch (method) {
    case 'getTokenAccountsByOwner':
    case 'getTokenAccountsByDelegate':
      return checkCost(method, p, false).refused && `${method} by program can cost up to 9,981 credits. Filtering by mint, or getTokenAccounts, costs 1.`
    case 'getBlock': // with no transactionDetails, or null, the service answers the full block
      return checkCost(method, [p[0], { ...config, transactionDetails: config['transactionDetails'] ?? 'full' }], false).refused && 'A full getBlock costs 10 credits and the answer can be many megabytes. "transactionDetails": "signatures" is far smaller.'
    case 'getTransactionsForAddress':
      return config['transactionDetails'] === 'full' || config['sortOrder'] === 'asc' || Object.keys(object(config['filters'])).length ? 'With full details, ascending order or a filter, getTransactionsForAddress costs 1 credit for each page it reads and 1 for each transaction it fetches: up to 1,025 at "limit" 1000. A lower "limit" costs less.' : undefined
    case 'getProgramAccounts':
      return Array.isArray(config['filters']) && config['filters'].length ? undefined : 'getProgramAccounts with no filters costs 10 credits and can answer up to 10,000 accounts. Filters keep the answer small.'
    case 'blockSubscribe':
      return 'blockSubscribe costs 10 credits to start, then 20 for each MiB received, and one block can be several MiB.'
    case 'programSubscribe':
      return Array.isArray(config['filters']) && config['filters'].length ? undefined : 'programSubscribe with no filters sends every account change of the program: 10 credits to start, then 20 for each MiB received.'
    case 'logsSubscribe':
      return typeof p[0] === 'string' ? `logsSubscribe "${p[0]}" sends the logs of every transaction: 10 credits to start, then 20 for each MiB received.` : undefined
    default:
      return undefined
  }
}

/** One call. The answer keeps every number as the service wrote it; a refusal throws a CarbiumError. */
export async function call(method: string, params: unknown, apiKey: string | undefined, options: Pick<ClientOptions, 'retry' | 'timeoutMs'> = {}): Promise<unknown> {
  let body = ''
  const fetchKeeping: typeof fetch = async (input, init) => {
    const res = await fetch(input, init)
    body = await res.clone().text()
    return res
  }
  await createCarbium({ ...options, ...(apiKey ? { apiKey } : {}), fetch: fetchKeeping }).call(method as MethodName, params as never)
  return (parseExact(body) as { result: unknown }).result
}

export function needsKey(what: string): Refusal {
  return { text: `${what} needs a service key. A free one comes from carbium.sh.`, actions: ['keys', 'free-key'] }
}

const wait = (e: CarbiumError): string => (e.retryAfterMs ? ` Wait ${Math.ceil(e.retryAfterMs / 1000)} s and run it again` : ' Wait a moment and run it again')

/** The scope a refusal says the key lacks, by the name the key page uses. */
export const missingScope = (e: CarbiumError): string | undefined => (/^SCOPE_(\w+)_MISSING$/.exec(e.reason ?? '')?.[1]?.toLowerCase() ?? /not enabled for (\w+)/.exec(e.message)?.[1])?.replace('websocket', 'ws')
/** The 429 reasons that are the plan's own rate; the others are a queue or a lane of the service. */
const PLAN_RATE: ReadonlySet<string> = new Set(['RATE_LIMITED', 'FREE_SUBNET_LIMITED', 'FREE_TIER_BUSY'])

/** A failure as one line with its next step. */
export function explain(e: unknown, method: string): Refusal {
  const say = (text: string, ...actions: Action[]): Refusal => ({ text: redactor.text(text).replace(/\s+/g, ' '), actions })
  const offline = (host: string): Refusal => say(`${host} could not be reached. Check your connection or proxy and run it again.`)
  if (e instanceof TypeError && e.message === 'fetch failed') return offline('carbium.sh') // the docs search
  if (!isCarbiumError(e)) return say(`${method}: ${e instanceof Error ? e.message : String(e)}`)
  if (e.httpStatus === 0 && e.kind === 'transport') return offline('services.carbium.sh')
  if (e.httpStatus === 0 && e.kind === 'account') return offline('carbium.sh')
  if (e.reason === 'KEY_REQUIRED') return needsKey(method)
  if (e.reason === 'PUBLIC_LIMITED') return say(`The 30 calls a minute with no key are used up.${wait(e)}, or set a key for a limit of your own.`, 'keys', 'free-key')
  if (e.code === -32050) return /price streams/.test(e.message) ? say('Your quote plan has no live prices. Choose one that has them on carbium.sh.', 'modules') : say(`${method} needs the free Quote module on your account. Add it on carbium.sh, then run this again.`, 'modules')
  const scope = missingScope(e)
  if (scope) return say(`This key has no ${scope} scope. Add it to the key on carbium.sh.`, 'service-keys', 'keys')
  if (e.kind === 'auth') return say(`${method}: the key was refused (${e.message}).`, 'keys')
  if (e.kind === 'account' && e.httpStatus === 401) return say('The account key was refused: it is unknown, revoked or past its end date. Set a new one.', 'keys')
  if (e.kind === 'credits' || e.reason?.toUpperCase() === 'CREDITS_EXHAUSTED') return say('The credits of this account are used up. Add credits or change the plan on carbium.sh.', 'plans')
  if (PLAN_RATE.has(e.reason ?? '')) return say(`${method}: the rate limit of your plan is reached.${wait(e)}, or see the plans.`, 'plans')
  if (e.httpStatus === 429) return say(`${method}: ${e.message}.${wait(e)}.`)
  const min = field(e.data, 'min_amount_in')
  if (min && /^\d+$/.test(min)) return say(`${method}: the amount is too small. Send at least ${min} base units.`)
  const hint = routerHint(e)
  return say(`${method}: ${e.message}${hint ? `. ${hint}` : ''}`)
}

export const LIVE_MAX_MESSAGES = 1000
export const LIVE_MAX_BYTES = 5 * 1024 * 1024
const KEPT = 100
/** Connections lost in a row, with no message between, before a view gives up. */
const MAX_LOST = 5
const TEN_CREDITS: ReadonlySet<string> = new Set(['programSubscribe', 'blockSubscribe'])

/** One subscription on its own socket. It ends at a cap, on stop() and on a final refusal, and then the socket is closed. */
export class LiveView {
  readonly method: SubscriptionName
  messages = 0
  bytes = 0
  state = 'connecting'
  /** Set once it has ended: why, in one line. */
  ended: string | undefined
  /** The newest messages, newest first, numbers as sent. */
  readonly latest: unknown[] = []
  readonly #startCredits: number
  /** Subscribes the service accepted: each one is charged, after a reconnect too. */
  #starts = 0
  #lost = 0
  #ws: WebSocket | undefined
  readonly #socket
  readonly #changed: () => void
  readonly #onRefusal: (refusal: Refusal) => void

  constructor(method: SubscriptionName, params: unknown, apiKey: string, changed: () => void, onRefusal: (refusal: Refusal) => void) {
    this.method = method
    this.#changed = changed
    this.#onRefusal = onRefusal
    this.#startCredits = method === 'priceSubscribe' ? 0 : TEN_CREDITS.has(method) || (method === 'logsSubscribe' && typeof (params as unknown[] | undefined)?.[0] === 'string') ? 10 : 1
    const opened = (ws: WebSocket): void => void (this.#ws = ws)
    const frame = (data: string): void => this.#frame(data)
    class Tap extends WebSocket {
      constructor(url: string, protocols?: string | string[], options?: WebSocket.ClientOptions) {
        super(url, protocols, options)
        opened(this)
        this.on('message', (data) => frame(String(data)))
      }
    }
    const fail = (e: CarbiumError): void => this.#refuse(e)
    this.#socket = createCarbium({ apiKey }).socket({
      WebSocket: Tap as unknown as WebSocketConstructor,
      carrier: 'header',
      onFatal: fail,
      onError: fail,
      onState: (state) => {
        if (this.ended !== undefined) return
        this.state = state === 'backoff' ? 'reconnecting' : state
        this.#changed()
        if (state === 'backoff' && ++this.#lost >= MAX_LOST) this.#end({ text: `${method}: the connection was lost ${MAX_LOST} times in a row. Check your connection, then run it again.`, actions: [] })
      },
    })
    this.#socket.subscribe(method, (params ?? []) as never, () => undefined).ready.catch(fail)
  }

  get credits(): number {
    return this.#starts * this.#startCredits + Math.ceil((this.bytes / 1048576) * 20)
  }

  stop(why = 'stopped'): void {
    if (this.ended !== undefined) return
    this.ended = why
    this.#socket.close()
    // What the service has queued would still arrive, and be charged, until it reads our close: stop reading, then hang up.
    const ws = this.#ws
    ws?.pause()
    setTimeout(() => ws?.terminate(), 100)
    this.#changed()
  }

  #refuse(e: CarbiumError): void {
    if (this.ended === undefined) this.#end(explain(e, this.method))
  }
  #end(refusal: Refusal): void {
    this.stop(refusal.text)
    this.#onRefusal(refusal)
  }

  #frame(data: string): void {
    if (this.ended !== undefined) return
    this.bytes += Buffer.byteLength(data)
    const message = parseExact(data) as { method?: string; params?: { result?: unknown }; result?: unknown }
    if (typeof message.result === 'number') this.#starts++
    if (message.method) {
      this.#lost = 0
      this.messages++
      this.latest.unshift(message.params?.result)
      this.latest.length = Math.min(this.latest.length, KEPT)
    }
    if (this.messages >= LIVE_MAX_MESSAGES) this.stop(`stopped at ${LIVE_MAX_MESSAGES.toLocaleString('en-US')} messages`)
    else if (this.bytes >= LIVE_MAX_BYTES) this.stop('stopped at 5 MiB received')
    else if (message.method && this.method === 'signatureSubscribe') this.stop('done: this one ends by itself')
    this.#changed()
  }
}
