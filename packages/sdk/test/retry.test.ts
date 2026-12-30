// Mark 3: a planted 429 with Retry-After waits at least the header before one retry; a planted -32002 is never retried.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCarbium, isCarbiumError, type CarbiumError } from '../dist/index.mjs'
import { CarbiumAccount } from '../dist/account.mjs'
import { CarbiumDca } from '../dist/dca.mjs'
import { CarbiumTokens } from '../dist/tokens.mjs'
import { PlantedServer, rpcErr, rpcOk, type Reply } from './helpers/planted.ts'

const noJitter = { random: () => 0 }
const KEY = 'c_serv_' + 'testkey0000000000000000'

async function run(server: PlantedServer, fn: (c: ReturnType<typeof createCarbium>) => Promise<unknown>): Promise<{ result?: unknown; error?: CarbiumError }> {
  const endpoint = await server.start()
  const carbium = createCarbium({ apiKey: KEY, endpoint, retry: noJitter })
  try {
    return { result: await fn(carbium) }
  } catch (e) {
    if (!isCarbiumError(e)) throw e
    return { error: e }
  } finally {
    await server.stop()
  }
}

test('429 with Retry-After: 2 and no retry-after-ms waits at least 2 s, then one retry succeeds', async () => {
  const s = new PlantedServer([rpcErr(429, -32005, 'rate limit exceeded', { reason: 'RATE_LIMITED', retryable: true }, { 'retry-after': '2' }), rpcOk(123)])
  const { result } = await run(s, (c) => c.rpc.getSlot())
  assert.equal(result, 123)
  assert.equal(s.seen.length, 2)
  assert.ok(s.gap(0) >= 2000, `waited ${s.gap(0)} ms, less than the 2000 ms header`)
  assert.ok(s.gap(0) < 2600, `waited ${s.gap(0)} ms, far over the header`)
})

test('retry-after-ms wins over Retry-After, and the wait is never below the computed backoff', async () => {
  const s = new PlantedServer([rpcErr(429, -32005, 'rate limit exceeded', { reason: 'RATE_LIMITED', retryable: true }, { 'retry-after': '2', 'retry-after-ms': '1200' }), rpcOk(1)])
  const { result } = await run(s, (c) => c.rpc.getSlot())
  assert.equal(result, 1)
  assert.equal(s.seen.length, 2)
  assert.ok(s.gap(0) >= 1200 && s.gap(0) < 1800, `waited ${s.gap(0)} ms`)
})

test('a retryAfterMs in the error data wins over Retry-After when there is no retry-after-ms', async () => {
  const s = new PlantedServer([rpcErr(429, -32005, 'rate limit exceeded', { reason: 'RATE_LIMITED', retryable: true, retryAfterMs: 700 }, { 'retry-after': '3' }), rpcOk(1)])
  const { result } = await run(s, (c) => c.rpc.getSlot())
  assert.equal(result, 1)
  assert.equal(s.seen.length, 2)
  assert.ok(s.gap(0) >= 700 && s.gap(0) < 1300, `waited ${s.gap(0)} ms, not the 700 ms in the data`)
})

test('bad params are sent once; only getTransactionsForAddress -32602 "the walk read no history" is tried again', async () => {
  const address = 'So11111111111111111111111111111111111111112'
  const bad = new PlantedServer([rpcErr(200, -32602, 'invalid params: Invalid param: WrongSize'), rpcOk({ data: [] })])
  const { error } = await run(bad, (c) => c.rpc.getTransactionsForAddress(address))
  assert.equal(bad.seen.length, 1, 'the SDK sent bad params again')
  assert.equal(error?.code, -32602)
  assert.equal(error?.kind, 'request')
  assert.equal(error?.retryable, false)
  const walk = new PlantedServer([rpcErr(200, -32602, 'the walk read no history: no page came back within the time budget'), rpcOk({ data: [] })])
  const { result } = await run(walk, (c) => c.rpc.getTransactionsForAddress(address))
  assert.deepEqual(result, { data: [] })
  assert.equal(walk.seen.length, 2)
  assert.ok(walk.gap(0) >= 250 && walk.gap(0) < 850, `waited ${walk.gap(0)} ms`)
})

