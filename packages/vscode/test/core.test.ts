import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { DAS_METHODS, RPC_METHODS } from '@carbium/mcp'
import { CarbiumError, SUBSCRIPTIONS } from '@carbium/sdk'
import { exactNumber, parseExact, pretty } from '../src/exact.ts'
import { checkFilters } from '../src/filters.ts'
import { checkKey } from '../src/keys.ts'
import { answer, decimal, inspected, liveText, summary } from '../src/render.ts'
import { parseRequests, requestAt, SAMPLE } from '../src/requests.ts'
import { requestSchema, type OpenRpc } from '../src/schema.ts'
import { call, costQuestion, explain, notOffered, redactor } from '../src/service.ts'
import { ACCOUNT, ACCOUNT_INFO, fake, FULL_ACCOUNT, LIMITED_IP, NO_MODULE, QUOTE, SERVICE, SOL, UNKNOWN, USDC, type Fake } from './helpers/fake.ts'

let door: Fake
const real = globalThis.fetch
before(async () => {
  door = await fake()
  globalThis.fetch = (input, init) => real(String(input).replace(/^https:\/\/(services\.)?carbium\.sh/, `http://127.0.0.1:${door.port}`), init)
})
beforeEach(() => void (door.calls.length = 0))
after(() => {
  globalThis.fetch = real
  door.close()
})
const refused = (method: string, params?: unknown, key?: string): Promise<CarbiumError> => call(method, params, key).then(() => assert.fail('answered'), (e: CarbiumError) => e)

const schema = requestSchema(JSON.parse(readFileSync(new URL('../src/openrpc.json', import.meta.url), 'utf8')) as OpenRpc) as {
  definitions: Record<string, unknown>
  items: { properties: { method: { enum: string[] } }; defaultSnippets: Array<{ label: string; body: { params?: unknown[] } }>; allOf: Array<{ if: { properties: { method: { const: string } } }; then: { properties: { params: { type: string } } } }> }
}

test('the schema offers every served read, quote, swap, prices, health, nine subscriptions and Carbon Stream, and nothing that sends', () => {
  const names = schema.items.properties.method.enum
  assert.deepEqual([...names].sort(), [...RPC_METHODS, ...DAS_METHODS, 'quote', 'swap', 'prices', 'health', ...SUBSCRIPTIONS, 'carbonStream'].sort())
  assert.equal(names.length, 78)
  assert.equal(SUBSCRIPTIONS.length, 9)
  assert.deepEqual(names.filter((n) => /unsubscribe$/i.test(n) || n === 'sendTransaction'), [])
  assert.equal(schema.items.allOf.length, names.length)
})

test('every reference in the schema has its definition', () => {
  const refs = [...JSON.stringify(schema).matchAll(/"#\/definitions\/([^"]+)"/g)].map((m) => m[1]!)
  assert.ok(refs.length > 20)
  assert.deepEqual(refs.filter((r) => !schema.definitions[r]), [])
})

test('the inserted getTransaction, getBlock and blockSubscribe take version 1 transactions', () => {
  for (const name of ['getTransaction', 'getBlock', 'blockSubscribe']) {
    const params = schema.items.defaultSnippets.find((s) => s.label === name)!.body.params!
    assert.equal((params.at(-1) as Record<string, unknown>)['maxSupportedTransactionVersion'], 1, name)
  }
})

test('the inserted carbonStream names one account, and passes the check', () => {
  const { params } = schema.items.defaultSnippets.find((s) => s.label === 'carbonStream')!.body
  assert.deepEqual(Object.keys(params as object), ['accounts'])
  assert.equal(checkFilters(params), undefined)
  assert.equal(schema.items.allOf.find((a) => a.if.properties.method.const === 'carbonStream')!.then.properties.params.type, 'object')
})

test('the sample holds the five first requests, each one offered', () => {
  const { requests, errorAt } = parseRequests(SAMPLE)
  assert.equal(errorAt, undefined)
  assert.deepEqual(requests.map((r) => r.method), ['getSlot', 'quote', 'prices', 'health', 'slotSubscribe'])
  assert.ok(requests.every((r) => notOffered(r.method) === undefined))
  assert.match(SAMPLE, /free key comes from https:\/\/carbium\.sh/)
})

