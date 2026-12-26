import { parseTree, type Node, type ParseError } from 'jsonc-parser'
import { exactNumber } from './exact.ts'

export interface Request {
  method: string
  params: unknown
  /** Where the entry starts and ends in the file. */
  start: number
  end: number
}

function valueOf(node: Node, text: string): unknown {
  switch (node.type) {
    case 'array': return (node.children ?? []).map((n) => valueOf(n, text))
    case 'object': return Object.fromEntries((node.children ?? []).map((p) => [p.children![0]!.value as string, valueOf(p.children![1]!, text)]))
    case 'number': return exactNumber(text.slice(node.offset, node.offset + node.length))
    default: return node.value
  }
}

type Part = Pick<Request, 'start' | 'end'>

/** The requests of a *.carbium.jsonc file, and its entries that are none. `errorAt` is the first syntax error: nothing runs from a file that does not parse. */
export function parseRequests(text: string): { requests: Request[]; others: Part[]; errorAt?: number } {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  const [requests, others]: [Request[], Part[]] = [[], []]
  if (errors.length) return { requests, others, errorAt: errors[0]!.offset }
  for (const node of root?.type === 'array' ? (root.children ?? []) : root ? [root] : []) {
    const v = node.type === 'object' ? (valueOf(node, text) as Record<string, unknown>) : {}
    const part = { start: node.offset, end: node.offset + node.length }
    if (typeof v['method'] === 'string') requests.push({ method: v['method'], params: v['params'], ...part })
    else others.push(part)
  }
  return { requests, others }
}

/** The request a cursor means: the entry it is in, else one that ended on its line, as behind the comma, else the next below, as a comment stands above its request. -1 for none, and for an entry that is no request. */
export function requestAt(text: string, cursor: number): number {
  const { requests, others } = parseRequests(text)
  const line = text.lastIndexOf('\n', cursor - 1) + 1
  const parts: Part[] = [...requests, ...others].sort((a, b) => a.start - b.start)
  const part = parts.find((p) => cursor >= p.start && cursor <= p.end) ?? parts.findLast((p) => p.end >= line && p.end < cursor) ?? parts.find((p) => p.start > cursor)
  return requests.findIndex((r) => r.start === part?.start)
}

const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

export const SAMPLE = `// Click Run above a request: the answer opens beside this file.
// They need no key, except the live one.
// A free key comes from https://carbium.sh
[
  { "method": "getSlot" },

  // 1 SOL to USDC, amounts in base units. "usd" adds the market values the price impact is read from.
  {
    "method": "quote",
    "params": {
      "src_mint": "${SOL}",
      "dst_mint": "${USDC}",
      "amount_in": "1000000000",
      "slippage_bps": 50,
      "usd": true
    }
  },

  { "method": "prices", "params": { "mints": ["${SOL}", "${USDC}"] } },

  { "method": "health" },

  // Live over WebSocket: needs a key, and stops by itself.
  { "method": "slotSubscribe" }
  // Carbon Stream is the method carbonStream: it needs the DEV plan or above, and a key with the grpc scope.
]
`

export const STREAM_CLIENT = `// Carbon Stream (Yellowstone gRPC): every update as it lands, with reconnect and resume built in.
// Needs a key with the grpc scope on the DEV plan or above, and Node on macOS or linux-x64 for this client.
//   npm install @carbium/sdk @triton-one/yellowstone-grpc
//   CARBIUM_KEY=<your service key> node carbon-stream.ts
import { CarbiumStream } from '@carbium/sdk/stream'

const apiKey = process.env.CARBIUM_KEY
if (!apiKey) throw new Error('set CARBIUM_KEY to your service key from https://carbium.sh')

const stream = await CarbiumStream.connect({ apiKey })
const live = stream.subscribeWithReconnect(
  // Name your own accounts here: each MiB received spends credits.
  { transactions: { mine: { accountInclude: ['${USDC}'], vote: false, failed: false } } },
  {
    onUpdate: (update) => console.log(update.filters, update.transaction?.slot),
    onReseed: () => console.log('gap: read your state again over RPC'),
    onStatus: (event) => console.log(event.type),
  },
)

process.on('SIGINT', () => live.close())
await live.done
`