test('a walk that read no history: the message decides, not the filter; the one on a token filter stays and is sent once', async () => {
  const wallet = (c: ReturnType<typeof createCarbium>) => c.rpc.getTransactionsForAddress('So11111111111111111111111111111111111111112', { filters: { tokenAccounts: 'balanceChanged' } })
  const stays = new PlantedServer([rpcErr(200, -32602, "the walk read no history: a token filter's pages come from the address history index, and it has none for this request. Check the address, the commitment (confirmed or finalized) and the paginationToken, which is a signature an earlier page of this method returned"), rpcOk({ data: [] })])
  const { error } = await run(stays, wallet)
  assert.deepEqual([stays.seen.length, error?.code, error?.kind, error?.retryable], [1, -32602, 'request', false])
  const passes = new PlantedServer([rpcErr(200, -32602, "the walk read no history: the validator answered no page within the walk's time budget, or answered an error. Retry; if it persists, check the address and paginationToken"), rpcOk({ data: [] })])
  const { result } = await run(passes, wallet)
  assert.deepEqual([passes.seen.length, result], [2, { data: [] }])
})

test('402 -32002 credits exhausted is never retried, even with a Retry-After header', async () => {
  const s = new PlantedServer([rpcErr(402, -32002, 'credits exhausted', { reason: 'CREDITS_EXHAUSTED', retryable: false }, { 'retry-after': '1' }), rpcOk(1)])
  const { error } = await run(s, (c) => c.rpc.getSlot())
  assert.equal(s.seen.length, 1, 'the SDK sent the call again')
  assert.ok(error)
  assert.equal(error.kind, 'credits')
  assert.equal(error.httpStatus, 402)
  assert.equal(error.code, -32002)
  assert.equal(error.reason, 'CREDITS_EXHAUSTED')
  assert.equal(error.retryable, false)
  assert.equal(error.retryAfterMs, 1000)
  assert.equal(error.requestId, 'rid-1')
  assert.match(error.message, /credits exhausted \(x-request-id: rid-1\)/)
})

test("the month's quotes used up: the free plan's 402 is sent once, a paid plan's 429 waits the hint", async () => {
  const ask = (c: ReturnType<typeof createCarbium>) => c.quote.quote({ src_mint: 'a', dst_mint: 'b', amount_in: '1', slippage_bps: 50 })
  const free = new PlantedServer([rpcErr(402, -32002, "this month's quotes of the free plan are used up", { reason: 'FREE_QUOTES_SPENT' }), rpcOk({ quoteId: 'q1' })])
  const { error } = await run(free, ask)
  assert.deepEqual([free.seen.length, error?.kind, error?.reason, error?.retryable], [1, 'credits', 'FREE_QUOTES_SPENT', false])
  const paid = new PlantedServer([rpcErr(429, -32005, "this month's quotes of your plan are used up", { reason: 'QUOTES_SPENT' }, { 'retry-after-ms': '600' }), rpcOk({ quoteId: 'q1' })])
  const { result } = await run(paid, ask)
  assert.deepEqual([paid.seen.length, (result as { quoteId: string }).quoteId], [2, 'q1'])
  assert.ok(paid.gap(0) >= 600 && paid.gap(0) < 1200, `waited ${paid.gap(0)} ms`)
})

test('200 -32002 (a failed preflight, no reason) is a node error and is not retried', async () => {
  const s = new PlantedServer([rpcErr(200, -32002, 'Transaction simulation failed: Blockhash not found', { err: 'BlockhashNotFound', logs: [] }), rpcOk(1)])
  const { error } = await run(s, (c) => c.rpc.simulateTransaction('AQ==', { encoding: 'base64' }))
  assert.equal(s.seen.length, 1)
  assert.equal(error?.kind, 'node')
  assert.equal(error?.code, -32002)
  assert.equal(error?.reason, undefined)
})

test('429 CREDITS_PENDING is retried after retry-after-ms', async () => {
  const s = new PlantedServer([rpcErr(429, -32005, 'credits are still loading', { reason: 'CREDITS_PENDING', retryable: true }, { 'retry-after-ms': '300', 'retry-after': '1' }), rpcOk('ok')])
  const { result } = await run(s, (c) => c.rpc.getHealth())
  assert.equal(result, 'ok')
  assert.equal(s.seen.length, 2)
  assert.ok(s.gap(0) >= 300 && s.gap(0) < 900, `waited ${s.gap(0)} ms`)
})

