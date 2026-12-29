import { quoteRefusals, type Quote, type QuoteParams } from '@carbium/sdk'
import { field, pretty } from './exact.ts'
import { LIVE_MAX_MESSAGES, redactor } from './service.ts'
import type { View } from './view.ts'

const WRAPPED_SOL = 'So11111111111111111111111111111111111111112'
/** The tokens named in readable text; any other mint shows base units. */
const TOKENS: Record<string, [symbol: string, decimals: number]> = {
  [WRAPPED_SOL]: ['SOL', 9],
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: ['USDC', 6],
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: ['USDT', 6],
}

/** Base units as a decimal, in text alone so no digit is lost. */
export function decimal(units: string, decimals: number): string {
  const digits = units.padStart(decimals + 1, '0')
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '')
  return digits.slice(0, digits.length - decimals) + (decimals && fraction ? `.${fraction}` : '')
}

const symbol = (mint: string): string => TOKENS[mint]?.[0] ?? mint
function amount(units: string | undefined, mint: string): string {
  if (!units || !/^\d+$/.test(units)) return 'not given'
  const token = TOKENS[mint]
  return token ? `${decimal(units, token[1])} ${token[0]}` : `${units} base units of ${mint}`
}

const percent = (bps: string | undefined): string => `${(Number(bps) / 100).toFixed(2)}%`

/** A line only when the quote is not what the request asked, or the two cannot be compared (params in an unusual form). */
function notAsked(q: unknown, params: unknown): string[] {
  try {
    const why = quoteRefusals(q as Quote, { ...(params as QuoteParams), amount_in: field(params, 'amount_in')! })
    return why.length ? [`Do not use this quote: the service answered ${why.join('; ')}`] : []
  } catch {
    return ['This quote was not compared with your request: write the amount and the slippage as whole numbers']
  }
}

function quoteLines(q: unknown, params: unknown): string[] {
  const from = field(q, 'inputMint') ?? ''
  const to = field(q, 'outputMint') ?? ''
  const hops: string[][] = []
  for (const leg of (q as { routePlan?: unknown[] }).routePlan ?? []) (hops[Number(field(leg, 'hop'))] ??= []).push(`${field(leg, 'swapInfo', 'label')} ${field(leg, 'percent')}%`)
  const legs = hops.filter(Boolean)
  const inUsd = Number(field(q, 'srcAmountUsd') ?? NaN)
  const outUsd = Number(field(q, 'dstAmountUsd') ?? NaN)
  const impact = ((inUsd - outUsd) / inUsd) * 100
  return [
    ...notAsked(q, params),
    `Quote         ${amount(field(q, 'srcAmountIn'), from)} to ${symbol(to)}`,
    `Amount out    ${amount(field(q, 'destAmountOut'), to)}`,
    `Minimum out   ${amount(field(q, 'minAmountOut'), to)}, at ${percent(field(q, 'slippageBps'))} slippage`,
    `Route         ${legs.map((l, i) => (legs.length > 1 ? `hop ${i + 1}: ` : '') + l.join(', ')).join('; ') || 'not given'}`,
    `Price impact  ${Number.isFinite(impact) ? `${Math.abs(impact).toFixed(2)}% ${impact < 0 ? 'above' : 'below'} market value, fees included` : field(q, 'usdUnavailable') ? 'no market price for this pair right now' : 'add "usd": true to the params to see it'}`,
    ...(field(q, 'platformFee', 'amount') ? [`Router fee    ${amount(field(q, 'platformFee', 'amount'), field(q, 'platformFee', 'mint') ?? '')}, ${percent(field(q, 'platformFee', 'feeBps'))}`] : ['Router fee    none']),
  ]
}

function priceLines(p: unknown): string[] {
  const rows = (p as { rows?: unknown[] }).rows ?? []
  return rows.slice(0, 64).map((row) => `${symbol(field(row, 0) ?? '')}  ${field(row, 1) ?? 'no price now'}${field(row, 1) ? ' USD' : ''}`)
}

/** What an answer says, as a few lines of readable text above the JSON. */
export function summary(method: string, result: unknown, params: unknown): string[] {
  if (method === 'quote') return quoteLines(result, params)
  if (method === 'prices') return priceLines(result)
  if (method === 'swap') return ['One unsigned transaction for your own wallet. Check it, sign it and send it yourself.']
  if (method === 'health') return [`Quotes ${field(result, 'ok') === 'true' ? 'are ready' : 'are not ready'}, ${field(result, 'priced')} tokens priced, ${(result as { families?: unknown[] }).families?.length ?? 0} markets`]
  return []
}

const comment = (lines: string[]): string => lines.map((l) => `// ${l.replace(/\s*[\r\n]+\s*/g, ' ')}\n`).join('')

/** An answer document: readable lines, then the JSON with its numbers as sent. */
export const answer = (lines: string[], result: unknown): string => redactor.text(`${comment(lines)}${pretty(result)}\n`)

export function liveText(view: View): string {
  const n = (v: number): string => v.toLocaleString('en-US')
  return answer([
    `${view.method}: ${view.ended ?? (view.state === 'open' ? 'live' : view.state)}`,
    `${n(view.messages)} ${view.messages === 1 ? 'message' : 'messages'}, ${n(view.bytes)} bytes received, about ${n(view.credits)} credits`,
    view.ended === undefined ? `Stops by itself at ${n(LIVE_MAX_MESSAGES)} messages or 5 MiB, or when you close this tab. Newest first.` : `The newest ${view.latest.length} are kept below, newest first.`,
  ], view.latest)
}

