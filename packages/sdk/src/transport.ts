import { checkEndpoint } from './endpoint.ts'
import { CarbiumError, isCarbiumError, type CarbiumErrorInit, type CarbiumErrorKind } from './errors.ts'
import { backoffDelayMs, decideRetry, HISTORY_UNAVAILABLE, serverHintMs, type RetryOptions, type RetryPlan } from './retry.ts'
import { METHODS } from './rpc/methods.gen.ts'
import { VERSION } from './version.ts'

/** Wire limits of the services.carbium.sh door. bodyMaxBytes, maxBatch and the three per-batch permit caps are checked locally before a request is sent; the rest are the service's own caps. */
export const LIMITS = {
  /** Largest request body in bytes; a bigger one is refused with 413. */
  bodyMaxBytes: 51200,
  /** Most calls in one JSON-RPC batch. */
  maxBatch: 100,
  /** Most permit (node slot) methods in one batch. */
  maxPermitPerBatch: 2,
  /** Most calls in one batch that need a compute permit: simulateTransaction, or sendTransaction with preflight. */
  maxComputePerBatch: 1,
  /** Most getBlock calls in one batch. */
  maxGetBlockPerBatch: 2,
  /** Most pubkeys per getMultipleAccounts on PRO; below PRO a call over 100 is refused every time. */
  maxMultipleAccounts: 300,
  /** The getMultipleAccounts size every plan admits. */
  multipleAccountsChunk: 100,
  /** Most ids per getAssets or getAssetBatch call. */
  dasMaxIds: 1000,
  /** Most mints per prices call. */
  pricesMaxMints: 64,
} as const

export const DEFAULT_ENDPOINT = 'https://services.carbium.sh'

export interface ClientOptions {
  /** The full service key, c_serv_… Omitted, the call reaches the door keyless and is refused with 401. */
  apiKey?: string
  /** Default https://services.carbium.sh. */
  endpoint?: string
  /** Default globalThis.fetch. */
  fetch?: typeof fetch
  /** The retry policy; false turns retries off. */
  retry?: RetryOptions | false
  /** Per-call timeout in ms; default 100 000, above the door's own 95 s gateway deadline so its 504 rows decide. */
  timeoutMs?: number
}

export interface CallOptions {
  signal?: AbortSignal
  retry?: RetryOptions | false
  /** The minContextSlot the call sent, so a -32016 wait can be sized. */
  minContextSlot?: number
}

export interface JsonRpcCall {
  method: string
  params?: unknown
}

export type BatchResult<T = unknown> = { ok: true; result: T } | { ok: false; error: CarbiumError }

interface RpcErrorBody {
  code?: unknown
  message?: unknown
  data?: unknown
}

interface RpcAnswer {
  id?: unknown
  result?: unknown
  error?: RpcErrorBody
}

const REQUEST_CODES: ReadonlySet<number> = new Set([-32600, -32601, -32602, -32700, -32012, -32015])
const REQUEST_REASONS: ReadonlySet<string> = new Set(['PROGRAM_NOT_PROVISIONED', 'CLASSIC_SPL_SCAN', 'METHOD_NOT_SERVED', 'UNKNOWN_METHOD'])

type MethodSpec = { batch: string; permit: boolean; plane: string }

/** True when a sendTransaction call's config sets skipPreflight: such a send needs no compute permit. */
function skipsPreflight(params: unknown): boolean {
  const config: unknown = Array.isArray(params) ? params[1] : undefined
  return typeof config === 'object' && config !== null && (config as { skipPreflight?: unknown }).skipPreflight === true
}

/** The served table's entry for a method, or a refusal before anything is sent: the services do not serve it. */
function served(method: string): MethodSpec {
  if (!Object.hasOwn(METHODS, method)) throw new CarbiumError({ kind: 'request', method, code: -32601, message: `${method} is not a served method` })
  return (METHODS as unknown as Record<string, MethodSpec>)[method] as MethodSpec
}

function isRouteCode(code: number): boolean {
  return code <= -32051 && code >= -32099
}

function kindOf(status: number, code: number | null, reason: string | undefined): CarbiumErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 402) return 'credits'
  if (status === 429) return 'rate_limit'
  if (status === 400 || status === 413 || status === 425 || status === 501) return 'request'
  if (status !== 200) return 'upstream'
  if (code !== null && isRouteCode(code)) return 'route'
  if ((code !== null && REQUEST_CODES.has(code)) || (reason !== undefined && REQUEST_REASONS.has(reason))) return 'request'
  return 'node'
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function dataField(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[key] : undefined
}

