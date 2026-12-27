// The "./quotes" entry for runtimes without Node: gRPC needs HTTP/2 with trailers, which a page cannot read.
import { CarbiumError } from './errors.ts'
import type { CarbonQuotesOptions } from './quotes.ts'
export type { CarbonQuotesOptions } from './quotes.ts'

export function carbonQuotes(_options?: CarbonQuotesOptions): typeof fetch {
  throw new CarbiumError({ kind: 'request', message: 'carbonQuotes() needs Node 22+; it is not available in this runtime. Leave it out: the client makes the same calls over HTTP' })
}
