// Carbon Stream in the editor on @grpc/grpc-js: no native module, so it runs wherever the editor does. The SDK's CarbiumStream
// keeps the filter rules, the ping, the reconnects with fromSlot and the error table; this file is the client under it and the view.
import { credentials, loadPackageDefinition, Metadata, type ChannelCredentials, type Client, type ClientDuplexStream, type ServiceError } from '@grpc/grpc-js'
import { fromJSON } from '@grpc/proto-loader'
import { isCarbiumError } from '@carbium/sdk'
import { CarbiumStream, type ReconnectingStream, type StreamClient, type StreamFilters } from '@carbium/sdk/stream'
import { costly } from './filters.ts'
import geyser from './geyser.json' with { type: 'json' }
import type { Refusal } from './service.ts'
import { MAX_LOST, View } from './view.ts'

const MAX_FRAME = 64 * 1024 * 1024 // the service's published minimum: a block is several MiB
type Method = 'Subscribe' | 'SubscribeReplayInfo'
type Done = (error: ServiceError | null, answer?: unknown) => void
type Geyser = Client & { Subscribe(m: Metadata): ClientDuplexStream<object, object>; SubscribeReplayInfo(ask: object, m: Metadata, o: { deadline: number }, done: Done): void }

/** The service's own sentence: grpc-js puts the status code and name in front of it. */
const plain = (e: ServiceError): ServiceError => Object.assign(e, { message: e.details || e.message })

/** The two calls the SDK's stream makes, over one connection. onFrame gets the size of each frame as received, onReplayInfo each answer about the replay. */
function connect(apiKey: string, onFrame: (bytes: number) => void, onReplayInfo: () => void, target = 'services.carbium.sh:9443', channel: ChannelCredentials = credentials.createSsl()): { stream: CarbiumStream; close: () => void } {
  const definition = fromJSON(geyser as Parameters<typeof fromJSON>[0], { longs: String, defaults: true }) // a 0 or false is not on the wire: without defaults it would be missing here
  const subscribe = (definition['geyser.Geyser'] as unknown as Record<Method, { responseDeserialize: (b: Buffer) => object }>).Subscribe
  const decode = subscribe.responseDeserialize
  subscribe.responseDeserialize = (b) => (onFrame(b.length), decode(b))
  const { Geyser } = (loadPackageDefinition(definition) as unknown as { geyser: { Geyser: new (target: string, channel: ChannelCredentials, options: object) => Geyser } }).geyser
  const service = new Geyser(target, channel, { 'grpc.max_receive_message_length': MAX_FRAME })
  const key = new Metadata()
  key.set('x-token', apiKey)
  const client = {
    async subscribe(request: object) {
      const call = service.Subscribe(key)
      call.on('error', plain) // first in line, so the SDK reads the plain sentence
      const destroy = call.destroy.bind(call)
      call.destroy = (e) => (call.cancel(), destroy(e)) // destroy alone leaves the call open, and billed
      call.write(request)
      return call
    },
    subscribeReplayInfo: () => new Promise((resolve, reject) => service.SubscribeReplayInfo({}, key, { deadline: Date.now() + 10_000 }, (e, answer) => (e ? reject(plain(e)) : (onReplayInfo(), resolve(answer))))),
  }
  return { stream: new CarbiumStream(client as unknown as StreamClient), close: () => service.close() }
}

/** A refusal of the service as one line with its next step, by the sentence it sends. */
export function streamRefusal(e: unknown): Refusal {
  const said = e instanceof Error ? e.message : String(e)
  if (/not included in this tier/.test(said)) return { text: 'Carbon Stream is not in the Free plan. It starts with DEV.', actions: ['plans'] }
  if (/heavy streams are not included/.test(said)) return { text: 'This filter is a heavy one: a whole program, all transactions, blocks or entries. It needs the BUSINESS plan; a list of accounts runs on DEV.', actions: ['plans'] }
  if (/not enabled for grpc/.test(said)) return { text: 'This key has no grpc scope. Add it to the key on carbium.sh.', actions: ['service-keys', 'keys'] }
  if (/plan term ended/.test(said)) return { text: 'The term of this plan has ended. Renew it on carbium.sh.', actions: ['plans'] }
  if (/allowlist/.test(said)) return { text: 'This key works only from the IP addresses on its list, and yours is not one of them. Add it to the key on carbium.sh.', actions: ['service-keys'] }
  if (/credits.exhausted/i.test(said)) return { text: 'The credits of this account are used up. Add credits or change the plan on carbium.sh.', actions: ['plans'] }
  if (/not in v1 coverage/.test(said)) return { text: 'Carbon Stream does not carry this program, or a transaction filter names nothing. The programs are listed at carbium.sh/stream-programs.txt.', actions: [] }
  if (isCarbiumError(e) && e.reason === 'UNAUTHENTICATED') return { text: `Carbon Stream refused the key (${said}).`, actions: ['keys'] }
  return { text: `Carbon Stream: ${said}`.replace(/\s+/g, ' '), actions: [] }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58(bytes: Uint8Array): string {
  let n = BigInt('0x0' + Buffer.from(bytes).toString('hex')), out = ''
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out
  const zeros = bytes.findIndex((b) => b !== 0)
  return '1'.repeat(zeros < 0 ? bytes.length : zeros) + out
}
/** The fields that hold data or account indexes, whatever their length. */
const RAW: ReadonlySet<string> = new Set(['data', 'accounts', 'err', 'writableIndexes', 'readonlyIndexes'])
/** An update as JSON to read: addresses, hashes and signatures in base58, other bytes in base64. 64-bit numbers are strings already. */
export function readable(value: unknown, field = ''): unknown {
  if (value instanceof Uint8Array) return !RAW.has(field) && (value.length === 32 || value.length === 64) ? base58(value) : Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map((v) => readable(v, field))
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, readable(v, k)]))
  return value
}