/** Builds the CarbiumError for one JSON-RPC error answer, and its retry plan. Shared with the WebSocket client. */
export function rpcError(method: string, status: number, body: RpcErrorBody | undefined, headers: Headers | null, minContextSlot?: number): { error: CarbiumError; plan: RetryPlan | null } {
  const code = typeof body?.code === 'number' ? body.code : null
  const message = str(body?.message) ?? `HTTP ${status}`
  const data = body?.data
  const reason = str(dataField(data, 'reason'))
  const served = dataField(data, 'retryable')
  const ctx = { method, httpStatus: status, code, message, data, ...(minContextSlot === undefined ? {} : { minContextSlot }) }
  const plan = decideRetry(ctx)
  const init: CarbiumErrorInit = { kind: kindOf(status, code, reason), message, httpStatus: status, code, retryable: typeof served === 'boolean' ? served : plan !== null, method, data }
  if (reason !== undefined) init.reason = reason
  const hint = serverHintMs(headers, data)
  if (hint !== undefined) init.retryAfterMs = hint
  const rid = headers?.get('x-request-id')
  if (rid) init.requestId = rid
  return { error: new CarbiumError(init), plan }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = (): void => {
      clearTimeout(t)
      reject(signal?.reason)
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** A redirect is never followed: fetch would carry x-api-key and the body to whatever host it names. */
export function refuseRedirect(res: Response, method: string): void {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new CarbiumError({ kind: 'transport', method, httpStatus: res.status, retryable: false, message: `the service answered a redirect (HTTP ${res.status}); it is not followed, so the key never goes to another host` })
  }
}

/** The wait before attempt + 1, or undefined when the call ends here: no plan, no attempt left, or a hint over maxHintMs. */
function nextWait(retry: RetryOptions | false, plan: RetryPlan | null, attempt: number, hintMs?: number): number | undefined {
  if (retry === false || plan === null || attempt >= Math.min(retry.maxAttempts ?? plan.maxAttempts, plan.maxAttempts)) return undefined
  if (hintMs !== undefined && hintMs > (retry.maxHintMs ?? 30_000)) return undefined
  return backoffDelayMs(plan, attempt, hintMs, retry.random ?? Math.random)
}

interface Answer {
  /** The attempt this answer came on, 1 for the first. */
  attempt: number
  status: number
  body: unknown
  headers: Headers
}

/** The minContextSlot a positional call carries in its trailing config object, so a -32016 wait can be sized. */
function minContextSlotOf(params: unknown): number | undefined {
  if (!Array.isArray(params)) return undefined
  const last = params[params.length - 1]
  const v = typeof last === 'object' && last !== null ? (last as { minContextSlot?: unknown }).minContextSlot : undefined
  return typeof v === 'number' ? v : undefined
}

/** JSON-RPC 2.0 over HTTPS to one Carbium door, with the published retry policy. */
export class JsonRpcTransport {
  readonly endpoint: string
  readonly #apiKey: string | undefined
  readonly #fetch: typeof fetch
  readonly #retry: RetryOptions | false
  readonly #timeoutMs: number
  #nextId = 1

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey || undefined // an empty string (an unset env var) means keyless
    if (apiKey !== undefined && !/^c_serv_[A-Za-z0-9]+$/.test(apiKey)) {
      throw new CarbiumError({ kind: 'auth', message: 'apiKey must be the full service key shown once on the dashboard (it starts with c_serv_); an account key (c_acct_) is for carbium.sh/v1 only' })
    }
    const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
    checkEndpoint(endpoint)
    this.endpoint = endpoint
    this.#apiKey = apiKey
    const send = options.fetch ?? globalThis.fetch
    this.#fetch = (url, init) => send(url, init) // on its own: a browser refuses its fetch as a method of another object
    this.#retry = options.retry ?? {}
    this.#timeoutMs = options.timeoutMs ?? 100_000
  }

  /** One call. Resolves with the result or throws a CarbiumError; a method the services do not serve is refused before sending. */
  async call(method: string, params?: unknown, options: CallOptions = {}): Promise<unknown> {
    served(method)
    const id = this.#nextId++
    const body: Record<string, unknown> = { jsonrpc: '2.0', id, method }
    if (params !== undefined) body['params'] = params
    const mcs = options.minContextSlot ?? minContextSlotOf(params)
    if (mcs !== undefined && options.minContextSlot === undefined) options = { ...options, minContextSlot: mcs }
    const a = await this.#send(JSON.stringify(body), method, options, false)
    if (Array.isArray(a.body) || typeof a.body !== 'object' || a.body === null) throw new CarbiumError({ kind: 'upstream', method, httpStatus: a.status, message: 'malformed JSON-RPC answer' })
    const one = a.body as RpcAnswer
    if (one.error) throw rpcError(method, a.status, one.error, a.headers, options.minContextSlot).error
    if (!('result' in one)) throw new CarbiumError({ kind: 'upstream', method, httpStatus: a.status, message: 'malformed JSON-RPC answer: neither result nor error' })
    return one.result
  }

  /**
   * One JSON-RPC batch, 1 to 100 calls, answered in order. Refused locally before sending when it breaks a door rule:
   * a method that never batches, DAS mixed with other planes, more than two permit methods, more than one compute permit
   * call (simulateTransaction, sendTransaction with preflight), more than two getBlock calls, or a body over the cap.
   * A door refusal of the whole batch throws; a per-call error comes back as { ok: false, error }. The two such errors the
   * guide says to send again (a history page's HISTORY_INDEX_UNAVAILABLE and `das upstream timed out`, both uncharged) are
   * sent again alone under the retry options, unless the batch holds a sendTransaction. Answers in hand are never lost to that.
   */
  async batch(calls: ReadonlyArray<JsonRpcCall>, options: CallOptions = {}): Promise<BatchResult[]> {
    if (calls.length === 0 || calls.length > LIMITS.maxBatch) {
      throw new CarbiumError({ kind: 'request', message: `a batch holds 1 to ${LIMITS.maxBatch} calls, not ${calls.length}` })
    }
    let permits = 0
    let compute = 0
    let blocks = 0
    let das = 0
    for (const c of calls) {
      const spec = served(c.method)
      if (spec.batch === 'never') throw new CarbiumError({ kind: 'request', method: c.method, message: `${c.method} is not batchable: send it alone` })
      if (spec.permit) permits++
      if (c.method === 'simulateTransaction' || (c.method === 'sendTransaction' && !skipsPreflight(c.params))) compute++
      if (c.method === 'getBlock') blocks++
      if (spec.plane === 'das') das++
    }
    if (das !== 0 && das !== calls.length) throw new CarbiumError({ kind: 'request', message: 'DAS methods batch only with other DAS methods' })
    if (permits > LIMITS.maxPermitPerBatch) throw new CarbiumError({ kind: 'request', message: `a batch holds at most ${LIMITS.maxPermitPerBatch} permit methods (getAccountInfo, getMultipleAccounts, getTransaction, ...), not ${permits}: split it` })
    if (compute > LIMITS.maxComputePerBatch) throw new CarbiumError({ kind: 'request', message: `a batch holds at most ${LIMITS.maxComputePerBatch} call that needs a compute permit (simulateTransaction, sendTransaction with preflight), not ${compute}: split it` })
    if (blocks > LIMITS.maxGetBlockPerBatch) throw new CarbiumError({ kind: 'request', message: `a batch holds at most ${LIMITS.maxGetBlockPerBatch} getBlock calls, not ${blocks}: split it` })
    const firstId = this.#nextId
    this.#nextId += calls.length
    const sent = calls.map((c, i) => (c.params === undefined ? { jsonrpc: '2.0', id: firstId + i, method: c.method } : { jsonrpc: '2.0', id: firstId + i, method: c.method, params: c.params }))
    const label = calls.some((c) => c.method === 'sendTransaction') ? 'sendTransaction' : `batch(${calls[0]?.method})`
    let a = await this.#send(JSON.stringify(sent), label, options, true)
    if (!Array.isArray(a.body)) {
      const err = (a.body as RpcAnswer | null)?.error
      throw err ? rpcError(label, a.status, err, a.headers).error : new CarbiumError({ kind: 'upstream', httpStatus: a.status, message: 'the door answered a batch with a single object' })
    }
    const answers = a.body as RpcAnswer[]
    const first = answers[0]?.error
    if (first && dataField(first.data, 'reason') !== HISTORY_UNAVAILABLE && answers.every((el) => el?.error && el.error.code === first.code && dataField(el.error.data, 'reason') !== undefined && dataField(el.error.data, 'reason') === dataField(first.data, 'reason'))) {
      throw rpcError(label, a.status, first, a.headers).error // the door refused the whole batch: every element carries the same refusal
    }
    const out: BatchResult[] = calls.map((c) => ({ ok: false, error: new CarbiumError({ kind: 'upstream', method: c.method, httpStatus: a.status, message: 'no answer for this batch element' }) }))
    let asked = new Set(calls.keys())
    for (;;) {
      const again = new Set<number>()
      let wait = 0
      for (const el of a.body as RpcAnswer[]) {
        const i = typeof el?.id === 'number' ? el.id - firstId : -1
        const call = calls[i]
        if (!call || !asked.has(i)) continue // a resend answers only the calls it holds
        if (!el.error) {
          if ('result' in el) out[i] = { ok: true, result: el.result } // neither: malformed, the call keeps the error it has
          continue
        }
        const { error, plan } = rpcError(call.method, a.status, el.error, a.headers)
        out[i] = { ok: false, error }
        const ms = error.code === -32011 && label !== 'sendTransaction' ? nextWait(options.retry ?? this.#retry, plan, a.attempt, error.retryAfterMs) : undefined
        if (ms === undefined) continue
        again.add(i)
        wait = Math.max(wait, ms)
      }
      if (again.size === 0) return out
      try {
        await sleep(wait, options.signal)
        a = await this.#send(JSON.stringify(sent.filter((_, i) => again.has(i))), 'batch', options, true, a.attempt + 1)
      } catch {
        return out // a failed resend or an abort: the answers in hand stand, and each failed call keeps its own error
      }
      if (!Array.isArray(a.body)) return out
      asked = again
    }
  }

  async #send(body: string, method: string, options: CallOptions, isBatch: boolean, attempt = 1): Promise<Answer> {
    const bytes = new TextEncoder().encode(body).byteLength
    if (bytes > LIMITS.bodyMaxBytes) throw new CarbiumError({ kind: 'request', method, message: `request body is ${bytes} bytes; the cap is ${LIMITS.bodyMaxBytes}: split the batch or narrow the call` })
    const retry = options.retry ?? this.#retry
    const headers: Record<string, string> = { 'content-type': 'application/json', 'solana-client': `js/@carbium/sdk@${VERSION}` }
    if (this.#apiKey !== undefined) headers['x-api-key'] = this.#apiKey
    for (; ; attempt++) {
      let res: Response
      let text: string
      const signals: AbortSignal[] = [AbortSignal.timeout(this.#timeoutMs)]
      if (options.signal) signals.push(options.signal)
      try {
        res = await this.#fetch(this.endpoint, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.any(signals) })
        refuseRedirect(res, method)
        text = await res.text()
      } catch (cause) {
        if (options.signal?.aborted) throw cause
        if (isCarbiumError(cause)) throw cause // a refused redirect: final
        // a network error or a timeout, with no answer: 4 attempts for a read (skill.md), none for a send
        const plan = decideRetry({ method, httpStatus: 0, code: null, message: '', data: undefined })
        const wait = nextWait(retry, plan, attempt)
        if (wait === undefined) throw new CarbiumError({ kind: 'transport', method, message: cause instanceof Error ? cause.message : 'request failed', retryable: plan !== null, cause })
        await sleep(wait, options.signal)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
      const answer: Answer = { attempt, status: res.status, body: parsed, headers: res.headers }
      if (res.status === 200 && typeof parsed === 'object' && parsed !== null) {
        if (Array.isArray(parsed) || isBatch) return answer // per-element errors are the caller's
        const err = (parsed as RpcAnswer).error
        if (!err) return answer
        // a method-level error at 200: retried only on the rows the policy names
        const r = rpcError(method, 200, err, res.headers, options.minContextSlot)
        const wait = nextWait(retry, r.plan, attempt, r.error.retryAfterMs)
        if (wait === undefined) return answer
        await sleep(wait, options.signal)
        continue
      }
      const errBody = Array.isArray(parsed) ? (parsed[0] as RpcAnswer | undefined)?.error : typeof parsed === 'object' && parsed !== null ? (parsed as RpcAnswer).error : undefined
      if (res.status === 200 && !errBody) {
        const rid = res.headers.get('x-request-id')
        throw new CarbiumError({ kind: 'upstream', method, httpStatus: 200, message: `malformed JSON-RPC answer: ${text.trim().slice(0, 120) || 'empty body'}`, ...(rid ? { requestId: rid } : {}) })
      }
      const r = rpcError(method, res.status, errBody ?? { message: text.trim().slice(0, 200) || `HTTP ${res.status}` }, res.headers)
      const wait = nextWait(retry, r.plan, attempt, r.error.retryAfterMs)
      if (wait === undefined) throw r.error
      await sleep(wait, options.signal)
    }
  }
}
