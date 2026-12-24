import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

// Put together here so no key-shaped text stands in the repo.
const mark = (kind: string, name: string): string => `c_${kind}_${name}`
export const SENTINEL = 'SENTINEL0000'
export const SERVICE = mark('serv', `${SENTINEL}a1`)
export const NO_MODULE = mark('serv', `${SENTINEL}b2`)
export const UNKNOWN = mark('serv', `${SENTINEL}c3`)
export const SERVICE_2 = mark('serv', `${SENTINEL}f6`)
export const LIMITED_IP = mark('serv', `${SENTINEL}g7`)
export const ACCOUNT = mark('acct', `${SENTINEL}d4`)
export const FULL_ACCOUNT = mark('acct', `${SENTINEL}e5`)

export const SOL = 'So11111111111111111111111111111111111111112'
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
/** The result part of a quote services.carbium.sh gave, with the pair's market values. */
export const QUOTE = `{"srcAmountIn":"1000000000","destAmountOut":"59592354","minAmountOut":"59294392","slippageBps":50,"swapMode":"BaseIn","inputMint":"${SOL}","outputMint":"${USDC}","routePlan":[{"hop":0,"percent":"64","swapInfo":{"label":"pancakeswap-v3"}},{"hop":0,"percent":"27","swapInfo":{"label":"pancakeswap-v3"}},{"hop":0,"percent":"9","swapInfo":{"label":"r-clmm"}}],"quoteId":"368cb34407ecfa32ab1a84b6c0fc1983","platformFee":{"amount":"500000","feeBps":5,"mint":"${SOL}"},"srcAmountUsd":59.62,"dstAmountUsd":59.592354}`
export const ACCOUNT_INFO = '{"context":{"slot":400000000},"value":{"lamports":1141440,"data":["","base64"],"owner":"11111111111111111111111111111111","executable":false,"rentEpoch":18446744073709551615,"space":0}}'

const RESULTS: Record<string, string> = {
  getSlot: '400000001', getHealth: '"ok"', quote: QUOTE, getAccountInfo: ACCOUNT_INFO,
  prices: `{"solUsd":59.641636,"rows":[["${USDC}",1.000000,35189491,"${SOL}"],["${SOL}",59.620000,304025632,"${USDC}"]]}`,
  health: '{"ok":true,"quoteUpstream":true,"canBuild":true,"families":["r-amm","r-clmm"],"priced":11155,"total":11217,"quote_refusal_ratio":0.0000}',
  getTransaction: '{"slot":400000002,"meta":{"err":null,"fee":5000},"transaction":{"message":{}}}',
}
const PUBLIC = new Set(['getSlot', 'getHealth', 'quote', 'prices', 'health'])
const QUOTE_PLANE = new Set(['quote', 'swap', 'prices', 'health'])

const ACCOUNT_API: Record<string, unknown> = {
  '/v1/account': { account_id: 7, email: null, wallet: null, status: 'active', created_at: '', tier: 'buss', term: null, payments: [] },
  '/v1/balance': { granted: 1000000, used: 1234, remaining: 998766, runway_secs: null },
  '/v1/keys/usage': { period_start: '', period_end: '', account_credits: 1234, keys: [{ key_id: 12, credits: 1234, calls: 900 }] },
  '/v1/webhooks': [{ webhook_id: 3, name: 'payments', url: 'https://example.com/hook', status: 'active', address_count: 2 }],
  '/v1/webhooks/3/deliveries?limit=20': [{ ts: 1798098755000, event_id: 'e', slot: 400000003, kind: 'delivery', attempt: 1, outcome: 'delivered', http_status: 200, reason: '', latency_ms: 41, cursor: '' }],
}

export interface Seen { method: string; key: string | undefined; body: string }