test('a file that does not parse runs nothing', () => {
  const { requests, errorAt } = parseRequests('[{"method":"getSlot"},\n{"method": getHealth}]')
  assert.deepEqual(requests, [])
  assert.ok(errorAt! > 20)
})

test('sending and unknown methods are refused before anything goes out', () => {
  assert.match(notOffered('sendTransaction')!, /does not send/)
  assert.match(notOffered('slotUnsubscribe')!, /not a method/)
  assert.match(notOffered('toString')!, /not a method/)
})

test('a u64 past 2^53 is shown as the service wrote it', async () => {
  const text = answer([], await call('getAccountInfo', [SOL], SERVICE))
  assert.match(text, /"rentEpoch": 18446744073709551615,/)
  assert.match(answer([], await call('prices', { mints: [SOL] }, undefined)), /1\.000000,/)
  assert.deepEqual(JSON.parse(pretty(parseExact(ACCOUNT_INFO))), JSON.parse(ACCOUNT_INFO))
})

test('the params sent are the params in the file, costly calls and big integers included', async () => {
  const file = `[
    { "method": "getTransactionsForAddress", "params": ["${SOL}", { "limit": 1000, "transactionDetails": "full" }] },
    { "method": "getBlock", "params": [400000000] },
    { "method": "getTokenAccountsByOwner", "params": ["${SOL}", { "programId": "${USDC}" }] }, // a comment
    { "method": "quote", "params": { "src_mint": "${SOL}", "dst_mint": "${USDC}", "amount_in": 18446744073709551615, "slippage_bps": 50, }, },
    { "method": "getSlot" }
  ]`
  const { requests } = parseRequests(file)
  for (const r of requests) await call(r.method, r.params, SERVICE)
  const sent = door.calls.map((c) => JSON.parse(c.body) as { method: string; params?: unknown })
  assert.deepEqual(sent.map((s) => [s.method, s.params]), [
    ['getTransactionsForAddress', [SOL, { limit: 1000, transactionDetails: 'full' }]],
    ['getBlock', [400000000]],
    ['getTokenAccountsByOwner', [SOL, { programId: USDC }]],
    ['quote', { src_mint: SOL, dst_mint: USDC, amount_in: 18446744073709551615, slippage_bps: 50 }],
    ['getSlot', undefined],
  ])
  assert.match(door.calls[3]!.body, /"amount_in":18446744073709551615,/)
})

test('a costly request asks first, a cheap one does not', () => {
  const ask = (method: string, params: unknown): boolean => costQuestion(method, params) !== undefined
  for (const [method, params] of [
    ['getTokenAccountsByOwner', [SOL, { programId: USDC }]], ['getTokenAccountsByDelegate', [SOL, { programId: USDC }]],
    ['getBlock', [1]], ['getBlock', [1, { transactionDetails: 'full' }]],
    ['getBlock', [1, { transactionDetails: null }]], ['getProgramAccounts', [SOL]], ['getProgramAccounts', [SOL, { filters: [] }]],
    ['getTransactionsForAddress', [SOL, { limit: 10, transactionDetails: 'full' }]], ['getTransactionsForAddress', [SOL, { filters: { tokenTransfer: { mint: USDC } } }]], ['getTransactionsForAddress', [SOL, { limit: 10, transactionDetails: 'full', filters: { tokenAccounts: 'balanceChanged' } }]], ['getTransactionsForAddress', [SOL, { filters: { tokenAccounts: 'balanceChanged', slot: { gte: 1 } } }]], ['getTransactionsForAddress', [SOL, { limit: 100, sortOrder: 'asc', filters: { slot: { gte: 1 } } }]],
    ['blockSubscribe', ['all']], ['logsSubscribe', ['all']], ['logsSubscribe', ['allWithVotes']], ['programSubscribe', [SOL]], ['programSubscribe', [SOL, { filters: [] }]],
  ] as const) assert.ok(ask(method, params), `${method} ${JSON.stringify(params)}`)
  for (const [method, params] of [
    ['getTokenAccountsByOwner', [SOL, { mint: USDC }]], ['getBlock', [1, { transactionDetails: 'signatures' }]], ['getTransactionsForAddress', [SOL]], ['getTransactionsForAddress', [SOL, { limit: 1000, sortOrder: 'desc' }]], ['getTransactionsForAddress', [SOL, { filters: { tokenAccounts: 'balanceChanged' } }]], ['getProgramAccounts', [SOL, { filters: [{ dataSize: 165 }] }]],
    ['logsSubscribe', [{ mentions: [SOL] }]], ['programSubscribe', [SOL, { filters: [{ dataSize: 165 }] }]], ['slotSubscribe', []], ['getSlot', undefined], ['quote', {}],
  ] as const) assert.ok(!ask(method, params), `${method} ${JSON.stringify(params)}`)
})

