// The gRPC half of ./quotes, the only file that needs the three packages: quotes.ts loads it at the first call.
import { fromJson, toJson, type DescMessage, type JsonObject, type JsonValue } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { createGrpcTransport } from '@connectrpc/connect-node'
import { CarbonQuotes, QuoteErrorSchema, type QuoteError } from './quotes.gen.ts'

/** One JSON-RPC call whose params fit the contract, under their JSON-RPC names. */
export interface QuoteCall {
  id: unknown
  method: 'quote' | 'swap' | 'prices' | 'health'
  params: Record<string, unknown>
}
export type QuoteCaller = (call: QuoteCall, headers: Headers, signal: AbortSignal | undefined) => Promise<Response>

/** The HTTP status of a gRPC status that names no QuoteError. Any other one means no answer. */
const HTTP_STATUS: Partial<Record<Code, number>> = {
  [Code.Unauthenticated]: 401,
  [Code.PermissionDenied]: 403,
  [Code.InvalidArgument]: 400,
  [Code.Unimplemented]: 501,
  [Code.OutOfRange]: 413,
}

/** The JSON-RPC result of an answer: protobuf's JSON (uint64 as text, bytes as base64), then what the JSON door writes in another way. */
function resultOf(call: QuoteCall, a: JsonObject): JsonObject {
  const numbers = (...names: string[]): void => names.forEach((name) => (a[name] = Number(a[name])))
  switch (call.method) {
    case 'quote':
      if (call.params['usd'] === true && !a['usdUnavailable']) Object.assign(a, { srcAmountUsd: a['srcAmountUsd'] ?? null, dstAmountUsd: a['dstAmountUsd'] ?? null })
      if (!a['partial']) delete a['partial']
      if (!a['usdUnavailable']) delete a['usdUnavailable']
      break
    case 'swap':
      numbers('lastValidBlockHeight')
      a['rentLamports'] ??= null
      break
    case 'prices':
      numbers('builtUnix', 'priced', 'stale', 'noroute', 'total')
      a['rows'] = (a['rows'] as JsonObject[]).map((r): JsonValue => [r['mint'] ?? '', r['priceUsd'] ?? null, r['tvlUsd'] ?? 0, r['quoteMint'] ?? ''])
      break
    case 'health':
      numbers('priced', 'total', 'stale', 'tableAgeSecs')
      a['quote_refusal_ratio'] = a['quoteRefusalRatio'] ?? 0
      delete a['quoteRefusalRatio']
  }
  return a
}

/** The JSON-RPC error of a refusal. With dataCut its data was too large for a trailer: then the parts the contract names, if any. */
function errorOf(e: QuoteError): Record<string, unknown> {
  const { code, message, reason, why, retryable } = e
  if (!e.dataCut) {
    try {
      return { code, message, data: JSON.parse(e.dataJson) as unknown }
    } catch {
      return { code, message } // no data, or none that can be read: the refusal stands
    }
  }
  const data = { ...(reason && { reason }), ...(why && { why }), ...(retryable !== undefined && { retryable }) }
  return { code, message, ...(Object.keys(data).length > 0 && { data }) }
}

/** One connection, opened at the first call and kept; one that stays silent under a call for 30 s, then 10 s more after a ping, is dropped. Each call comes back as the HTTP answer the JSON door gives; no answer throws. */
export function connect(endpoint: string): QuoteCaller {
  const transport = createGrpcTransport({ baseUrl: endpoint, readMaxBytes: 64 * 1024 * 1024, pingIntervalMs: 30_000, pingTimeoutMs: 10_000 })
  return async (call, given, signal) => {
    const answer = (status: number, body: Record<string, unknown>, metadata: Headers, headers: Record<string, string> = {}): Response => {
      const requestId = metadata.get('x-request-id')
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...body }), { status, headers: { 'content-type': 'application/json', ...headers, ...(requestId && { 'x-request-id': requestId }) } })
    }
    const metadata = new Headers()
    for (const name of ['x-api-key', 'solana-client']) if (given.has(name)) metadata.set(name, given.get(name) as string)
    const rpc = CarbonQuotes.method[call.method]
    const params = typeof call.params['dex'] === 'string' ? { ...call.params, dex: [call.params['dex']] } : call.params
    try {
      const a = await transport.unary<DescMessage, DescMessage>(rpc, signal, undefined, metadata, fromJson(rpc.input as DescMessage, params as JsonObject))
      a.trailer.forEach((v, k) => a.header.set(k, v))
      return answer(200, { result: resultOf(call, toJson(rpc.output as DescMessage, a.message, { alwaysEmitImplicit: true }) as JsonObject) }, a.header)
    } catch (error) {
      if (!(error instanceof ConnectError)) throw error
      const [refusal] = error.findDetails(QuoteErrorSchema)
      if (refusal) return answer(refusal.httpStatus, { error: errorOf(refusal) }, error.metadata, refusal.retryAfterMs === undefined ? {} : { 'retry-after-ms': String(refusal.retryAfterMs) })
      const status = HTTP_STATUS[error.code]
      if (status === undefined) throw error
      return answer(status, { error: { message: error.rawMessage } }, error.metadata)
    }
  }
}