test('a 503 that never clears is tried exactly 4 times, then thrown as upstream', async () => {
  const s = new PlantedServer([rpcErr(503, -32005, 'overloaded', { reason: 'LOAD_SHED', retryable: true }, { 'retry-after-ms': '100' })])
  const { error } = await run(s, (c) => c.rpc.getSlot())
  assert.equal(s.seen.length, 4)
  assert.equal(error?.kind, 'upstream')
  assert.equal(error?.httpStatus, 503)
  assert.equal(error?.retryable, true)
})

test('the three 503 not-configured answers are sent once: no quote service is behind the endpoint (quote.md: stop); another quote upstream 503 is retried', async () => {
  for (const msg of ['quote upstream not configured', 'swap upstream not configured', 'quote plane upstream not configured']) {
    const s = new PlantedServer([rpcErr(503, -32011, msg)])
    const { error } = await run(s, (c) => c.rpc.getSlot())
    assert.equal(s.seen.length, 1, msg)
    assert.equal(error?.httpStatus, 503, msg)
  }
  const s = new PlantedServer([rpcErr(503, -32011, 'quote upstream stale'), rpcOk(1)])
  assert.equal((await run(s, (c) => c.rpc.getSlot())).result, 1)
  assert.equal(s.seen.length, 2)
})

test('the guide\'s at-most-4 rows: 503 compat verbs not initialised and 200 -32603 Internal error or das upstream refused the request are tried 4 times; another -32603 once', async () => {
  for (const row of [rpcErr(503, -32011, 'compat verbs not initialised'), rpcErr(200, -32603, 'Internal error'), rpcErr(200, -32603, 'das upstream refused the request')]) {
    const s = new PlantedServer([row])
    const { error } = await run(s, (c) => c.rpc.getSlot())
    assert.equal(s.seen.length, 4, JSON.stringify(row.body))
    assert.equal(error?.retryable, true)
  }
  const s = new PlantedServer([rpcErr(200, -32603, 'boom')])
  await run(s, (c) => c.rpc.getSlot())
  assert.equal(s.seen.length, 1)
})

test('503 upstream RPC unavailable waits its Retry-After, then the standard backoff: 500 ms before the third try, not 4 s', async () => {
  const row = rpcErr(503, -32011, 'upstream RPC unavailable, retry later')
  const s = new PlantedServer([{ ...row, headers: { 'retry-after': '2' } }, row, rpcOk(7)])
  assert.equal((await run(s, (c) => c.rpc.getSlot())).result, 7)
  assert.equal(s.seen.length, 3)
  assert.ok(s.gap(0) >= 2000 && s.gap(0) < 2600, `waited ${s.gap(0)} ms for a Retry-After of 2`)
  assert.ok(s.gap(1) >= 500 && s.gap(1) < 1000, `waited ${s.gap(1)} ms with no hint`)
})

test('a 500 on a read is retried (a 5xx on a read); a 500 on sendTransaction is not', async () => {
  const s = new PlantedServer([rpcErr(500, -32603, 'Internal error'), rpcOk(5)])
  assert.equal((await run(s, (c) => c.rpc.getSlot())).result, 5)
  assert.equal(s.seen.length, 2)
  const send = new PlantedServer([rpcErr(500, -32603, 'Internal error'), rpcOk('sig')])
  const { error } = await run(send, (c) => c.rpc.sendTransaction('AQ==', { encoding: 'base64' }))
  assert.equal(send.seen.length, 1)
  assert.equal(error?.httpStatus, 500)
})

test('sendTransaction is never retried, even on a 503', async () => {
  const s = new PlantedServer([rpcErr(503, -32011, 'upstream RPC unavailable, retry later', undefined, { 'retry-after': '1' }), rpcOk('sig')])
  const { error } = await run(s, (c) => c.rpc.sendTransaction('AQ==', { encoding: 'base64' }))
  assert.equal(s.seen.length, 1)
  assert.equal(error?.kind, 'upstream')
  assert.equal(error?.method, 'sendTransaction')
})