test('each refusal is one plain line with its next step', async () => {
  const noKey = explain(await refused('getAsset', { id: SOL }), 'getAsset')
  assert.deepEqual(noKey, { text: 'getAsset needs a service key. A free one comes from carbium.sh.', actions: ['keys', 'free-key'] })
  const module = explain(await refused('quote', {}, NO_MODULE), 'quote')
  assert.match(module.text, /needs the free Quote module/)
  assert.deepEqual(module.actions, ['modules'])
  assert.deepEqual(door.calls.filter((c) => c.method === 'quote').map((c) => c.key), [NO_MODULE], 'no second, keyless try')
  door.limit(true)
  const limited = explain(await refused('getSlot'), 'getSlot')
  door.limit(false)
  assert.match(limited.text, /30 calls a minute with no key are used up\. Wait 40 s/)
  assert.deepEqual(explain(await refused('getSlot', undefined, UNKNOWN), 'getSlot').actions, ['keys'])
  assert.match(explain(new CarbiumError({ kind: 'credits', httpStatus: 402, message: 'x' }), 'getSlot').text, /credits of this account are used up/)
  const month = explain(new CarbiumError({ kind: 'credits', httpStatus: 402, reason: 'FREE_QUOTES_SPENT', message: 'x' }), 'quote')
  assert.match(month.text, /^quote: this month's quotes of the free quote plan are used up: do not retry/)
  assert.deepEqual(month.actions, ['modules'])
  assert.match(explain(new CarbiumError({ kind: 'rate_limit', httpStatus: 429, reason: 'QUOTES_SPENT', message: 'x' }), 'quote').text, /up to 10 quote and prices calls a second until the 1st/)
  assert.match(explain(new CarbiumError({ kind: 'rate_limit', httpStatus: 429, reason: 'RATE_LIMITED', retryAfterMs: 1500, message: 'x' }), 'getSlot').text, /rate limit of your plan is reached\. Wait 2 s/)
  assert.match(explain(new CarbiumError({ kind: 'auth', httpStatus: 401, code: -32001, message: 'api key is not enabled for quote' }), 'quote').text, /no quote scope/)
  // the labels that would work stayed in error.data
  assert.equal(explain(new CarbiumError({ kind: 'request', method: 'quote', httpStatus: 400, code: -32052, message: 'dex names a venue family the quote upstream does not have', data: { known_dex: ['r-amm', 'o-whirlpool'] } }), 'quote').text, 'quote: dex names a venue family the quote upstream does not have. Details: known_dex r-amm, o-whirlpool')
  redactor.add('PLANTEDnolabel0000000')
  assert.equal(explain(new CarbiumError({ kind: 'route', method: 'quote', httpStatus: 200, code: -32051, message: 'no route', data: { message: 'one\ntwo PLANTEDnolabel0000000' } }), 'quote').text, 'quote: no route. Details: message one two [redacted]')
  assert.doesNotMatch(explain(new CarbiumError({ kind: 'request', method: 'getProgramAccounts', httpStatus: 501, code: -32004, message: 'not served', data: { field: 'commitment', value: 'root', served: ['a'] } }), 'getProgramAccounts').text, /Details/)
  assert.doesNotMatch([noKey, module, limited].map((r) => r.text).join(), /\n/)
})

const ASKED = { src_mint: SOL, dst_mint: USDC, amount_in: '1000000000', slippage_bps: 50 }
test('a quote reads as amount out, minimum out, route and price impact above the JSON', () => {
  assert.deepEqual(summary('quote', parseExact(QUOTE), ASKED), [
    'Quote         1 SOL to USDC',
    'Amount out    59.592354 USDC',
    'Minimum out   59.294392 USDC, at 0.50% slippage',
    'Route         pancakeswap-v3 64%, pancakeswap-v3 27%, r-clmm 9%',
    'Price impact  0.05% below market value, fees included',
    'Router fee    0.0005 SOL, 0.05%',
  ])
  const { platformFee: _, ...free } = JSON.parse(QUOTE) as Record<string, unknown>
  assert.equal(summary('quote', free, ASKED).at(-1), 'Router fee    none', 'USDC to USDT carries no platformFee')
  const bare = JSON.parse(QUOTE) as Record<string, unknown>
  delete bare['srcAmountUsd']
  assert.match(summary('quote', { ...bare, outputMint: 'Unknown1' }, { ...ASKED, dst_mint: 'Unknown1' }).join('\n'), /59592354 base units of Unknown1[^]*add "usd": true/)
})

test('a quote that is not what the file asked says so first', () => {
  const first = (quote: object, asked: object = ASKED): string => summary('quote', { ...(parseExact(QUOTE) as object), ...quote }, asked)[0]!
  assert.equal(first({ minAmountOut: '1' }), 'Do not use this quote: the service answered a minimum of 1, under the 50 bps of slippage you asked')
  assert.match(first({ outputMint: SOL }), /^Do not use this quote: .*not the pair you asked for/)
  assert.match(first({ srcAmountIn: '1000000001' }), /^Do not use this quote: .*over the 1000000000 you asked/)
  assert.match(first({}, { ...ASKED, amount_in: 1000000000 }), /^Quote /)
  assert.match(first({}, { ...ASKED, amount_in: exactNumber('18446744073709551615') }), /^Quote /, 'a number past 2^53')
  assert.match(first({}, { ...ASKED, slippage_bps: exactNumber('50.0') }), /^This quote was not compared with your request/)
})

test('base units become decimals with no digit lost', () => {
  assert.equal(decimal('18446744073709551615', 9), '18446744073.709551615')
  assert.equal(decimal('5', 6), '0.000005')
  assert.equal(decimal('1000', 0), '1000')
})

/** Four transactions of 26 December 2026, cut to their balances. Our own test wallet and the mints named here stand under their real address, every other address is made up. */
interface Fixture { slot: number; meta: Record<string, unknown>; transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } } }
test('a cursor means the request it is in, else the one that ended on its line, else the next below', () => {
  const { requests } = parseRequests(SAMPLE)
  /** The method for a cursor right behind this text, first found. */
  const after = (text: string): string | undefined => requests[requestAt(SAMPLE, SAMPLE.indexOf(text) + text.length)]?.method
  assert.equal(after(''), 'getSlot', 'at the top, where a new sample has it')
  assert.equal(after('{ "method": "getSlot" },'), 'getSlot')
  assert.equal(after('// 1 SOL to USDC'), 'quote')
  assert.equal(after('"usd": true\n    }\n  },'), 'quote')
  assert.equal(after('"usd": true\n    }\n  },\n'), 'prices')
  assert.equal(after('{ "method": "health" },\n\n '), 'slotSubscribe')
  assert.equal(after('// Carbon Stream'), undefined, 'below the last one')
  const typo = '[\n  { "metod": "getSlot" },\n  { "method": "getVersion" }\n]'
  assert.deepEqual([typo.indexOf('getSlot'), typo.indexOf(','), typo.indexOf(',') + 1, typo.indexOf('getVersion')].map((at) => requestAt(typo, at)), [-1, -1, -1, 0], 'an entry that is no request never runs its neighbour')
})
const transactions = (): Record<'closed' | 'payment' | 'failed' | 'swap', Fixture> => parseExact(readFileSync(new URL('./helpers/transactions.json', import.meta.url), 'utf8')) as never
const changed = (tx: unknown): string[] => inspected('5'.repeat(88), tx).slice(2)

