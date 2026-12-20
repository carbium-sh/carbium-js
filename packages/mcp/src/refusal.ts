// What to do about a refusal from the quote plane, as carbium.sh's guide says: the one home of this text for the MCP
// server and the command line (which bundles this file). Only a type comes from @carbium/sdk, so either package stays
// self-contained.
import type { CarbiumError } from '@carbium/sdk'

/** No route, or a quote that expired or is refused for a reason a new quote can fix. */
export const ROUTE_AGAIN = 'no route or an expired quote: quote again with another pair, size or dex'

const FIXES: Readonly<Record<string, string>> = {
  gasless_out_short: 'the gasless build falls short: quote again with a larger amount or less slippage',
  gasless_unsupported: 'this quote cannot be built gasless: quote into SOL again without txVersion 1, swapTag 1, maxAccounts, an integrator fee or a dex "xmm" pin, or build without fee_payer',
  gasless_not_to_sol: 'a gasless build needs a quote into SOL: quote into SOL, or build without fee_payer',
  swap_tag_unroutable: 'this route has no tagged form: pin dex, change the amount, or quote without swapTag',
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
