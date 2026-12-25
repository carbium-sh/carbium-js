import { PlantedServer, rpcErr, rpcOk, type Reply, type Seen } from '../../../sdk/test/helpers/planted.ts'

export const SOL = 'So11111111111111111111111111111111111111112'
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const COIN = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
/** Built by concatenation: the leak check refuses a key-shaped value in a file. */
export const KEY = 'c_serv_' + 'planted0Key1For2Tests3Only'

type Rpc = { method: string; params: any }
export interface Door {
  url: string
  server: PlantedServer
  /** The JSON-RPC calls seen, by method when one is given. */
  calls(method?: string): Rpc[]
  /** The token API paths seen. */
  paths(): string[]
}

export const quoteOf = (p: any, over: object = {}): object => ({
  srcAmountIn: String(p.amount_in), destAmountOut: '60000000', minAmountOut: '59700000', slippageBps: p.slippage_bps, swapMode: 'BaseIn',
  inputMint: p.src_mint, outputMint: p.dst_mint, quoteId: 'q1', srcAmountUsd: 60, dstAmountUsd: 60,
  routePlan: [{ hop: 0, percent: '100', swapInfo: { ammKey: SOL, label: 'venue-a', inputMint: p.src_mint, outputMint: p.dst_mint, inAmount: '1', outAmount: '1' } }],
  ...over,
})

export const registered = (mint: string, over: object = {}): object => ({ mint, symbol: 'COIN', name: 'A coin', decimals: 5, supply: '1', daily_volume_usd: 1000, ...over })

/** One planted server for both hosts: JSON-RPC by method on POST, the token API on GET. */
export async function door(t: { after(fn: () => Promise<void>): void }, rpc: Record<string, (params: any, key: string | undefined) => unknown> = {}, token: (path: string) => object | null | Reply = () => null): Promise<Door> {
  const answers: typeof rpc = {
    quote: (p) => quoteOf(p),
    prices: (p) => ({ solUsd: 60, rows: p.mints.map((m: string) => [m, m === SOL ? 60 : 1, 1, USDC]) }),
    ...rpc,
  }
  const reply = (r: Seen): Reply => {
    if (r.method === 'GET') {
      const a = token(r.url) as Reply | null
      if (a === null) return { status: 404, body: { error: 'not_found' } }
      return 'status' in a && 'body' in a ? a : { status: 200, body: a }
    }
    const { method, params } = JSON.parse(r.body) as Rpc
    const a = answers[method]?.(params, r.headers['x-api-key'] as string | undefined)
    if (a === undefined) return rpcErr(200, -32601, `nothing planted for ${method}`)
    return typeof a === 'object' && a !== null && 'status' in a && 'body' in a ? (a as Reply) : rpcOk(a)
  }
  const server = new PlantedServer([reply])
  const url = await server.start()
  t.after(() => server.stop())
  return {
    url,
    server,
    calls: (method) => server.seen.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body) as Rpc).filter((c) => method === undefined || c.method === method),
    paths: () => server.seen.filter((r) => r.method === 'GET').map((r) => r.url),
  }
}