test('retry: false sends once and throws the 429', async () => {
  const s = new PlantedServer([rpcErr(429, -32005, 'rate limit exceeded', { reason: 'RATE_LIMITED', retryable: true }, { 'retry-after-ms': '50' }), rpcOk(1)])
  const endpoint = await s.start()
  const c = createCarbium({ apiKey: KEY, endpoint, retry: false })
  await assert.rejects(c.rpc.getSlot(), (e: unknown) => isCarbiumError(e) && e.kind === 'rate_limit' && e.retryAfterMs === 50)
  assert.equal(s.seen.length, 1)
  await s.stop()
})

test('a server hint above maxHintMs is not waited for: the error carries it', async () => {
  const s = new PlantedServer([rpcErr(503, -32005, 'served from cache only; the cache is filling, retry after Retry-After', undefined, { 'retry-after': '60' }), rpcOk(1)])
  const { error } = await run(s, (c) => c.rpc.getSupply())
  assert.equal(s.seen.length, 1)
  assert.equal(error?.retryAfterMs, 60_000)
  assert.equal(error?.retryable, true)
})

test('a 200 error whose data hint is over maxHintMs is not waited for: it comes back at once with the hint', async (t) => {
  const s = new PlantedServer([rpcErr(200, -32004, 'Block not available for slot 5', { retryAfterMs: 2000 }), rpcOk(null)])
  t.after(() => s.stop())
  const endpoint = await s.start()
  const c = createCarbium({ apiKey: KEY, endpoint, retry: { ...noJitter, maxHintMs: 100 } })
  await assert.rejects(c.rpc.getBlock(5), (e: unknown) => isCarbiumError(e) && e.code === -32004 && e.retryAfterMs === 2000)
  assert.equal(s.seen.length, 1, 'the SDK waited the 2000 ms hint and sent the call again')
})

test('the default fetch and one you pass are called on their own, as a browser demands', async () => {
  const s = new PlantedServer([rpcOk(1), rpcOk(2)])
  const real = globalThis.fetch
  // a browser's fetch: "Illegal invocation" when it is called as a method of anything but the window
  const strict = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
    return real(...args)
  }
  const endpoint = await s.start()
  try {
    globalThis.fetch = strict
    assert.equal(await createCarbium({ endpoint, retry: false }).rpc.getSlot(), 1)
    globalThis.fetch = real
    assert.equal(await createCarbium({ endpoint, retry: false, fetch: strict }).rpc.getSlot(), 2)
  } finally {
    globalThis.fetch = real
    await s.stop()
  }
})

test('in a page, the DCA and the account API say that they are for servers', async () => {
  let cause: Error = new TypeError('Failed to fetch')
  const fetch = async (): Promise<Response> => { throw cause }
  const said = async (baseUrl?: string): Promise<Array<[string, boolean | null]>> => {
    const own = { fetch, ...(baseUrl === undefined ? {} : { baseUrl }) }
    const calls = [new CarbiumDca(own).health(), new CarbiumAccount({ apiKey: 'c_acct_' + 'A'.repeat(22), ...own }).keys.list(), new CarbiumTokens({ fetch }).lookup('So11111111111111111111111111111111111111112')]
    return (await Promise.allSettled(calls)).map((r) => { const e = (r as PromiseRejectedResult).reason as CarbiumError; return [e.message, e.retryable] })
  }
  const dropped = ['Failed to fetch', true]
  assert.deepEqual(await said(), [dropped, dropped, dropped])
  Object.assign(globalThis, { document: {} })
  try {
    const servers = (api: string): [string, boolean] => [`Failed to fetch: the ${api} API answers servers only, so call it from your server, not from a page`, false]
    assert.deepEqual(await said(), [servers('DCA'), servers('account'), dropped])
    assert.deepEqual(await said('https://app.example/api'), [dropped, dropped, dropped]) // a proxy of the app's own
    cause = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const late = [cause.message, true]
    assert.deepEqual(await said(), [late, late, late])
  } finally {
    Reflect.deleteProperty(globalThis, 'document')
  }
})

test('the key travels in x-api-key only, with the solana-client header, and never in the URL', async () => {
  const s = new PlantedServer([rpcOk(1)])
  await run(s, (c) => c.rpc.getSlot())
  const req = s.seen[0]
  assert.ok(req)
  assert.equal(req.headers['x-api-key'], KEY)
  assert.match(String(req.headers['solana-client']), /^js\/@carbium\/sdk@\d+\.\d+\.\d+/)
  assert.equal(req.url, '/')
  assert.equal(req.headers.authorization, undefined)
  const body = JSON.parse(req.body)
  assert.deepEqual(Object.keys(body), ['jsonrpc', 'id', 'method'])
})