/** A stand-in for services.carbium.sh and carbium.sh on one local port. It records what it was sent. */
export async function fake() {
  const calls: Seen[] = []
  const sockets: Array<{ key: string | undefined; sub: string; params: unknown; closed: boolean; code?: number; sent: number; push: (result: string) => void; drop: () => void }> = []
  const paths: string[] = []
  const answers: Record<string, string> = { ...RESULTS }
  let limited = false
  let stalled = false
  /** What a new socket meets: 'drop' ends it at its subscribe, a string of JSON refuses the subscribe with that error. */
  let onSubscribe: 'drop' | (string & {}) | undefined
  const text = async (req: IncomingMessage): Promise<string> => {
    let s = ''
    for await (const c of req) s += c
    return s
  }
  const server = createServer(async (req, res) => {
    const reply = (status: number, body: string, headers: Record<string, string> = {}): void => void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body)
    paths.push(req.url ?? '')
    if (req.method === 'GET') {
      if (req.url?.startsWith('/skill') || req.url === '/llms.txt') return void res.writeHead(200, { 'content-type': 'text/markdown' }).end(req.url === '/skill/rpc.md' ? '# RPC\n\n## Rate limits\n\nA 429 carries Retry-After: wait that long.\n' : '# Guide\n\nWelcome.\n')
      const key = req.headers.authorization?.replace('Bearer ', '')
      if (key !== ACCOUNT && key !== FULL_ACCOUNT) return reply(401, '{"error":"unauthorized","message":"unknown api key"}')
      if (req.url === '/v1/api-key') return reply(200, JSON.stringify({ api_key_id: 1, access: key === ACCOUNT ? 'read' : 'full', scopes: [] }))
      return req.url! in ACCOUNT_API ? reply(200, JSON.stringify(ACCOUNT_API[req.url!])) : reply(404, '{"error":"not_found"}')
    }
    const body = await text(req)
    const key = req.headers['x-api-key'] as string | undefined
    const { method, id } = JSON.parse(body) as { method: string; id: number }
    calls.push({ method, key, body })
    const error = (status: number, code: number, message: string, reason: string, headers = {}): void => reply(status, JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data: { reason } } }), headers)
    if (stalled && method === 'health') return // accepted, never answered
    if (!key && limited) return error(429, -32005, 'too many calls with no key', 'PUBLIC_LIMITED', { 'retry-after': '40' })
    if (!key && !PUBLIC.has(method)) return error(401, -32001, 'this call needs an api key', 'KEY_REQUIRED')
    if (key === UNKNOWN) return error(401, -32001, 'unknown api key', 'UNKNOWN_KEY')
    if (key === LIMITED_IP) return error(403, -32001, "client ip address is not on this api key's allowlist; add it on the dashboard", 'IP_NOT_ALLOWED')
    if (key === NO_MODULE && QUOTE_PLANE.has(method)) return error(403, -32050, 'module not enabled for this account', 'MODULE_NOT_ENABLED')
    reply(200, `{"jsonrpc":"2.0","result":${answers[method] ?? 'null'},"id":${id}}`)
  })
  const wss = new WebSocketServer({ server, handleProtocols: () => 'carbium' })
  wss.on('connection', (ws: WebSocket, req) => {
    ws.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params: unknown }
      const entry = { sent: 0, key: req.headers['x-api-key'] as string | undefined, sub: method, params, closed: false, push: (result: string): void => ws.send(`{"jsonrpc":"2.0","method":"${method.replace('Subscribe', 'Notification')}","params":{"subscription":${id},"result":${result}}}`, (e) => e || (entry.sent += result.length)), drop: (): void => ws.terminate() }
      sockets.push(entry)
      ws.on('close', (code) => Object.assign(entry, { closed: true, code }))
      if (onSubscribe && onSubscribe !== 'drop') return ws.send(`{"jsonrpc":"2.0","id":${id},"error":${onSubscribe}}`)
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: id }))
      if (onSubscribe) ws.terminate()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as AddressInfo).port, calls, sockets, paths, answers,
    limit: (on: boolean): void => void (limited = on),
    stall: (on: boolean): void => void (stalled = on),
    subscribes: (as: typeof onSubscribe): void => void (onSubscribe = as),
    close: (): void => { for (const c of wss.clients) c.terminate(); server.closeAllConnections(); server.close() },
  }
}
export type Fake = Awaited<ReturnType<typeof fake>>
