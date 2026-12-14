import { CarbiumError } from './errors.ts'

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/
/**
 * A key label anywhere (host, user, path at any depth, query, fragment), the subprotocol form api-key.<key>, or a
 * parameter whose name is or ends in api-key, api_key, apiKey or token, in any case.
 */
const KEY_IN_URL = /c_serv_|c_acct_|whsec_|api-key\.|(api[-_]?key|token)=/i

/** The text percent-decoded until it no longer changes, so an encoded label or name reads as itself. */
function decoded(text: string): string {
  let before
  do {
    before = text
    text = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  } while (text !== before)
  return text
}

/**
 * Refuses a URL that would carry a key, a token or a request in clear text, before anything is sent to it. A key or
 * token is refused in any spelling and position (see KEY_IN_URL), also percent-encoded, split by a tab or line break,
 * or in letters the URL parser folds to ASCII. An HTTP or gRPC client takes https://, a WebSocket client
 * (`scheme` 'ws') takes wss://. The plain form of the same scheme passes only on this machine: localhost, 127.x.x.x or
 * [::1] (a local stand-in). A URL with a user or password in it is refused. The check reads the URL only: a `fetch` of
 * your own, or a proxy set in the environment, is outside it.
 */
export function checkEndpoint(url: string, what = 'endpoint', scheme: 'http' | 'ws' = 'http'): void {
  let u: URL | undefined
  try {
    u = new URL(url)
  } catch {
    // not a URL: refused below
  }
  // the text without the tabs and line breaks a URL parser drops, and the URL as it is sent (its host folded to ASCII)
  if ([url.replace(/[\t\n\r]/g, ''), u?.href ?? ''].some((text) => KEY_IN_URL.test(decoded(text)))) {
    throw new CarbiumError({ kind: 'request', message: `${what} must not carry a key or a token: pass the key as apiKey, which is sent in a header (a key in a URL ends up in logs and referers)` })
  }
  const local = u?.protocol === `${scheme}:` && LOOPBACK.test(u.hostname)
  if (!u || !(u.protocol === `${scheme}s:` || local) || u.username || u.password) {
    throw new CarbiumError({ kind: 'request', message: `${what} must start with ${scheme}s:// and hold no user or password; ${scheme}:// is taken only for localhost, 127.x.x.x and [::1], because anything sent to another host that way travels in clear text` })
  }
}