const UNREACHABLE = 'services.carbium.sh:9443 could not be reached. It needs port 9443 and HTTP/2 through your firewall or proxy.'
/** What grpc-js says by itself when a connection fails. The service's own sentences carry the same status. */
const NO_CONNECTION = /^(No connection established|Name resolution failed|Connection dropped)|ECONNRESET/
const COMMITMENT: Record<string, number> = { processed: 0, confirmed: 1, finalized: 2 }
/** The service sends something every 15 s at least: this long with nothing on an open call is a dead link. */
const SILENT_MS = 45_000
/** A connection that lasted this long was a good one: the losses before it no longer count. */
const STEADY_MS = 10_000
/** After a gap the SDK subscribes again at once, and each start is charged. */
const GAP_WAIT_MS = 2000

/** One stream on its own connection. It ends at a cap, on stop(), on a final refusal, after five losses in a row and when nothing arrives. */
export class StreamView extends View {
  readonly method = 'carbonStream'
  readonly #connection: ReturnType<typeof connect> | undefined
  readonly #open: ReconnectingStream | undefined
  readonly #startCredits: number
  /** Starts the service charges: those that delivered an update, and a replay that met a gap. */
  #starts = 0
  #replayInfos = 0
  /** Bytes the service bills: those of a connection that delivered an update. */
  #billed = 0
  /** The call now open: when it was made, whether it asked for a replay, whether its start and its loss are counted, and its bytes before the start was. */
  #call = { since: 0, replays: false, counted: false, lost: false, bytes: 0 }
  /** Runs only while a call is open. */
  #silence: ReturnType<typeof setTimeout> | undefined
  #goOn: () => void = () => undefined

  constructor(params: unknown, apiKey: string, changed: () => void, onRefusal: (refusal: Refusal) => void, silentMs: number = SILENT_MS, target?: string, channel?: ChannelCredentials) {
    super(changed, onRefusal)
    this.#startCredits = costly(params) ? 10 : 1
    const { commitment, ...filters } = params as StreamFilters & { commitment?: unknown }
    const refuse = (e: unknown): void => this.end(!this.bytes && NO_CONNECTION.test((e as Error).message) ? { text: UNREACHABLE, actions: [] } : streamRefusal(e))
    try {
      this.#connection = connect(apiKey, (bytes) => this.#frame(bytes), () => void this.#replayInfos++, target, channel)
      this.#open = this.#connection.stream.subscribeWithReconnect({ ...filters, ...(commitment === undefined ? {} : { commitment: COMMITMENT[String(commitment)] ?? (commitment as number) }) }, {
        onUpdate: (update) => this.#update(update),
        onReseed: () => new Promise((resolve) => {
          const timer = setTimeout(resolve, GAP_WAIT_MS)
          this.#goOn = () => (clearTimeout(timer), resolve())
        }),
        onStatus: (s) => {
          if (this.ended !== undefined) return
          clearTimeout(this.#silence)
          this.#silence = undefined
          if (s.type === 'stopped') return // done carries the reason
          if (s.type === 'connected') { // the call is made, not answered yet: a frame is what opens the view
            this.#call = { since: performance.now(), replays: s.fromSlot !== undefined, counted: false, lost: false, bytes: 0 }
            this.#silence = setTimeout(() => this.end({ text: this.bytes ? 'Carbon Stream sent nothing for a while, not even a ping. Check your connection, then run it again.' : UNREACHABLE, actions: [] }), silentMs)
            return
          }
          if (s.type === 'reseed') {
            if (s.error && this.#call.replays) this.#countStart()
            if (filters.fromSlot !== undefined && !this.messages) return this.end({ text: `Carbon Stream cannot replay from slot ${filters.fromSlot}: it is no longer kept, or the service could not say. Name a later slot, or leave fromSlot out to start live.`, actions: [] })
          }
          this.state = 'reconnecting'
          if (s.error && !this.#call.lost) { // a gap can be told twice, as a wait and as a re-seed
            this.#call.lost = true
            if (++this.lost >= MAX_LOST) return refuse(s.error)
          }
          this.changed()
        },
      })
      this.#open.done.catch(refuse)
    } catch (e) {
      queueMicrotask(() => refuse(e)) // a filter the SDK refuses before anything is sent
    }
  }

  get credits(): number {
    return this.#starts * this.#startCredits + Math.floor((this.#billed / 1048576) * 20) + this.#replayInfos
  }

  protected hangUp(): void {
    clearTimeout(this.#silence)
    this.#open?.close()
    this.#connection?.close()
    this.#goOn()
  }

  #countStart(): void {
    if (this.#call.counted) return
    this.#call.counted = true
    this.#starts++
    this.#billed += this.#call.bytes
  }

  /** Each frame as it arrives, a ping or a pong too: on a quiet account they are all that comes. */
  #frame(bytes: number): void {
    if (this.ended !== undefined) return
    this.bytes += bytes
    if (this.#call.counted) this.#billed += bytes
    else this.#call.bytes += bytes
    this.#silence?.refresh()
    if (performance.now() - this.#call.since >= STEADY_MS) this.lost = 0
    if (this.state === 'open') return
    this.state = 'open'
    this.changed()
  }

  #update(update: unknown): void {
    if (this.ended !== undefined) return
    this.#countStart()
    this.keep(readable(update))
    this.checkCaps()
    this.changed()
  }
}
