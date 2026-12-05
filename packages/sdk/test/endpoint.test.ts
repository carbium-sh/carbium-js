// The endpoint rule: nothing is sent in clear text to another host. https:// and wss:// pass; http:// and ws:// pass only
// on this machine. Every client refuses before a request or a socket is made, with or without a key.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkEndpoint, createCarbium, CarbiumAccount, CarbiumDca, CarbiumSession, CarbiumSocket, CarbiumTokens, isCarbiumError } from '../dist/index.mjs'
import { CarbiumStream } from '../dist/stream.mjs'

const KEY = 'c_serv_' + 'endpoint00000000000000'
const ACCT = 'c_acct_' + 'endpoint00000000000000'
/** The refusal names the fix and never repeats the URL (a URL can hold a key). */
const refused = (e: unknown): boolean => isCarbiumError(e) && e.kind === 'request' && /must start with (https|wss):\/\//.test(e.message) && !/example|203\.0\.113/.test(e.message)

test('https, wss and this machine pass: localhost, 127.x.x.x and [::1], in every spelling the URL parser reads as those', () => {
  for (const url of ['https://services.carbium.sh', 'hTtPs://example.com', 'http://127.0.0.1:8899', 'http://127.9.9.9:1', 'http://localhost:8899', 'HTTP://LOCALHOST', 'http://[::1]:8899', 'http://[0:0:0:0:0:0:0:1]', 'http://127.1', 'http://2130706433']) {
    assert.doesNotThrow(() => checkEndpoint(url), url)
  }
  for (const url of ['wss://services.carbium.sh', 'ws://127.0.0.1:8900', 'ws://localhost:8900', 'ws://[::1]:8900']) {
    assert.doesNotThrow(() => checkEndpoint(url, 'url', 'ws'), url)
  }
  for (const url of ['http://127.0.0.1:9', 'http://localhost:9', 'http://[::1]:9']) {
    assert.doesNotThrow(() => createCarbium({ apiKey: KEY, endpoint: url }), url)
    assert.doesNotThrow(() => new CarbiumAccount({ apiKey: ACCT, baseUrl: url }), url)
    assert.doesNotThrow(() => new CarbiumSocket({ apiKey: KEY, url: url.replace('http', 'ws') }), url)
  }
})

test('clear text to another host, a look-alike of this machine, a user or password in the URL and a string that is no URL are refused', () => {
  for (const url of [
    'http://example.com', 'ws://example.com', 'wss://example.com', 'ws://127.0.0.1:8900', 'http://203.0.113.10:8899', 'http://localhost.example.com', 'http://127.0.0.1.example.com',
    'http://user@127.0.0.1@example.com', 'http://127.0.0.1@example.com', 'http://user:pass@127.0.0.1', 'https://user@services.carbium.sh',
    'http://localhost.', 'http://foo.localhost', 'http://0.0.0.0', 'http://[::]', 'http://[::ffff:127.0.0.1]',
    'services.carbium.sh', 'localhost:8899', '//localhost/', 'file:///etc/passwd', 'ftp://localhost', '',
  ]) {
    assert.throws(() => checkEndpoint(url), refused, url)
  }
  for (const url of ['ws://example.com', 'https://example.com', 'http://127.0.0.1:8900', 'ws://localhost.example.com']) assert.throws(() => checkEndpoint(url, 'url', 'ws'), refused, url)
})

test('every client refuses a clear-text URL on another host before any request or socket, with a key or without', async () => {
  let made = 0
  const fetch = (async () => { made++; return new Response('{}') }) as typeof globalThis.fetch
  class Socket { constructor() { made++ } }
  // wss:// is clear text to a gRPC client (TLS only for https) and no scheme an HTTP client speaks.
  for (const url of ['http://example.com', 'http://203.0.113.10:8899', 'wss://example.com']) {
    assert.throws(() => createCarbium({ apiKey: KEY, endpoint: url, fetch }), refused)
    assert.throws(() => createCarbium({ endpoint: url, fetch }), refused)
    assert.throws(() => new CarbiumAccount({ apiKey: ACCT, baseUrl: url, fetch }), refused)
    assert.throws(() => new CarbiumDca({ baseUrl: url, fetch }), refused)
    assert.throws(() => new CarbiumTokens({ baseUrl: url, fetch }), refused)
    await assert.rejects(CarbiumSession.terms({ baseUrl: url, fetch }), refused)
    await assert.rejects(CarbiumSession.pinVerify({ pin_token: 'p', code: '000000', terms_version: '1' }, { baseUrl: url, fetch }), refused)
    await assert.rejects(CarbiumStream.connect({ apiKey: KEY, endpoint: url }), refused)
    if (url.startsWith('http')) for (const ws of [url, url.replace('http', 'ws')]) assert.throws(() => new CarbiumSocket({ apiKey: KEY, url: ws, WebSocket: Socket as never }), refused)
  }
  assert.equal(made, 0, 'no request and no socket')
})
