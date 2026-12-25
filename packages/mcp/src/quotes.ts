// Anyone gets quote, swap, prices and health with no key, but a key whose account has no Quote module (every new free key)
// is refused on them. The one home of what the MCP server and the command line (which bundles this file) do then: ask
// without the key. Only types come from @carbium/sdk, as in refusal.ts.
import type { Carbium, CarbiumError } from '@carbium/sdk'

/** What such a key lacks, by the service's reason, and how to add it. Every other refusal of a key stands: a revoked key must not look healthy. */
const LACKS: Readonly<Record<string, { lacks: string; add: string }>> = {
  MODULE_NOT_ENABLED: { lacks: 'Quote module', add: "add the free Quote module to the key's account at https://carbium.sh/modules" },
  SCOPE_QUOTE_MISSING: { lacks: 'quote scope', add: 'add the quote scope to the key at https://carbium.sh' },
}
/** After this long the key is tried again: what it lacked may have been added. */
const KEY_AGAIN_MS = 5 * 60_000

export interface NoQuotes {
  lacks: string
  add: string
  /** The service's refusal of the key. */
  refusal: CarbiumError
}
export interface QuotePlane {
  /** Runs one call of the quote plane with the key or, when the key gets no quotes, without it. A quote_id is bound to neither side. */
  ask<T>(call: (carbium: Carbium) => Promise<T>): Promise<T>
  /** Set while calls go out without the key. */
  readonly without: NoQuotes | undefined
}

/** keyless: undefined when there is no key to leave out. */
export function quotePlane(carbium: Carbium, keyless: Carbium | undefined): QuotePlane {
  let without: (NoQuotes & { until: number }) | undefined
  return {
    get without() {
      return without
    },
    async ask(call) {
      if (!keyless) return call(carbium)
      if (!without || Date.now() >= without.until) {
        try {
          const answer = await call(carbium)
          without = undefined
          return answer
        } catch (e) {
          const reason = (e as Partial<CarbiumError> | undefined)?.reason
          if (reason === undefined || !Object.hasOwn(LACKS, reason)) throw e
          without = { ...LACKS[reason]!, refusal: e as CarbiumError, until: Date.now() + KEY_AGAIN_MS }
        }
      }
      return call(keyless)
    },
  }
}