test('an inspected USDC payment says who gave and who got', () => {
  assert.deepEqual(changed(transactions().payment), ['USDC  -9.8  from PaaX9dBtf85yryr85VvMMTzRADGPvRMfQCPh4AGD4Qj6', 'USDC  +9.8  to PadpGDxF7LtRwLiKi7en3gLSjfdj1dAtGuF43Mfw3nR7'])
})
test('an inspected swap starts with what its signer gave and got, and counts what it leaves out', () => {
  const lines = changed(transactions().swap)
  assert.equal(lines.length, 7)
  // 100018536 lamports less, 8536 of them the fee
  assert.match(lines[0]!, /^SOL +-0\.10001 +from SaaE5t9NGz7NBA2HkXZn121zg69PbVY35TK4sy1CABjy$/)
  assert.match(lines[1]!, /^Sbx\w+ +\+2817888\.867771 +to SaaE5t9NGz7NBA2HkXZn121zg69PbVY35TK4sy1CABjy$/)
  assert.equal(lines[6], 'and 8 more balances changed')
})
test('an inspected transaction that failed changed no balance apart from the fee', () => {
  assert.deepEqual(changed(transactions().failed), ["Nobody's SOL or token balance changed, apart from the fee"])
})
test('an account closed on the way: its coins and its rent are told as what the owner gave', () => {
  const lines = changed(transactions().closed).map((l) => l.replace(/ +/g, ' '))
  const [from, to, bonk] = ['CaaQLW9wYyYK1eMD3pRpM8KPZThMRkLMhTQPXwEzYbTW', 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa', 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263']
  assert.deepEqual(lines, [`${bonk} -2 from ${from}`, `SOL -0.000754475 from ${from}`, `${bonk} +2 to ${to}`, `SOL +0.000754475 to ${to}`])
})
test('wrapping SOL into an account of your own moves nothing, and an amount past 2^53 keeps every digit', () => {
  const token = (accountIndex: number, owner: string, mint: string, amount: string, decimals: number): unknown => ({ accountIndex, mint, owner, uiTokenAmount: { amount, decimals } })
  const tx = (pre: number[], post: number[], preTokenBalances: unknown[], postTokenBalances: unknown[]): unknown => ({ slot: 5, meta: { err: null, fee: 5000, preBalances: pre, postBalances: post, preTokenBalances, postTokenBalances }, transaction: { message: { accountKeys: ['A', 'B', 'C'].slice(0, pre.length).map((pubkey, i) => ({ pubkey, signer: i === 0 })) } } })
  assert.deepEqual(changed(tx([5_000_000_000, 0], [3_997_955_720, 1_002_039_280], [], [token(1, 'A', SOL, '1000000000', 9)])), ["Nobody's SOL or token balance changed, apart from the fee"])
  assert.deepEqual(changed(tx([5_000_000_000, 1_002_039_280], [6_002_034_280, 0], [token(1, 'A', SOL, '1000000000', 9)], [])), ["Nobody's SOL or token balance changed, apart from the fee"])
  // B pays 1 SOL out of its wrapped account into the wrapped account of C: told once for each
  assert.deepEqual(changed(tx([9000, 2_000_000_000, 500], [4000, 1_000_000_000, 1_000_000_500], [token(1, 'X', SOL, '2000000000', 9), token(2, 'Y', SOL, '500', 9)], [token(1, 'X', SOL, '1000000000', 9), token(2, 'Y', SOL, '1000000500', 9)])), ['SOL  -1  from X', 'SOL  +1  to Y'])
  assert.deepEqual(changed(tx([9000, 7], [4000, 7], [], [token(1, 'X', 'M', '18446744073709551615', 0)])), ['M  +18446744073709551615  to X'])
})
test('no line about balances when the answer lacks one', () => {
  for (const cut of [(t: Fixture) => delete t.meta['preTokenBalances'], (t: Fixture) => delete t.meta['postBalances'], (t: Fixture) => delete t.meta['fee'], (t: Fixture) => (t.meta['preBalances'] as unknown[]).pop(), (t: Fixture) => delete (t.meta['postTokenBalances'] as { owner?: string }[])[0]!.owner]) {
    const { payment } = transactions()
    cut(payment)
    assert.deepEqual(changed(payment), [])
  }
})
test('a live view counts one message as one', () => {
  const view = (messages: number): never => ({ method: 'slotSubscribe', state: 'open', messages, bytes: 139, credits: 2, latest: [] }) as never
  assert.match(liveText(view(1)), /\n\/\/ 1 message, 139 bytes/)
  assert.match(liveText(view(2)), /\n\/\/ 2 messages, /)
})
test('an inspected address says what it is, also when nothing is there', () => {
  assert.match(inspected(SOL, parseExact(ACCOUNT_INFO)).join('\n'), /0\.00114144 SOL, owned by 1{32}/)
  assert.match(inspected(SOL, { context: {}, value: null })[0]!, /No account at/)
  assert.match(inspected('5'.repeat(88), null)[0]!, /^No transaction 5{88} found: it is too old for this service, not final yet, or it never landed\.$/)
  assert.match(inspected('5'.repeat(88), { slot: 5, meta: { err: { InstructionError: [0, 'x'] }, fee: 5000 } })[1]!, /Slot 5, failed, fee 0\.000005 SOL/)
})

