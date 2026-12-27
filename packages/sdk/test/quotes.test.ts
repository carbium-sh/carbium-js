// Carbon Quotes under the client: the shared cases of all four SDKs, and what happens where no row reaches.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { create, fromBinary, toBinary, toJson, type DescMessage } from '@bufbuild/protobuf'
import { createCarbium, isCarbiumError, type CarbiumError, type ClientOptions, type MethodName } from '../dist/index.mjs'
import { carbonQuotes } from '../dist/quotes.mjs'
import { CarbonQuotes, HealthResponseSchema } from '../src/quotes.gen.ts'
import { GrpcServer, type GrpcReply, type GrpcSeen } from './helpers/grpc.ts'
import { PlantedServer, rpcOk } from './helpers/planted.ts'
import { until } from './helpers/socket.ts'

type Name = 'quote' | 'swap' | 'prices' | 'health'
type Ask = { name: string; method: Name; params?: unknown }
interface Cases {
  requests: Array<Ask & ({ call: string; message_b64: string; http?: never } | { http: true; batch?: true })>
  answers: Array<Ask & { message_b64: string; result: unknown }>
  refusals: Array<{ name: string; method: Name; grpc_status: number; grpc_message: string; details_b64: string; metadata: Record<string, string>; http_status: number; headers: Record<string, string>; error: unknown }>
  no_details: Array<{ grpc_status: number; http_status: number | null }>
}
const cases = JSON.parse(readFileSync(new URL('../../../spec/quotes-cases.json', import.meta.url), 'utf8')) as Cases

const KEY = 'c_serv_' + 'quotestest00000000000000'
const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const QUOTE = { src_mint: 'So11111111111111111111111111111111111111112', dst_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount_in: 1000, slippage_bps: 50 }
const PARAMS: Record<Name, unknown> = { quote: QUOTE, swap: { quote_id: 'q', user_pubkey: 'w' }, prices: undefined, health: undefined }
const b64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))
const empty = (method: Name): Uint8Array => toBinary(CarbonQuotes.method[method].output as DescMessage, create(CarbonQuotes.method[method].output as DescMessage))
const methodOf = (call: GrpcSeen): Name => (call.path.split('/')[2] ?? '').toLowerCase() as Name
const health = { message: toBinary(HealthResponseSchema, create(HealthResponseSchema, { ok: true })) }

/** A planted gRPC server, a planted HTTP one, and a client on both; each test's own, so what each saw is its calls alone. */
async function both(t: TestContext, reply: (call: GrpcSeen) => GrpcReply, options: ClientOptions = {}, http = new PlantedServer([rpcOk('http')])) {
  const grpc = new GrpcServer(reply)
  const endpoint = await grpc.start()
  t.after(() => Promise.all([grpc.stop(), http.stop()]))
  return { grpc, http, endpoint, carbium: createCarbium({ apiKey: KEY, endpoint: await http.start(), retry: { random: () => 0 }, fetch: carbonQuotes({ endpoint }), ...options }) }
}
const failure = (p: Promise<unknown>): Promise<CarbiumError> => p.then((r) => assert.fail(`answered ${JSON.stringify(r)}`), (e: unknown) => (isCarbiumError(e) ? e : assert.fail(String(e))))
/** What a caller reads of an error, and how often the call was sent. */
const read = (e: CarbiumError, sent: number): Record<string, unknown> => ({ kind: e.kind, httpStatus: e.httpStatus, code: e.code, message: e.message, reason: e.reason, retryable: e.retryable, retryAfterMs: e.retryAfterMs, requestId: e.requestId, method: e.method, data: e.data, sent })

test('requests: what fits the contract goes over gRPC as the shared message, all else over HTTP as it is', async (t) => {
  assert.ok(cases.requests.some((r) => r.http) && cases.requests.some((r) => !r.http))
  for (const row of cases.requests) {
    await t.test(row.name, async (t) => {
      const { grpc, http, carbium, endpoint } = await both(t, (c) => ({ message: empty(methodOf(c)) }))
      const batch = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: row.method, params: row.params }])
      // the client refuses a batch of these methods itself, so that row goes to the adapter alone
      await (row.http && row.batch ? carbonQuotes({ endpoint })(http.url, { method: 'POST', body: batch }) : carbium.call(row.method as MethodName, row.params as never))
      assert.deepEqual([grpc.seen.length, http.seen.length], row.http ? [0, 1] : [1, 0], 'calls seen over gRPC and over HTTP')
      if (row.http && row.batch) return assert.equal(http.seen[0]?.body, batch)
      if (row.http) return assert.deepEqual((JSON.parse(http.seen[0]?.body ?? '') as { params?: unknown }).params, row.params)
      const desc = CarbonQuotes.method[row.method].input as DescMessage
      assert.equal(grpc.seen[0]?.path, `/carbium.quotes.v1.CarbonQuotes/${row.call}`)
      assert.deepEqual(toJson(desc, fromBinary(desc, grpc.seen[0]?.message ?? new Uint8Array())), toJson(desc, fromBinary(desc, b64(row.message_b64))))
    })
  }
})