// A batch's elements at HTTP 200: the two errors the guide says to resend (rpc.md and das.md, both uncharged).
type El = { id: number; method: string }
const HISTORY = { code: -32011, message: 'address history index temporarily unavailable, retry', data: { reason: 'HISTORY_INDEX_UNAVAILABLE', retryable: true } }
const DAS_TIMEOUT = { code: -32011, message: 'das upstream timed out' }
const elements = (s: PlantedServer, i: number): El[] => JSON.parse(s.seen[i]?.body ?? '[]') as El[]
/** A batch answer, last element first: the error `fail` names for a call, else its method as the result. */
const answer = (fail: (c: El) => object | undefined, headers?: Record<string, string>) => (req: { body: string }): Reply => ({
  status: 200,
  ...(headers ? { headers } : {}),
  body: (JSON.parse(req.body) as El[]).map((c) => { const error = fail(c); return { jsonrpc: '2.0', id: c.id, ...(error ? { error } : { result: c.method }) } }).reverse(),
})
const pages = (c: El): object | undefined => (c.method === 'getSignaturesForAddress' ? HISTORY : undefined)
const page = { method: 'getSignaturesForAddress' as const, params: ['a'] as [string] }
const outcome = (r: unknown): unknown[] => (r as Array<{ ok: boolean; result?: unknown; error?: CarbiumError }>).map((x) => (x.ok ? x.result : x.error?.code))

test('a history page unavailable inside a batch is sent again alone, after at least 1 s, and the answers keep the order of the calls', async () => {
  const s = new PlantedServer([answer(pages), answer(() => undefined)])
  const { result } = await run(s, (c) => c.batch([{ method: 'getSlot' }, page, { method: 'getBlockHeight' }]))
  assert.deepEqual(outcome(result), ['getSlot', 'getSignaturesForAddress', 'getBlockHeight'])
  assert.equal(s.seen.length, 2)
  assert.deepEqual(elements(s, 1), [elements(s, 0)[1]], 'the second request holds the failed call alone, with its first id')
  assert.ok(s.gap(0) >= 1000 && s.gap(0) < 1600, `waited ${s.gap(0)} ms`)
})

test('a DAS element that timed out inside a batch is sent again alone', async () => {
  let tries = 0
  const s = new PlantedServer([answer((c) => (c.id !== 1 ? DAS_TIMEOUT : undefined)), answer(() => (tries++, undefined))])
  const { result } = await run(s, (c) => c.batch(['x', 'y', 'z'].map((id) => ({ method: 'getAsset', params: { id } }))))
  assert.deepEqual(outcome(result), ['getAsset', 'getAsset', 'getAsset'])
  assert.equal(s.seen.length, 2)
  assert.equal(tries, 2)
  assert.deepEqual(elements(s, 1), elements(s, 0).slice(1))
  assert.ok(s.gap(0) >= 250 && s.gap(0) < 850, `waited ${s.gap(0)} ms`)
})

test('a batch of history pages that stay unavailable ends as one error per page after 4 requests, never as a refused batch', async () => {
  for (const [calls, retry, requests] of [[[page, page], { random: () => 0 }, 4], [[page], { random: () => 0, maxAttempts: 2 }, 2], [[page, page], false, 1]] as const) {
    const s = new PlantedServer([answer(pages)])
    const { result, error } = await run(s, (c) => c.transport.batch([...calls], { retry }))
    assert.equal(error, undefined)
    assert.deepEqual(outcome(result), calls.map(() => -32011))
    assert.equal(s.seen.length, requests)
  }
})

test('one attempt count covers a batch: tries before its first answer are not tried again for its elements', async () => {
  const s = new PlantedServer([rpcErr(503, -32603, 'upstream RPC unavailable'), answer(pages)])
  const { result } = await run(s, (c) => c.batch([{ method: 'getSlot' }, page]))
  assert.deepEqual(outcome(result), ['getSlot', -32011])
  assert.equal(s.seen.length, 4)
})