test('text from the chain cannot leave the comment lines, and a stored key is never shown', () => {
  redactor.add(SERVICE)
  const text = answer(['Token a\n{"x":1}'], { memo: SERVICE })
  assert.equal(text.split('\n')[0], '// Token a {"x":1}')
  assert.ok(!text.includes(SERVICE))
})

test('a key is checked before it is kept', async () => {
  assert.deepEqual(await checkKey('service', SERVICE), { store: true, text: 'Service key saved.', actions: [] })
  const noModule = await checkKey('service', NO_MODULE)
  assert.equal(noModule.store, true)
  assert.match(noModule.text, /saved\. Quoting needs the free Quote module/)
  assert.equal((await checkKey('service', UNKNOWN)).store, false)
  assert.equal((await checkKey('account', ACCOUNT)).store, true)
  const full = await checkKey('account', FULL_ACCOUNT)
  assert.equal(full.store, false)
  assert.match(full.text, /can change your account/)
})

test('a 429 that is not the plan\'s rate says what the service said', () => {
  for (const [reason, message] of [['CREDITS_PENDING', 'credits for this account are still loading on this node'], ['LOAD_SHED', 'overloaded'], ['CHOT_INDEX_UNAVAILABLE', 'scan index temporarily unavailable']] as const) {
    const said = explain(new CarbiumError({ kind: 'rate_limit', httpStatus: 429, reason, retryAfterMs: 1000, message }), 'getSlot')
    assert.ok(said.text.includes(message) && said.text.includes('Wait 1 s'), said.text)
    assert.doesNotMatch(said.text, /your plan/)
    assert.deepEqual(said.actions, [])
  }
  for (const reason of ['FREE_SUBNET_LIMITED', 'FREE_TIER_BUSY']) assert.deepEqual(explain(new CarbiumError({ kind: 'rate_limit', httpStatus: 429, reason, message: 'x' }), 'getSlot').actions, ['plans'])
})