test('answers: each shared message reads as the JSON answer', async (t) => {
  assert.ok(cases.answers.length > 0)
  for (const row of cases.answers) {
    await t.test(row.name, async (t) => {
      const { grpc, carbium } = await both(t, () => ({ message: b64(row.message_b64) }))
      assert.deepEqual(await carbium.call(row.method as MethodName, row.params as never), row.result)
      assert.equal(grpc.seen.length, 1)
    })
  }
})

test('refusals: the same error over HTTP and over gRPC, after the same number of calls', { concurrency: true }, async (t) => {
  assert.ok(cases.refusals.length > 0)
  await Promise.all(cases.refusals.map((row) => t.test(row.name, async (t) => {
    const door = new PlantedServer([{ status: row.http_status, headers: { 'x-request-id': '', ...row.headers }, body: { jsonrpc: '2.0', id: 1, error: row.error } }])
    const plain = createCarbium({ apiKey: KEY, endpoint: await door.start(), retry: { random: () => 0 } })
    t.after(() => door.stop())
    const want = read(await failure(plain.call(row.method, PARAMS[row.method] as never)), door.seen.length)
    for (const late of [false, true]) {
      const { grpc, http, carbium } = await both(t, () => ({ status: row.grpc_status, text: row.grpc_message, details: row.details_b64, metadata: row.metadata, late }))
      assert.deepEqual(read(await failure(carbium.call(row.method, PARAMS[row.method] as never)), grpc.seen.length), want)
      assert.equal(http.seen.length, 0)
    }
  })))
})

test('a status with no QuoteError: an HTTP status where one is meant, else no answer after 4 calls', { concurrency: true }, async (t) => {
  assert.ok(cases.no_details.length > 0)
  await Promise.all(cases.no_details.map((row) => t.test(`status ${row.grpc_status}`, async (t) => {
    const { grpc, carbium } = await both(t, () => ({ status: row.grpc_status, text: 'said so' }))
    const e = await failure(carbium.quote.health())
    assert.deepEqual([e.kind === 'transport' ? null : e.httpStatus, grpc.seen.length], row.http_status === null ? [null, 4] : [row.http_status, 1])
    assert.match(e.message, /said so/)
  })))
})

const ENDS: Array<[string, GrpcReply, ClientOptions?]> = [['a connection cut mid-call', 'cut'], ['a reset with ENHANCE_YOUR_CALM', { reset: 11 }], ['a refused stream', { reset: 7 }], ['a deadline', 'hang', { timeoutMs: 300 }]]
for (const [name, reply, options] of ENDS) {
  test(`no answer, ${name}: kind transport after exactly 4 calls`, async (t) => {
    const { grpc, http, carbium } = await both(t, () => reply, options)
    const e = await failure(carbium.quote.health())
    assert.deepEqual([e.kind, e.httpStatus, e.retryable, grpc.seen.length, http.seen.length], ['transport', 0, true, 4, 0])
    if (reply === 'hang') await until(() => grpc.cancelled === 4) // a call past its deadline is ended at the server too
  })
}

test('no answer, a port nobody listens on: kind transport after 4 tries, and the next call works once the server is there', async (t) => {
  const { grpc, carbium, endpoint } = await both(t, () => health)
  await grpc.stop()
  const waits: number[] = []
  const e = await failure(carbium.call('health', undefined, { retry: { random: () => (waits.push(1), 0) } }))
  assert.deepEqual([e.kind, e.retryable, waits.length], ['transport', true, 3])
  const again = new GrpcServer(() => health)
  t.after(() => again.stop())
  await again.start(Number(new URL(endpoint).port))
  assert.equal((await carbium.quote.health()).ok, true)
})

test("a user's cancel ends one call with the user's own reason", async (t) => {
  const { grpc, carbium } = await both(t, () => 'hang')
  const ac = new AbortController()
  const why = new Error('the page closed')
  const call = carbium.quote.health(undefined, { signal: ac.signal })
  setTimeout(() => ac.abort(why), 200)
  await assert.rejects(call, (e) => e === why)
  await assert.rejects(carbium.quote.health(undefined, { signal: ac.signal }), (e) => e === why, 'a signal aborted before the call')
  assert.equal(grpc.seen.length, 1)
})

