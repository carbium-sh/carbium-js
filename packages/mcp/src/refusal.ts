// What to do about a refusal from the quote plane, as carbium.sh's guide says: the one home of this text for the MCP
// server and the command line (which bundles this file). Only a type comes from @carbium/sdk, so either package stays
// self-contained.
import type { CarbiumError } from '@carbium/sdk'

// The error.data fields carbium.sh's guide tells a caller to act on: a string, a number or a boolean, and two lists of
// them, a 501's served values and the labels a dex pin can name. Never an object or the logs.
const FIELDS = ['code', 'why', 'direct_why', 'message', 'min_amount_in', 'max_amount_in', 'max_out', 'min_out_atoms', 'srcAmountUsd', 'usdUnavailable', 'contextSlot', 'gate_mint', 'gate_min', 'holding', 'gate_decimals', 'field', 'value'] as const
const LISTS = ['served', 'known_dex'] as const
const plain = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

/** What a refused call names beside its message, empty when that is nothing. Only a JSON-RPC refusal (one with a code) has a message of its own here. */
export function refusalData(e: Pick<CarbiumError, 'code' | 'message' | 'data'>): Record<string, unknown> {
  const raw = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>
  const said = (k: string): boolean => plain(raw[k]) && !(k === 'message' && (e.code === null || e.message.startsWith(String(raw[k]))))
  return Object.fromEntries([...FIELDS.filter(said), ...LISTS.filter((k) => Array.isArray(raw[k]) && (raw[k] as unknown[]).every(plain))].map((k) => [k, raw[k]]))
}

/** The same in one line for a person, on a refused quote or swap: "why dust_gate; known_dex r-amm, r-cpmm". A number past 2^53 has lost its last digits on the way here, so it says "about". */
export function refusalLine(e: Pick<CarbiumError, 'code' | 'message' | 'data' | 'method'>): string {
  if (e.method !== 'quote' && e.method !== 'swap') return ''
  const one = (v: unknown): string => (Number.isInteger(v) && !Number.isSafeInteger(v) ? `about ${v}` : String(v))
  return Object.entries(refusalData(e)).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : one(v)}`).join('; ').replace(/\s+/g, ' ')
}

/** No route, or a quote that expired or is refused for a reason a new quote can fix. */
export const ROUTE_AGAIN = 'no route or an expired quote: quote again with another pair, size or dex'

const FIXES: Readonly<Record<string, string>> = {
  gasless_out_short: 'the gasless build falls short: quote again with a larger amount or less slippage',
  gasless_unsupported: 'this quote cannot be built gasless: quote into SOL again without txVersion 1, swapTag 1, maxAccounts or an integrator fee, or build without fee_payer',
  gasless_not_to_sol: 'a gasless build needs a quote into SOL: quote into SOL, or build without fee_payer',
  swap_tag_unroutable: 'this route has no tagged form: pin dex, change the amount, or quote without swapTag',
}

const SPENT: Readonly<Record<string, string>> = {
  FREE_QUOTES_SPENT: "this month's quotes of the free quote plan are used up: do not retry. They start again on the 1st at 00:00 UTC, or take a quote plan on https://carbium.sh/modules",
  QUOTES_SPENT: "this month's quotes of your quote plan are used up: up to 10 quote and prices calls a second until the 1st at 00:00 UTC. Slow down, or add quotes on https://carbium.sh/modules",
}

/** What to do when a quote plan's quotes of the month are used up, by error.data.reason: neither credits nor the plan's own rate. */
export function spentHint(e: Pick<CarbiumError, 'reason'>): string | undefined {
  return e.reason && Object.hasOwn(SPENT, e.reason) ? SPENT[e.reason] : undefined
}

/**
 * A router refusal at HTTP 200 (-32093, error.data.code): the guide names the codes that are final (the token_* codes,
 * lamports_short, payer_absent and payer_not_system: the wallet cannot pay; with fee_payer the gasless_payer_* codes) and
 * those with their own fix; any other code quotes again. Undefined for every other error.
 */
export function routerHint(e: Pick<CarbiumError, 'code' | 'httpStatus' | 'data'>): string | undefined {
  if (e.code !== -32093 || e.httpStatus !== 200) return undefined
  const rc = (e.data as { code?: unknown } | null | undefined)?.code
  if (typeof rc !== 'string') return ROUTE_AGAIN
  if (Object.hasOwn(FIXES, rc)) return FIXES[rc]
  if (/^(gasless_payer_|token_)|^(payer_not_system|payer_absent|lamports_short)$/.test(rc)) return `final (${rc}): quoting again does not help${rc.startsWith('gasless_payer_') ? '; build without fee_payer, or with a payer on Carbium\'s list' : ''}`
  return ROUTE_AGAIN
}