test('a resend that fails never loses the answers in hand: 402, a 503 that stays, and an answer that is no array', async () => {
  for (const [reply, requests] of [[rpcErr(402, -32002, 'credits exhausted', { reason: 'CREDITS_EXHAUSTED', retryable: false }), 2], [rpcErr(503, -32603, 'upstream RPC unavailable'), 4], [rpcOk(1), 2]] as const) {
    const s = new PlantedServer([answer(pages), reply])
    const { result, error } = await run(s, (c) => c.batch([{ method: 'getSlot' }, page]))
    assert.equal(error, undefined)
    assert.deepEqual(outcome(result), ['getSlot', -32011])
    assert.equal(s.seen.length, requests)
  }
})

test('nothing of a batch is sent twice when it holds a send, when the hint is over maxHintMs, or for any other error', async () => {
  const send = new PlantedServer([answer(pages)])
  const { result } = await run(send, (c) => c.batch([page, { method: 'sendTransaction', params: ['AQ==', { skipPreflight: true }] }]))
  assert.deepEqual(outcome(result), [-32011, 'sendTransaction'])
  assert.equal(send.seen.length, 1)
  const far = new PlantedServer([answer(pages, { 'retry-after': '60' })])
  const held = await run(far, (c) => c.batch([{ method: 'getSlot' }, page]))
  assert.equal((held.result as Array<{ error?: CarbiumError }>)[1]?.error?.retryAfterMs, 60_000)
  assert.equal(far.seen.length, 1)
  const others = new PlantedServer([answer((c) => (c.method === 'getSlot' ? { code: -32005, message: 'node is behind' } : c.method === 'getBalance' ? { code: -32602, message: 'invalid params' } : pages(c))), answer(() => undefined)])
  const mixed = await run(others, (c) => c.batch([{ method: 'getSlot' }, { method: 'getBalance', params: ['x'] }, page]))
  assert.deepEqual(outcome(mixed.result), [-32005, -32602, 'getSignaturesForAddress'])
  assert.deepEqual(elements(others, 1).map((c) => c.method), ['getSignaturesForAddress'])
})

test('a resend answer that names a call it did not hold changes nothing for that call', async () => {
  const s = new PlantedServer([answer(pages), (req) => ({ status: 200, body: [{ id: (JSON.parse(req.body) as El[])[0]!.id, result: 'page' }, { id: 1, error: { code: -32602, message: 'not asked' } }] })])
  const { result } = await run(s, (c) => c.batch([{ method: 'getSlot' }, page]))
  assert.deepEqual(outcome(result), ['getSlot', 'page'])
})

test('an abort during the wait before a resend returns the answers in hand at once and sends nothing more', async () => {
  const s = new PlantedServer([answer(pages, { 'retry-after': '5' })]), at = Date.now()
  const { result, error } = await run(s, (c) => c.transport.batch([{ method: 'getSlot' }, page], { signal: AbortSignal.timeout(300) }))
  assert.equal(error, undefined)
  assert.deepEqual(outcome(result), ['getSlot', -32011])
  assert.equal(s.seen.length, 1)
  assert.ok(Date.now() - at < 2000, `the abort at 300 ms was seen after ${Date.now() - at} ms`)
})

test('each round holds only the calls still failing, and an answer with neither result nor error leaves a call its own error', async () => {
  const down = (...ids: number[]) => answer((c) => (ids.includes(c.id) ? DAS_TIMEOUT : undefined))
  const assets = [1, 2, 3].map((id) => ({ method: 'getAsset' as const, params: { id: `${id}` } }))
  const s = new PlantedServer([down(2, 3), down(3), down()])
  const { result } = await run(s, (c) => c.batch(assets))
  assert.deepEqual(outcome(result), ['getAsset', 'getAsset', 'getAsset'])
  assert.deepEqual([0, 1, 2].map((i) => elements(s, i).map((c) => c.id)), [[1, 2, 3], [2, 3], [3]])
  const blank = new PlantedServer([down(2, 3), { status: 200, body: [{ jsonrpc: '2.0', id: 2 }, { jsonrpc: '2.0', id: 3, result: null }] }])
  const held = await run(blank, (c) => c.batch(assets))
  assert.deepEqual(outcome(held.result), ['getAsset', -32011, null])
})
