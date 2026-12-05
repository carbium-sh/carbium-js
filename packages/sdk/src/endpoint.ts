import { CarbiumError } from './errors.ts'

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/

/**
 * Refuses a URL that would carry a key, a token or a request in clear text, before anything is sent to it. An HTTP or
 * gRPC client takes https://, a WebSocket client (`scheme` 'ws') takes wss://. The plain form of the same scheme passes
 * only on this machine: localhost, 127.x.x.x or [::1] (a local stand-in). A URL with a user or password in it is
 * refused. The check reads the URL only: a `fetch` of your own, or a proxy set in the environment, is outside it.
 */
export function checkEndpoint(url: string, what = 'endpoint', scheme: 'http' | 'ws' = 'http'): void {
  let u: URL | undefined
  try {
    u = new URL(url)
  } catch {
    // not a URL: refused below
  }
  const local = u?.protocol === `${scheme}:` && LOOPBACK.test(u.hostname)
  if (!u || !(u.protocol === `${scheme}s:` || local) || u.username || u.password) {
    throw new CarbiumError({ kind: 'request', message: `${what} must start with ${scheme}s:// and hold no user or password; ${scheme}:// is taken only for localhost, 127.x.x.x and [::1], because anything sent to another host that way travels in clear text` })
  }
}