test('key and client name go along as metadata, no other header does, on one connection for all calls; without a key none goes', async (t) => {
  const { grpc, carbium, endpoint } = await both(t, () => health)
  await carbium.quote.health()
  await Promise.all([carbium.quote.health(), carbium.quote.health()])
  await createCarbium({ fetch: carbonQuotes({ endpoint }) }).quote.health()
  assert.deepEqual(grpc.seen.map((c) => c.headers['x-api-key']), [KEY, KEY, KEY, undefined])
  assert.deepEqual(grpc.seen.map((c) => c.connection), [1, 1, 1, 2])
  assert.match(String(grpc.seen[0]?.headers['solana-client']), /^js\/@carbium\/sdk@/)
  assert.equal(grpc.seen[0]?.headers['content-type'], 'application/grpc+proto')
})

test('other methods go over HTTP untouched; a client on an endpoint of its own keeps its calls and its key there', async (t) => {
  const http = new PlantedServer([rpcOk(7)])
  const { grpc, carbium } = await both(t, () => health, {}, http)
  assert.equal(await carbium.rpc.getSlot(), 7)
  assert.deepEqual(JSON.parse(http.seen[0]?.body ?? ''), { jsonrpc: '2.0', id: 1, method: 'getSlot' })
  // no endpoint for the adapter: the client's own endpoint is not the service, so nothing is rerouted
  assert.equal(await createCarbium({ apiKey: KEY, endpoint: http.url, fetch: carbonQuotes() }).call('health'), 7)
  assert.equal(http.seen[1]?.headers['x-api-key'], KEY)
  assert.equal(grpc.seen.length, 0)
})

test('a fetch of your own sends what stays on HTTP', async (t) => {
  const sent: unknown[] = []
  const mine: typeof fetch = async (input) => (sent.push(input), Response.json({ jsonrpc: '2.0', id: 1, result: 5 }))
  const { grpc, endpoint } = await both(t, () => health)
  const carbium = createCarbium({ fetch: carbonQuotes({ endpoint, fetch: mine }) })
  assert.equal(await carbium.rpc.getSlot(), 5)
  assert.equal((await carbium.quote.health()).ok, true)
  assert.deepEqual([sent, grpc.seen.length], [['https://services.carbium.sh'], 1])
})

test('an endpoint in clear text, or one that carries a key, is refused at once', () => {
  for (const endpoint of ['http://quotes.example.com', 'https://quotes.example.com/?api-key=x']) assert.throws(() => carbonQuotes({ endpoint }), (e) => isCarbiumError(e) && e.kind === 'request')
})

test('the CJS build makes the same call', async (t) => {
  const { grpc, endpoint } = await both(t, () => health)
  const cjs = createRequire(import.meta.url)('../dist/quotes.cjs') as typeof import('../dist/quotes.mjs')
  assert.equal((await createCarbium({ fetch: cjs.carbonQuotes({ endpoint }) }).quote.health()).ok, true)
  assert.equal(grpc.seen.length, 1)
})

test('without the gRPC packages the SDK works, the entry loads, and the first quote call names the install line', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'carbium-quotes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(DIST, dir, { recursive: true })
  const http = new PlantedServer([rpcOk(7)])
  t.after(() => http.stop())
  const load = <T>(file: string): Promise<T> => import(pathToFileURL(join(dir, file)).href) as Promise<T>
  const sdk = await load<typeof import('../dist/index.mjs')>('index.mjs')
  const quotes = await load<typeof import('../dist/quotes.mjs')>('quotes.mjs')
  const carbium = sdk.createCarbium({ endpoint: await http.start(), fetch: quotes.carbonQuotes({ endpoint: 'http://127.0.0.1:9' }) })
  assert.equal(await carbium.rpc.getSlot(), 7)
  const e = await failure(carbium.quote.health())
  assert.equal(e.kind, 'request')
  assert.match(e.message, /npm install @connectrpc\/connect @connectrpc\/connect-node @bufbuild\/protobuf/)
})

test('a browser bundle of @carbium/sdk/quotes holds none of the gRPC packages, and carbonQuotes says why it cannot run', async () => {
  const { rolldown } = createRequire(createRequire(import.meta.url).resolve('tsdown'))('rolldown') as { rolldown: (o: object) => Promise<{ generate(o: object): Promise<{ output: Array<{ code: string; imports: string[] }> }> }> }
  const bundle = async (platform: string): Promise<{ code: string; all: string }> => {
    const { output } = await (await rolldown({ input: '@carbium/sdk/quotes', cwd: fileURLToPath(new URL('.', import.meta.url)), platform, logLevel: 'silent' })).generate({ format: 'esm' })
    return { code: output[0]?.code ?? '', all: output.map((c) => `${c.imports} ${c.code}`).join() }
  }
  const grpc = /connectrpc|bufbuild|node:http2/
  assert.match((await bundle('node')).all, grpc, 'the check sees them where they are')
  const page = await bundle('browser')
  assert.doesNotMatch(page.all, grpc)
  const mod = (await import(`data:text/javascript,${encodeURIComponent(page.code)}`)) as { carbonQuotes(): unknown }
  assert.throws(() => mod.carbonQuotes(), (e) => isCarbiumError(e) && /Node 22/.test(e.message))
})