test('a subscribe refused for no credits leads to billing', () => {
  assert.deepEqual(explain(new CarbiumError({ kind: 'node', code: -32002, reason: 'CREDITS_EXHAUSTED', message: 'credits exhausted' }), 'slotSubscribe').actions, ['plans'])
})

test('a missing scope is read from the reason, and leads to the page of the service keys', () => {
  const said = explain(new CarbiumError({ kind: 'auth', httpStatus: 401, code: -32001, reason: 'SCOPE_DAS_MISSING', message: 'reworded' }), 'getAsset')
  assert.match(said.text, /no das scope/)
  assert.deepEqual(said.actions, ['service-keys', 'keys'])
})

test('a service that cannot be reached is named', async () => {
  const down = globalThis.fetch
  globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'))
  try {
    const e = explain(new CarbiumError({ kind: 'transport', message: 'fetch failed' }), 'getSlot')
    assert.equal(e.text, 'services.carbium.sh could not be reached. Check your connection or proxy and run it again.')
    assert.equal((await checkKey('account', ACCOUNT)).text, 'Not saved. carbium.sh could not be reached. Check your connection or proxy and run it again.')
    assert.match(explain(new TypeError('fetch failed'), 'Search Docs').text, /^carbium\.sh could not be reached/)
  } finally {
    globalThis.fetch = down
  }
})

test('a real key refused for its address list says so, and is not called a bad copy', async () => {
  const said = await checkKey('service', LIMITED_IP)
  assert.equal(said.store, false)
  assert.match(said.text, /^Not saved: client ip address is not on this api key's allowlist/)
  assert.deepEqual(said.actions, ['service-keys'])
  const unknown = await checkKey('service', UNKNOWN)
  assert.match(unknown.text, /Copy the full key/)
  assert.deepEqual(unknown.actions, ['keys', 'service-keys'])
})

test('a transaction with no meta is not called failed', () => {
  assert.match(inspected('5'.repeat(88), { slot: 5, meta: null })[1]!, /^Slot 5, status and fee not given$/)
})
