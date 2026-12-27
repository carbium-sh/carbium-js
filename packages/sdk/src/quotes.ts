/**
 * Carbon Quotes on Node: quote, swap, prices and health over gRPC, under the same client.
 * @module
 */
import { checkEndpoint } from './endpoint.ts'
import { CarbiumError } from './errors.ts'
import type { QuoteCall, QuoteCaller } from './quotes-grpc.ts'

export interface CarbonQuotesOptions {
  /** Default https://services.carbium.sh:2053. Set, it takes the quote calls of a client with an `endpoint` of its own too, with that client's key. */
  endpoint?: string
  /** What sends every other call; default globalThis.fetch. */
  fetch?: typeof fetch
}

const DEFAULT_ENDPOINT = 'https://services.carbium.sh:2053'
const DOOR = 'https://services.carbium.sh'

type Check = (v: unknown) => boolean
const text: Check = (v) => typeof v === 'string' && v !== ''
const texts: Check = (v) => Array.isArray(v) && v.length > 0 && v.every(text)
const whole = (min: number, max: number): Check => (v) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
const amount: Check = (v) => (typeof v === 'string' ? /^[1-9]\d{0,19}$/.test(v) && BigInt(v) <= 0xffff_ffff_ffff_ffffn : whole(1, Number.MAX_SAFE_INTEGER)(v))
const bit = whole(0, 1)
const bps = whole(0, 5000)
const bpsText: Check = (v) => typeof v === 'string' && /^(0|[1-9]\d{0,3})$/.test(v) && bps(Number(v))

/** The params of the contract by their JSON-RPC names, and the ones a call cannot do without. */
const FITS: Record<QuoteCall['method'], { needs: string[]; takes: Record<string, Check> }> = {
  quote: {
    needs: ['src_mint', 'dst_mint', 'amount_in', 'slippage_bps'],
    takes: {
      src_mint: text, dst_mint: text, amount_in: amount, slippage_bps: bps, integrator_fee_bps: (v) => bps(v) || bpsText(v), integrator_fee_account: text, user_pubkey: text,
      txVersion: bit, swapTag: bit, xmm: bit, maxAccounts: whole(0, Number.MAX_SAFE_INTEGER), dex: (v) => text(v) || texts(v), usd: (v) => typeof v === 'boolean',
    },
  },
  swap: { needs: ['quote_id', 'user_pubkey'], takes: { quote_id: text, user_pubkey: text, fee_payer: text, compute_unit_price_micro_lamports: whole(0, 300_000) } },
  prices: { needs: [], takes: { mints: texts } },
  health: { needs: [], takes: {} },
}

/** The call in a JSON-RPC body when it fits the contract exactly; undefined for everything else, which the service answers over HTTP in its own words. */
function quoteCall(body: unknown): QuoteCall | undefined {
  if (typeof body !== 'string') return undefined
  let ask: { id?: unknown; method?: unknown; params?: unknown } | null
  try {
    ask = JSON.parse(body) as typeof ask
  } catch {
    return undefined
  }
  const { id, method, params } = ask ?? {}
  if (id === undefined || typeof method !== 'string' || !Object.hasOwn(FITS, method)) return undefined
  const { needs, takes } = FITS[method as QuoteCall['method']]
  if (params === undefined) return needs.length === 0 ? { id, method: method as QuoteCall['method'], params: {} } : undefined
  const given: unknown = Array.isArray(params) && params.length === 1 ? params[0] : params
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return undefined
  const fits = needs.every((name) => Object.hasOwn(given, name)) && Object.entries(given).every(([name, v]) => Object.hasOwn(takes, name) && takes[name]?.(v))
  return fits ? { id, method: method as QuoteCall['method'], params: given as Record<string, unknown> } : undefined
}

/** One connection per endpoint for the whole process, so a client made per request opens no more; the key goes with each call. */
const callers = new Map<string, Promise<QuoteCaller>>()

function callerOf(endpoint: string): Promise<QuoteCaller> {
  let caller = callers.get(endpoint)
  if (!caller) {
    caller = import('./quotes-grpc.ts').then((grpc) => grpc.connect(endpoint)).catch((cause: unknown) => {
      callers.delete(endpoint) // the next call loads again
      if ((cause as { syscall?: string }).syscall) throw cause // a file error, too many open files say: no answer, to be tried again
      throw new CarbiumError({ kind: 'request', message: 'carbonQuotes() needs three packages beside the SDK: npm install @connectrpc/connect@^2.4.2 @connectrpc/connect-node@^2.4.2 @bufbuild/protobuf@^2.17.0', cause })
    })
    callers.set(endpoint, caller)
  }
  return caller
}

/**
 * A `fetch` for createCarbium that sends quote, swap, prices and health over gRPC, on one connection it keeps open, and
 * every other call as before: `createCarbium({ apiKey, fetch: carbonQuotes() })`. Answers, errors and retries stay the
 * client's own. Node only; the three gRPC packages load at the first such call.
 */
export function carbonQuotes(options: CarbonQuotesOptions = {}): typeof fetch {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  checkEndpoint(endpoint)
  return async (input, init) => {
    const url = String(input)
    // with no endpoint given, a key goes only where it was going: a client on another endpoint keeps it there
    const ours = options.endpoint !== undefined || (URL.canParse(url) && new URL(url).origin === DOOR)
    const call = ours ? quoteCall(init?.body) : undefined
    if (!call) return (options.fetch ?? globalThis.fetch)(input, init)
    try {
      return await (await callerOf(endpoint))(call, new Headers(init?.headers), init?.signal ?? undefined)
    } catch (error) {
      if (init?.signal?.aborted) throw init.signal.reason // as fetch does, not the gRPC library's own error
      throw error
    }
  }
}