const LINES = 6
/**
 * What a transaction changed, a line for each owner and token, from the balances it carries. The lamports of a token
 * account count for its owner: so an account opened or closed on the way changes nothing by itself, and wrapped SOL is
 * SOL. The fee stands in the line above, so the payer's SOL is told without it. No line when a balance is missing.
 */
function changes(result: unknown): string[] {
  const { meta, transaction } = result as { meta?: Record<string, unknown> | null; transaction?: { message?: { accountKeys?: unknown } } }
  if (!meta) return []
  const keys = transaction?.message?.accountKeys
  const [pre, post, preTokens, postTokens] = ['preBalances', 'postBalances', 'preTokenBalances', 'postTokenBalances'].map((k) => meta[k])
  const fee = field(meta, 'fee')
  if (!Array.isArray(keys) || !Array.isArray(pre) || !Array.isArray(post) || !Array.isArray(preTokens) || !Array.isArray(postTokens) || !fee || pre.length !== keys.length || post.length !== keys.length) return []
  const holder = keys.map((key) => field(key, 'pubkey'))
  const held: [before: Record<number, string>, now: Record<number, string>] = [{}, {}]
  const signs = new Set(keys.filter((key) => (key as { signer?: unknown } | null)?.signer === true).map((key) => field(key, 'pubkey')))
  if (holder.includes(undefined)) return []
  const rows = new Map<string, { owner: string; mint: string; units: bigint; decimals: number }>()
  const add = (owner: string, mint: string, decimals: number, units: bigint): void => {
    const row = rows.get(`${owner} ${mint}`) ?? { owner, mint, units: 0n, decimals }
    rows.set(`${owner} ${mint}`, { ...row, units: row.units + units })
  }
  for (const [list, sign, owners] of [[preTokens, -1n, held[0]], [postTokens, 1n, held[1]]] as const) {
    for (const token of list) {
      const [index, mint, owner, units, decimals] = [field(token, 'accountIndex'), field(token, 'mint'), field(token, 'owner'), field(token, 'uiTokenAmount', 'amount'), field(token, 'uiTokenAmount', 'decimals')]
      if (!index || !mint || !owner || !units || !decimals || holder[Number(index)] === undefined) return []
      owners[Number(index)] = owner
      if (mint !== WRAPPED_SOL) add(owner, mint, Number(decimals), sign * BigInt(units))
    }
  }
  for (const [i, key] of holder.entries()) {
    const [before, now] = [field(pre, i), field(post, i)]
    if (!before || !now) return []
    add(held[0][i] ?? held[1][i] ?? key!, WRAPPED_SOL, 9, -BigInt(before))
    add(held[1][i] ?? held[0][i] ?? key!, WRAPPED_SOL, 9, BigInt(now) + (i === 0 ? BigInt(fee) : 0n))
  }
  // who signed comes first, and what somebody gave before what they got
  const moved = [...rows.values()].filter((r) => r.units !== 0n).sort((a, b) => Number(signs.has(b.owner)) - Number(signs.has(a.owner)) || Number(a.units > 0n) - Number(b.units > 0n))
  if (!moved.length) return ["Nobody's SOL or token balance changed, apart from the fee"]
  const shown = moved.slice(0, LINES).map((r) => [symbol(r.mint), (r.units < 0n ? '-' : '+') + decimal(String(r.units < 0n ? -r.units : r.units), r.decimals), `${r.units < 0n ? 'from' : 'to'} ${r.owner}`] as const)
  const [names, amounts] = [0, 1].map((c) => Math.max(...shown.map((s) => s[c]!.length))) as [number, number]
  return [...shown.map(([name, units, who]) => `${name.padEnd(names)}  ${units.padEnd(amounts)}  ${who}`), ...(moved.length > LINES ? [`and ${moved.length - LINES} more ${moved.length - LINES === 1 ? 'balance' : 'balances'} changed`] : [])]
}

/** The lines above an inspected account or transaction. */
export function inspected(value: string, result: unknown): string[] {
  if (value.length >= 64) {
    if (result === null) return [`No transaction ${value} found: it is too old for this service, not final yet, or it never landed.`]
    const meta = (result as { meta?: { err?: unknown } | null }).meta
    return [`Transaction ${value}`, `Slot ${field(result, 'slot')}, ${meta ? `${meta.err === null ? 'succeeded' : 'failed'}, fee ${decimal(field(meta, 'fee') ?? '0', 9)} SOL` : 'status and fee not given'}`, ...changes(result)]
  }
  if (field(result, 'value', 'lamports') === undefined) return [`No account at ${value}: it was never funded, or it is closed.`]
  const info = ['value', 'data', 'parsed', 'info'] as const
  const mint = field(result, ...info, 'mint')
  return [
    `Account ${value}`,
    `${decimal(field(result, 'value', 'lamports')!, 9)} SOL, owned by ${field(result, 'value', 'owner')}`,
    ...(mint ? [`Token account: ${field(result, ...info, 'tokenAmount', 'uiAmountString')} of ${symbol(mint)}, held by ${field(result, ...info, 'owner')}`] : []),
    ...(field(result, 'value', 'data', 'parsed', 'type') === 'mint' ? [`Token mint: supply ${decimal(field(result, ...info, 'supply') ?? '0', Number(field(result, ...info, 'decimals')))}, ${field(result, ...info, 'decimals')} decimals`] : []),
  ]
}
