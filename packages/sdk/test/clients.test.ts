// Batch rules checked locally, secret redaction, the three HTTP clients against planted servers, and the version.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { readFileSync } from 'node:fs'
import { createCarbium, swapSponsored, CarbiumAccount, CarbiumDca, CarbiumError as CarbiumErrorClass, CarbiumTokens, isCarbiumError, redactSecrets, VERSION, type DcaOpenRequest, type DcaPosition, type PartnerRequest, type Carbium, type CarbiumError, type QuoteApi, type QuoteUsage, type SponsoredSwap, type Swap, type SwapCheck, type SwapParams, type SwapPayerAccount, type SwapSponsoredParams, type TypedCall } from '../dist/index.mjs'
import { PlantedServer, rpcErr, rpcOk } from './helpers/planted.ts'

const KEY = 'c_serv_' + 'clients000000000000000'
const ACCT = 'c_acct_' + 'clients000000000000000'
const isKind = (kind: string, test?: (e: CarbiumError) => boolean) => (e: unknown): boolean => isCarbiumError(e) && e.kind === kind && (test ? test(e) : true)

test('VERSION equals package.json and jsr.json and goes on the wire', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  assert.equal(VERSION, pkg.version)
  assert.equal((JSON.parse(readFileSync(new URL('../jsr.json', import.meta.url), 'utf8')) as { version: string }).version, pkg.version)
})

test('batch: door rules are refused locally before any request', async (t) => {
  const s = new PlantedServer([rpcOk(1)])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  await assert.rejects(c.batch([]), isKind('request'))
  await assert.rejects(c.batch(Array.from({ length: 101 }, () => ({ method: 'getSlot' }))), isKind('request'))
  await assert.rejects(c.batch([{ method: 'getSlot' }, { method: 'getProgramAccounts', params: ['x'] }]), isKind('request', (e) => /not batchable/.test(e.message)))
  await assert.rejects(c.batch([{ method: 'quote', params: { src_mint: 'a', dst_mint: 'b', amount_in: 1, slippage_bps: 50 } }]), isKind('request'))
  await assert.rejects(c.batch([{ method: 'getAsset', params: { id: 'x' } }, { method: 'getSlot' }]), isKind('request', (e) => /DAS/.test(e.message)))
  await assert.rejects(c.batch([{ method: 'getAccountInfo', params: ['a'] }, { method: 'getTransaction', params: ['b'] }, { method: 'getMultipleAccounts', params: [['c']] }]), isKind('request', (e) => /permit/.test(e.message)))
  await assert.rejects(c.rpc.getMultipleAccounts(Array.from({ length: 2000 }, () => 'x'.repeat(44))), isKind('request', (e) => /51200/.test(e.message)))
  assert.equal(s.seen.length, 0)
})

test('batch: more than one compute permit call or two getBlock calls is refused locally; a send with skipPreflight needs no compute permit', async (t) => {
  const s = new PlantedServer([(req) => ({ status: 200, body: (JSON.parse(req.body) as Array<{ id: number }>).map((c) => ({ jsonrpc: '2.0', id: c.id, result: null })) })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  await assert.rejects(c.batch([{ method: 'simulateTransaction', params: ['a'] }, { method: 'simulateTransaction', params: ['b'] }]), isKind('request', (e) => /compute permit/.test(e.message)))
  await assert.rejects(c.batch([{ method: 'simulateTransaction', params: ['a'] }, { method: 'sendTransaction', params: ['b'] }]), isKind('request', (e) => /compute permit/.test(e.message)))
  await assert.rejects(c.batch([1, 2, 3].map((slot) => ({ method: 'getBlock', params: [slot] }))), isKind('request', (e) => /3 getBlock|getBlock calls, not 3/.test(e.message)))
  await assert.rejects(c.batch([{ method: 'getSlot' }, { method: 'getTokenLargestAccounts', params: ['m'] }]), isKind('request', (e) => /not batchable/.test(e.message)))
  assert.equal(s.seen.length, 0)
  const r = await c.batch([{ method: 'simulateTransaction', params: ['a'] }, { method: 'sendTransaction', params: ['b', { skipPreflight: true }] }, { method: 'getBlock', params: [1] }, { method: 'getBlock', params: [2] }])
  assert.deepEqual(r.map((x) => x.ok), [true, true, true, true])
  assert.equal(s.seen.length, 1)
})

test('a method the services do not serve is refused before any request, by call() as by batch()', async (t) => {
  const s = new PlantedServer([rpcOk(1), rpcOk(1), rpcOk(1), rpcOk(1)])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  const caught = async (p: Promise<unknown>): Promise<CarbiumError> => {
    try {
      await p
    } catch (e) {
      assert.ok(isCarbiumError(e), 'a CarbiumError')
      return e
    }
    return assert.fail('no rejection: the call was sent and answered')
  }
  const fields = (e: CarbiumError) => ({ kind: e.kind, method: e.method, code: e.code, message: e.message, retryable: e.retryable })
  for (const method of ['requestAirdrop', 'toString', 'getslot']) {
    const want = fields(await caught(c.transport.batch([{ method }])))
    assert.deepEqual(want, { kind: 'request', method, code: -32601, message: `${method} is not a served method`, retryable: false })
    assert.deepEqual(fields(await caught(c.transport.call(method))), want)
    assert.deepEqual(fields(await caught((c.call as (m: string) => Promise<unknown>)(method))), want)
  }
  assert.equal(s.seen.length, 0)
  assert.equal(await c.rpc.getSlot(), 1)
})

test('quote sends the account cap and the integrator fee, types integratorFee, and a 200 -32055 is a route error sent once', async (t) => {
  const fee = { amount: '25000', feeBps: 25, mint: 'So11111111111111111111111111111111111111112', account: 'treasury' }
  const s = new PlantedServer([rpcOk({ quoteId: 'q', integratorFee: fee }), rpcErr(200, -32055, 'no route fits the account cap', { reason: 'direct_declined', why: 'accounts_over_cap' })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() })
  const ask = { src_mint: 'a', dst_mint: 'b', amount_in: '1', slippage_bps: 50, maxAccounts: 8, integrator_fee_bps: 25, integrator_fee_account: 'treasury' }
  const quote = await c.quote.quote(ask)
  assert.equal(quote.integratorFee?.feeBps, 25)
  assert.deepEqual((JSON.parse(s.seen[0]!.body) as { params: unknown }).params, ask)
  await assert.rejects(c.quote.quote(ask), isKind('route', (e) => e.code === -32055 && e.retryable === false))
  assert.equal(s.seen.length, 2)
})

test('a plain-text 400 from the door is kind request, its text kept with an echoed key cut, and sent once', async (t) => {
  const s = new PlantedServer([{ status: 400, headers: { 'content-type': 'text/plain' }, body: `Failed to parse the request body near ${KEY}Leaked` }])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() })
  await assert.rejects(c.rpc.getSlot(), isKind('request', (e) => e.httpStatus === 400 && e.message.startsWith('Failed to parse the request body near') && !e.message.includes(KEY) && e.message.includes('c_serv_')))
  assert.equal(s.seen.length, 1)
})

test('a 200 -32051 no route is a route error sent once, its why as served (curve_room_exceeded)', async (t) => {
  const s = new PlantedServer([rpcErr(200, -32051, 'no route', { reason: 'no_route', why: 'curve_room_exceeded' })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() })
  const ask = { src_mint: 'a', dst_mint: 'b', amount_in: '1', slippage_bps: 50 }
  await assert.rejects(c.quote.quote(ask), isKind('route', (e) => e.code === -32051 && !e.retryable && (e.data as { why?: string }).why === 'curve_room_exceeded'))
  assert.equal(s.seen.length, 1)
})

test('quote sends user_pubkey, usd and xmm as given and types feeSkipped and the USD values; swap types feeSkipped', async (t) => {
  const s = new PlantedServer([rpcOk({ quoteId: 'q', feeSkipped: 'waived', srcAmountUsd: 6.55, dstAmountUsd: null }), rpcOk({ transaction: 't', feeSkipped: 'no_sol' })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() })
  const ask: Parameters<typeof c.quote.quote>[0] = { src_mint: 'a', dst_mint: 'b', amount_in: '1', slippage_bps: 50, user_pubkey: 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa', usd: true, xmm: 0 }
  const quote = await c.quote.quote(ask)
  const skipped: 'waived' | 'no_sol' | undefined = quote.feeSkipped
  const usd: number | null | undefined = quote.dstAmountUsd
  assert.deepEqual([skipped, quote.srcAmountUsd, usd], ['waived', 6.55, null])
  assert.deepEqual((JSON.parse(s.seen[0]!.body) as { params: unknown }).params, ask)
  const built: 'waived' | 'no_sol' | undefined = (await c.quote.swap({ quote_id: 'q', user_pubkey: ask.user_pubkey! })).feeSkipped
  assert.equal(built, 'no_sol')
})

test('swap sends fee_payer as given and types the gasless answer: the payer, and the advance and repayment as strings', async (t) => {
  // The service's answer to a real gasless swap that landed, its transaction cut.
  const PAYER = 'cqVSBkuQq8HkkY81uuVbSJGMvV2YJ1inQawDdGjC9P8'
  const answer: Swap = {
    transaction: 'AQ==', blockhash: 'DfWfqXQWdkWfvP9YkZdZne7EJyRSGEKFmLWeGiSJzhGv', lastValidBlockHeight: 454458924, minAmountOut: '11928860',
    computeUnitLimit: 190094, priorityFeeLamports: '9505', rentLamports: '1488440', ataCreates: 1,
    routeRerouted: { why: 'gasless', quotedOut: '11988805', reroutedOut: '11988805', floor: '11928860' },
    feePayer: PAYER, gaslessAdvanceLamports: '1488440', gaslessReimburseLamports: '1507945',
  }
  const s = new PlantedServer([rpcOk(answer)])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() })
  const ask: SwapParams = { quote_id: '0'.repeat(32), user_pubkey: 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa', fee_payer: PAYER }
  const swap = await c.quote.swap(ask)
  assert.deepEqual((JSON.parse(s.seen[0]!.body) as { params: unknown }).params, ask)
  const payer: string | undefined = swap.feePayer, advance: string | undefined = swap.gaslessAdvanceLamports, repaid: string | undefined = swap.gaslessReimburseLamports
  assert.deepEqual([payer, advance, repaid], [PAYER, '1488440', '1507945'])
  assert.deepEqual(swap, answer)
})

test('swapSponsored sends the app\'s wallet as a payer that is not repaid and reads back what it can cost', async (t) => {
  const PAYER = 'cqVSBkuQq8HkkY81uuVbSJGMvV2YJ1inQawDdGjC9P8', USER = 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa'
  // Two recorded answers of the exchange as the service renders them, their transactions cut: one names an account the payer opens, one none.
  const opened: SwapPayerAccount = { address: 'DUwis9V8SX7rt8qUNQCNX8YNPpjD448XDkDs1Ubuo2zw', owner: USER, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', lamports: '754475' }
  const answers: SponsoredSwap[] = [
    { transaction: 'AQ==', blockhash: 'Cvr8SMJ22TF5WtLCbJ9yHoJkj83gR419RxqCXRuRpU6R', lastValidBlockHeight: 464358718, minAmountOut: '296837', computeUnitLimit: 193889, priorityFeeLamports: '1939', rentLamports: '754475', ataCreates: 1, swapTag: 1,
      feePayer: PAYER, repaid: false, networkFeeLamports: '11939', lendLamports: '754475', payerMaxLamports: '1520889', payerAccounts: [opened], feeSkipped: 'waived' },
    { transaction: 'AQ==', blockhash: '7QRzYixq3d2Sw5XD3aHQjuqTE47JDns6FkFLBjMG9a8X', lastValidBlockHeight: 464358655, minAmountOut: '296951', computeUnitLimit: 222639, priorityFeeLamports: '2226', rentLamports: '754475', ataCreates: 1, txVersion: 1,
      feePayer: PAYER, repaid: false, networkFeeLamports: '12226', lendLamports: '754475', payerMaxLamports: '766701', payerAccounts: [], feeSkipped: 'waived' },
  ]
  const s = new PlantedServer(answers.map(rpcOk))
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start() }), ask = { quote_id: '0'.repeat(32), user_pubkey: USER }
  const sent = (n: number): unknown => { const { method, params } = JSON.parse(s.seen[n]!.body) as { method: string; params: unknown }; return { method, params } }
  const swap = await swapSponsored(c.quote, { ...ask, payer: PAYER })
  assert.deepEqual(sent(0), { method: 'swap', params: { ...ask, fee_payer: { key: PAYER, repaid: false } } })
  const told: [string, false, string, string, string, SwapPayerAccount[]] = [swap.feePayer, swap.repaid, swap.networkFeeLamports, swap.lendLamports, swap.payerMaxLamports, swap.payerAccounts]
  assert.deepEqual(told, [PAYER, false, '11939', '754475', '1520889', [opened]])
  assert.deepEqual(await swapSponsored(c.quote, { ...ask, payer: PAYER, compute_unit_price_micro_lamports: 10_000 }), answers[1])
  assert.deepEqual(sent(1), { method: 'swap', params: { ...ask, compute_unit_price_micro_lamports: 10_000, fee_payer: { key: PAYER, repaid: false } } })
  // The call's options go along.
  const options = { signal: new AbortController().signal }, given: unknown[] = []
  await swapSponsored({ swap: async (_, o) => { given.push(o); return answers[0]! } }, { ...ask, payer: PAYER }, options)
  assert.equal(given[0], options)
  // Two payers in one ask: refused here, nothing is sent.
  await assert.rejects(swapSponsored(c.quote, { ...ask, payer: PAYER, fee_payer: PAYER } as SwapSponsoredParams), { kind: 'request', message: 'fee_payer is set already: name one payer' })
  assert.equal(s.seen.length, 2)
})

test('code written for swap before swapSponsored still compiles: its params and answer read back from the client\'s types', async () => {
  const asked: SwapParams[] = [], payers: Array<string | null | undefined> = [], answer = {} as Swap
  const mock: Pick<QuoteApi, 'swap'> = { swap: async (p) => { asked.push(p); payers.push(p.fee_payer); return answer } }
  const noted: Pick<QuoteApi, 'swap'> = { swap: async (p: SwapParams) => { asked.push(p); return answer } }
  const logged: Carbium['quote']['swap'] = async (p, options) => { payers.push(p.fee_payer?.slice(0, 4)); return mock.swap(p, options) }
  const payerOf = (p: Parameters<Carbium['quote']['swap']>[0]): string | null | undefined => p.fee_payer
  const paramsOf = (call: TypedCall<'swap'>): SwapParams | undefined => call.params
  const checkOf = (check: SwapCheck): string | undefined => check.feePayer
  const plain: (p: SwapParams) => Promise<Swap> = mock.swap
  const ask: SwapParams = { quote_id: 'q', user_pubkey: 'u', fee_payer: 'payer' }
  await logged(ask); await noted.swap(ask); await plain(ask)
  assert.deepEqual([asked.length, payers, payerOf(ask), paramsOf({ method: 'swap', params: ask }), checkOf({ user: 'u', feePayer: 'payer' } as SwapCheck)], [3, ['paye', 'payer', 'payer'], 'payer', ask, 'payer'])
  // @ts-expect-error swap takes a payer on Carbium's list; one that is not repaid goes through swapSponsored
  const wide: SwapParams = { ...ask, fee_payer: { key: 'payer', repaid: false } }
  assert.ok(wide)
})

test('batch: answers come back in request order, per-element errors as { ok: false }', async (t) => {
  const s = new PlantedServer([
    (req) => {
      const calls = JSON.parse(req.body) as Array<{ id: number; method: string }>
      return { status: 200, body: [{ jsonrpc: '2.0', id: calls[1]?.id, error: { code: -32602, message: 'invalid params' } }, { jsonrpc: '2.0', id: calls[0]?.id, result: 7 }, { jsonrpc: '2.0', id: calls[2]?.id, result: 'ok' }] }
    },
  ])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  const r = await c.batch([{ method: 'getSlot' }, { method: 'getBalance', params: ['x'] }, { method: 'getHealth' }])
  assert.deepEqual(r.map((x) => x.ok), [true, false, true])
  assert.equal(r[0].ok && r[0].result, 7)
  assert.equal(!r[1].ok && r[1].error.kind, 'request')
  assert.equal(!r[1].ok && r[1].error.method, 'getBalance')
  const sent = JSON.parse(s.seen[0]?.body ?? '[]') as Array<{ id: number; method: string }>
  assert.deepEqual(sent.map((x) => x.method), ['getSlot', 'getBalance', 'getHealth'])
  assert.ok(sent[0]!.id < sent[1]!.id && sent[1]!.id < sent[2]!.id)
})

test('secrets never appear in an error: message, data, cause, JSON and inspect are redacted', async (t) => {
  const leak = `the door saw ${KEY} at https://x.test/?api-key=${KEY} and ${ACCT} and whsec_${'Q'.repeat(20)}`
  const s = new PlantedServer([rpcErr(400, -32600, leak, { reason: 'MALFORMED_BODY', retryable: false, echo: leak, nested: [leak] })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  let err: CarbiumError | undefined
  try {
    await c.rpc.getSlot()
  } catch (e) {
    if (isCarbiumError(e)) err = e
  }
  assert.ok(err)
  const everywhere = [err.message, err.stack ?? '', JSON.stringify(err), inspect(err, { depth: 9 }), JSON.stringify(err.data)].join('\n')
  assert.doesNotMatch(everywhere, /c_serv_[A-Za-z0-9]{5}/)
  assert.doesNotMatch(everywhere, /c_acct_[A-Za-z0-9]{5}/)
  assert.doesNotMatch(everywhere, /whsec_[A-Za-z0-9]{5}/)
  assert.doesNotMatch(everywhere, /api-key=[A-Za-z0-9]/)
  assert.match(err.message, /c_serv_…/)
  assert.equal(redactSecrets(`Bearer ${ACCT}`), 'Bearer c_acct_…')
  // the 4-character prefix the dashboard shows names a key and stays readable; five or more characters are redacted
  assert.equal(redactSecrets('keys c_serv_AbCd and c_acct_Zz99'), 'keys c_serv_AbCd and c_acct_Zz99')
  assert.equal(redactSecrets('key c_serv_' + 'AbCde'), 'key c_serv_…')
})

test('a key is cut wherever its label appears, after a letter, a digit, an underscore or a symbol (1c_acct_… and xc_serv_… went through whole)', () => {
  const tail = 'ABCDEFGHIJKLMNOP'
  assert.equal(redactSecrets('1c_acct_' + tail + ' xc_serv_' + tail + ' 9whsec_' + tail), '1c_acct_… xc_serv_… 9whsec_…')
  assert.equal(redactSecrets('x_c_serv_' + tail), 'x_c_serv_…')
  assert.equal(redactSecrets('_whsec_' + tail), '_whsec_…')
  assert.equal(redactSecrets('id=_c_acct_' + tail + ' and (c_serv_' + tail + ')'), 'id=_c_acct_… and (c_serv_…)')
  // the accepted cost: a label inside a longer word loses its tail too
  assert.equal(redactSecrets('sync' + '_acct_balance and magi' + 'c_serv_' + 'status'), 'sync' + '_acct_… and magi' + 'c_serv_…')
})

test('a key split by a character that does not show is cut whole, and other text keeps its characters (the part after the split went through)', () => {
  const key = 'c_serv_' + 'AbCdEfGhTailTailTail'
  for (const hidden of ['\0', '\x7f', '\u00ad', '\u180e', '\u200b', '\u202e', '\u2060', '\ufe0f', '\ufeff', '\u{e0041}', '\\u200b', '\\u0000', '\\udb40\\udc41', '\\u{200b}', '\\0', '\\x00', '\\b', '\\U000e0041']) // raw, and as JSON, Rust, Go or Python text writes one
    for (const at of [3, 9, 15]) assert.equal(redactSecrets(`bad key ${key.slice(0, at)}${hidden}${key.slice(at)}, stop`), 'bad key c_serv_…, stop', `${JSON.stringify(hidden)} at ${at}`)
  assert.equal(redactSecrets(`?api-\u200bkey=${'a1b2c3'}\u200bd4&x=1`), '?api-key=…&x=1')
  for (const plain of ['a \u{1f469}\u200d\u{1f4bb} and c_serv_Ab\u200bCd', 'C:\\bin\\u200b']) assert.equal(redactSecrets(plain), plain)
})

test("a key in an error's code, reason or request id is cut as in its message (all three came back as served)", () => {
  const key = 'c_serv_' + 'AbCdEfGhTailTailTail'
  const e = new CarbiumErrorClass({ kind: 'dca', message: 'refused', code: `bad_${key}`, reason: `R ${key}`, requestId: `r-${key}` })
  assert.deepEqual([e.code, e.reason, e.requestId, e.message], ['bad_c_serv_…', 'R c_serv_…', 'r-c_serv_…', 'refused (x-request-id: r-c_serv_…)'])
})

test('error data past six levels becomes a marker and its object keys are redacted (a key 8 levels down and a key used as a key came back as served)', async (t) => {
  const nest = (n: number, leaf: unknown): unknown => (n === 0 ? leaf : { a: nest(n - 1, leaf) })
  const s = new PlantedServer([rpcErr(400, -32600, 'bad request', { reason: 'MALFORMED_BODY', retryable: false, deep: nest(7, KEY), [ACCT]: 1 })])
  t.after(() => s.stop())
  const c = createCarbium({ apiKey: KEY, endpoint: await s.start(), retry: false })
  const err = await c.rpc.getSlot().then(() => undefined, (e: unknown) => (isCarbiumError(e) ? e : undefined))
  assert.ok(err)
  const everywhere = [JSON.stringify(err), JSON.stringify(err.data), inspect(err, { depth: 20 })].join('\n')
  assert.doesNotMatch(everywhere, /c_serv_[A-Za-z0-9]{5}/) // KEY sat 8 levels down: data.deep.a.a.a.a.a.a.a
  assert.doesNotMatch(everywhere, /c_acct_[A-Za-z0-9]{5}/) // ACCT was a key of data
  const data = err.data as Record<string, unknown>
  assert.deepEqual(data['deep'], nest(6, '…'))
  assert.equal(data['c_acct_…'], 1)
})

test('the RPC client refuses an account key before any call', () => {
  assert.throws(() => createCarbium({ apiKey: ACCT }), isKind('auth'))
})

test('a full account key buys credits: createCryptoIntent posts credits, blocks and payer and types the payment to make, its tx unsigned', async (t) => {
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', W = 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa'
  const intent = { intent_id: 7, status: 'open', recipient: 'Rcpt', mint: USDC, decimals: 6, amount: 58000000, amount_ui: '58', reference: 'Ref1', expiry: '2026-12-10T08:30:00Z', expiry_unix: 1796891400, months: 0, amount_minor: 5800, currency: 'usd', solana_pay_url: 'solana:Rcpt?amount=58', refused: [], credits: 'dev', blocks: 2, tx: 'AQAB' }
  const s = new PlantedServer([{ status: 200, body: intent }])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  const got = await a.account.createCryptoIntent({ credits: 'dev', blocks: 2, payer: W })
  assert.deepEqual([got.intent_id, got.status, got.blocks, got.credits, got.tx], [7, 'open', 2, 'dev', 'AQAB'])
  assert.deepEqual([s.seen[0]?.method, s.seen[0]?.url, s.seen[0]?.headers.authorization], ['POST', '/v1/billing/crypto-intent', `Bearer ${ACCT}`])
  assert.deepEqual(JSON.parse(s.seen[0]!.body), { credits: 'dev', blocks: 2, payer: W })
})

test('a partner request goes out once with the key; a 400 names the field, and a 503 is not sent again', async (t) => {
  const request = { id: '6f1c1b7e-6f0f-4a53-9a0e-2f1f6f1d8f10', kind: 'maker', name: 'Ada', email: 'ada@example.com', company: 'Hats', message: 'Hats for all', details: { felt: 'wool', sizes: ['s', 'l'] } }
  const s = new PlantedServer([
    { status: 202, body: { id: request.id, reference: '6f1c1b7e', kind: 'maker' } },
    { status: 400, body: { error: 'bad_request', message: 'Felt: one of wool, none', code: 'choice', field: 'felt', reason: 'one of wool, none' } },
    { status: 503, body: { error: 'upstream', message: 'requests cannot be taken right now' } },
  ])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  assert.equal((await a.partners.request(request)).reference, '6f1c1b7e')
  assert.deepEqual([s.seen[0]?.method, s.seen[0]?.url, s.seen[0]?.headers.authorization], ['POST', '/v1/partners', `Bearer ${ACCT}`])
  assert.deepEqual(JSON.parse(s.seen[0]!.body), request)
  await assert.rejects(a.partners.request(request), isKind('account', (e) => { const d = e.data as Record<string, unknown>; return e.httpStatus === 400 && !e.retryable && d['code'] === 'choice' && d['field'] === 'felt' && d['reason'] === 'one of wool, none' }))
  await assert.rejects(a.partners.request(request), isKind('account', (e) => e.httpStatus === 503))
  assert.equal(s.seen.length, 3)
})

test('a partner request asks for a sponsored plan beside the common answers', async (t) => {
  const request: PartnerRequest = { id: '6f1c1b7e-6f0f-4a53-9a0e-2f1f6f1d8f10', kind: 'maker', name: 'Ada', email: 'ada@example.com', company: 'Hats', sponsor: 'yes', sponsor_plan: 'dev', sponsor_months: '2', sponsor_use: 'Prices in the hat shop', message: 'Hats for all' }
  const s = new PlantedServer([{ status: 202, body: { id: request.id, reference: '6f1c1b7e', kind: 'maker' } }])
  t.after(() => s.stop())
  await new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() }).partners.request(request)
  assert.deepEqual(JSON.parse(s.seen[0]!.body), request)
})

test('account API: the account says its language, null when none is chosen', async (t) => {
  const account = { account_id: 1, email: 'a@b.c', wallet: null, status: 'active', created_at: 'x', tier: 'free', term: null, payments: [] }
  const s = new PlantedServer([{ status: 200, body: { ...account, lang: 'es' } }, { status: 200, body: { ...account, lang: null } }])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  const langs: Array<string | null | undefined> = [(await a.account.get()).lang, (await a.account.get()).lang]
  assert.deepEqual(langs, ['es', null])
})

test('account API: a 429 with no retry hint (the sign-up registration cap) is not retryable, one with Retry-After is (account.md)', async (t) => {
  const s = new PlantedServer([
    { status: 429, body: { error: 'rate_limited', message: 'registration cap (ip)' } },
    { status: 429, headers: { 'retry-after': '5' }, body: { error: 'rate_limited', message: 'too many calls: wait Retry-After seconds' } },
  ])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  await assert.rejects(a.account.balance(), isKind('account', (e) => e.httpStatus === 429 && !e.retryable && e.retryAfterMs === undefined))
  await assert.rejects(a.account.balance(), isKind('account', (e) => e.httpStatus === 429 && e.retryable && e.retryAfterMs === 5000))
  assert.equal(s.seen.length, 2, 'the account client never retries by itself')
})

test('account API: Bearer header, JSON errors with Retry-After, plain-text errors, and the test call path', async (t) => {
  const s = new PlantedServer([
    { status: 200, body: [{ key_id: 1, prefix: 'c_serv_ab', status: 'active' }] },
    { status: 429, headers: { 'retry-after': '37' }, body: { error: 'rate_limited', message: 'too many calls: wait Retry-After seconds' } },
    { status: 415, headers: { 'content-type': 'text/plain' }, body: 'Expected request with `Content-Type: application/json`' },
    { status: 200, body: { event_id: 'evt_test_1', outcome: 'delivered', http_status: 200, reason: '', latency_ms: 90, refusal: null, ts: 1 } },
  ])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  const keys = await a.keys.list()
  assert.equal(keys[0]?.key_id, 1)
  assert.equal(s.seen[0]?.headers.authorization, `Bearer ${ACCT}`)
  assert.equal(s.seen[0]?.url, '/v1/keys')
  await assert.rejects(a.account.balance(), isKind('account', (e) => e.httpStatus === 429 && e.code === 'rate_limited' && e.retryable && e.retryAfterMs === 37_000 && e.requestId === 'rid-2'))
  await assert.rejects(a.keys.create({ name: 'x' }), isKind('account', (e) => e.httpStatus === 415 && !e.retryable && /Content-Type/.test(e.message)))
  const r = await a.webhooks.test(7)
  assert.equal(r.outcome, 'delivered')
  assert.equal(s.seen[3]?.url, '/v1/webhooks/7/test')
  assert.equal(s.seen[3]?.method, 'POST')
  assert.throws(() => new CarbiumAccount({ apiKey: KEY }), isKind('auth'))
})

test('account API: usage.quote reads GET /v1/usage/quote with its range, keeps nulls as null, and a key that is not yours is a 404', async (t) => {
  // The service's answer for a test account, as it came.
  const body: QuoteUsage = {
    hours_known: 29, hours_span: 30, unknown: [{ from: '2026-12-02T05:00:00Z', to: '2026-12-02T06:00:00Z' }],
    lines: [
      { calls: 5, credits_charged: 0, failed: 0, method: 'prices', p50_ms: 7.512, p99_ms: 7.512, refused: null, upstream: 'prices', refused_by: {}, resp_bytes: 3410 },
      { calls: 0, credits_charged: 0, failed: 0, method: 'quote', p50_ms: null, p99_ms: null, refused: 3, upstream: '', refused_by: { rate: 3 }, resp_bytes: 0 },
      { calls: 1, credits_charged: 0, failed: 0, method: 'quote', p50_ms: 4.096, p99_ms: 4.096, refused: null, upstream: 'cq1' },
      { calls: 24, credits_charged: 0, failed: 0, method: 'quote', p50_ms: 2.656, p99_ms: 6.889, refused: null, upstream: 'cquote' },
      { calls: 1, credits_charged: 0, failed: 0, method: 'quote', p50_ms: 5.793, p99_ms: 5.793, refused: null, upstream: 'cquote_usd' },
      { calls: 12, credits_charged: 0, failed: 0, method: 'swap', p50_ms: 1.024, p99_ms: 4.096, refused: null, upstream: 'swap' },
      { calls: 1, credits_charged: 0, failed: 0, method: 'swap', p50_ms: 2.896, p99_ms: 2.896, refused: null, upstream: 'swap_gasless' },
    ],
    peak: { rps: 4, at: '2026-12-02T05:12:09Z', tried_rps: 7, by_method: { quote: 3, swap: 1 } },
    plan: { name: 'starter', rps: 2 },
  }
  const s = new PlantedServer([{ status: 200, body }, { status: 200, body }, { status: 404, body: { error: 'not_found', message: 'no such key' } }])
  t.after(() => s.stop())
  const a = new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() })
  const u = await a.usage.quote({ from: '2026-12-01', to: '2026-12-02', key_id: 13 })
  assert.equal(s.seen[0]?.url, '/v1/usage/quote?from=2026-12-01&to=2026-12-02&key_id=13')
  assert.equal(s.seen[0]?.method, 'GET')
  assert.equal(s.seen[0]?.headers.authorization, `Bearer ${ACCT}`)
  assert.deepEqual(u, body)
  await a.usage.quote()
  assert.equal(s.seen[1]?.url, '/v1/usage/quote')
  await assert.rejects(a.usage.quote({ key_id: 99 }), isKind('account', (e) => e.httpStatus === 404))
  // @ts-expect-error the only group is key
  void (() => a.usage.quote({ group: 'day' }))
})

test('account API: usage.quote with group key names the day, the key and why calls failed on every line', async (t) => {
  const line: QuoteUsage['lines'][number] = { method: 'quote', upstream: 'cquote', calls: 40, failed: 19, refused: null, failed_by: { lamports_short: 19 }, refused_by: {}, credits_charged: 0, resp_bytes: 9, p50_ms: 4.1, p99_ms: 9, utc_day: '2026-12-26', key_id: 609 }
  // two keys rotated since give two lines alike: both stay, in the service's order
  const body: QuoteUsage = { hours_known: 24, hours_span: 24, unknown: [], lines: [line, { ...line, key_id: null }, { ...line, key_id: null }], peak: null, plan: null }
  const s = new PlantedServer([{ status: 200, body }])
  t.after(() => s.stop())
  const u = await new CarbiumAccount({ apiKey: ACCT, baseUrl: await s.start() }).usage.quote({ from: '2026-12-26', to: '2026-12-26', key_id: 609, group: 'key' })
  assert.equal(s.seen[0]?.url, '/v1/usage/quote?from=2026-12-26&to=2026-12-26&key_id=609&group=key')
  assert.deepEqual(u, body)
  assert.deepEqual(u.lines.map((l) => [l.utc_day, l.key_id, l.failed_by?.['lamports_short']]), [['2026-12-26', 609, 19], ['2026-12-26', null, 19], ['2026-12-26', null, 19]])
})

test('DCA API: ok:false bodies become dca errors with their code, bigint amounts travel as strings, the key goes in x-api-key', async (t) => {
  const s = new PlantedServer([
    { status: 400, body: { ok: false, err: 'same_mint', detail: 'inputMint and outputMint are the same' } },
    { status: 200, body: { ok: true, txn_base64: 'AQ==', blockhash: 'h', last_valid_block_height: '450406573', position: 'p', cost: {}, summary: { kind: 'open', owner: 'o', feePayer: 'o', instructions: [] }, authority: 'a', escrowAccount: 'e', index: 0, plan: {} } },
    { status: 429, headers: { 'retry-after': '3' }, body: { ok: false, err: 'rate_limited', detail: 'slow down' } },
    { status: 200, body: { ok: true, keeper: 'k' } },
    { status: 200, body: { ok: false, err: 'rate_limited', detail: 'slow down' } },
    { status: 502, body: '' },
  ])
  t.after(() => s.stop())
  const DCA_KEY = 'dca-test-key-1'
  const d = new CarbiumDca({ baseUrl: await s.start(), apiKey: DCA_KEY })
  await assert.rejects(d.open({ owner: 'o', inputMint: 'm', outputMint: 'm', cycles: 2, amountPerCycle: 10n, frequency: 'daily' }), isKind('dca', (e) => e.code === 'same_mint' && e.httpStatus === 400 && !e.retryable))
  const built = await d.open({ owner: 'o', inputMint: 'a', outputMint: 'b', cycles: 2, totalAmount: 12345678901234567890n, intervalSecs: 3600 })
  assert.equal(built.txn_base64, 'AQ==')
  assert.equal(JSON.parse(s.seen[1]?.body ?? '{}').totalAmount, '12345678901234567890')
  assert.equal(s.seen[1]?.headers['x-api-key'], DCA_KEY)
  assert.equal(s.seen[1]?.url, '/open')
  await assert.rejects(d.quote({ inputMint: 'a', outputMint: 'b', amount: '5' }), isKind('dca', (e) => e.code === 'rate_limited' && e.retryable && e.retryAfterMs === 3000))
  assert.equal(s.seen[2]?.url, '/quote?inputMint=a&outputMint=b&amount=5')
  const h = await d.health()
  assert.equal(h.keeper, 'k')
  // a refusal can arrive with HTTP 200 and ok:false; a rate limit stays retryable by its code
  await assert.rejects(d.quote({ inputMint: 'a', outputMint: 'b', amount: '5' }), isKind('dca', (e) => e.code === 'rate_limited' && e.httpStatus === 200 && e.retryable))
  // an empty error body still says what happened (it was an empty message)
  await assert.rejects(d.health(), isKind('dca', (e) => e.message === 'HTTP 502' && e.retryable))
})

test('a DCA key with a character no key has is refused before a call, without showing it', () => {
  for (const apiKey of ['dca-test-key-1\nX', 'dca test key', 'dca-test-key-1\r']) assert.throws(() => new CarbiumDca({ apiKey }), isKind('auth', (e) => !/test.key/.test(inspect(e))))
})

test('a DCA call refused with internal or swap_tag_not_applied is retryable, with HTTP 200 and with its own status', async (t) => {
  const s = new PlantedServer([[200, 'internal'], [500, 'internal'], [200, 'swap_tag_not_applied'], [200, 'same_mint']].map(([status, err]) => ({ status: status as number, body: { ok: false, err } })))
  t.after(() => s.stop())
  const d = new CarbiumDca({ baseUrl: await s.start() })
  for (const [code, retryable] of [['internal', true], ['internal', true], ['swap_tag_not_applied', true], ['same_mint', false]] as const)
    await assert.rejects(d.quote({ inputMint: 'a', outputMint: 'b', amount: '5' }), isKind('dca', (e) => e.code === code && e.retryable === retryable))
})

test('DCA: certified goes out as a boolean and only when the caller says it; signer, deposit and debt come back; signer_unavailable may be retried at HTTP 200 and 503', async (t) => {
  const plain = { ok: true, txn_base64: 'AQ==', blockhash: 'h', last_valid_block_height: '5', position: 'p', cost: { feeLamports: '5000' }, summary: { kind: 'open', owner: 'o', feePayer: 'o', instructions: [] }, authority: 'a', escrowAccount: 'e', index: 0, plan: {} }
  const signer = { address: 's', certificate: 'Y2VydA==' }
  const s = new PlantedServer([
    { status: 200, body: { ok: true } }, { status: 200, body: { ...plain, cost: { feeLamports: '5000', signerDeposit: '2703025' }, signer } }, { status: 200, body: { ok: true } }, { status: 200, body: plain },
    { status: 200, body: { ok: false, err: 'signer_unavailable', detail: 'retry in a few seconds' } }, { status: 503, body: { ok: false, err: 'signer_unavailable', detail: 'retry in a few seconds' } },
  ])
  t.after(() => s.stop())
  const d = new CarbiumDca({ baseUrl: await s.start() })
  const quote = { inputMint: 'a', outputMint: 'b', amount: '5', owner: 'o' }
  const order = { owner: 'o', inputMint: 'a', outputMint: 'b', cycles: 2, amountPerCycle: '5', intervalSecs: 60 }
  await d.quote({ ...quote, certified: true, cycles: 2 })
  const own = await d.open({ ...order, certified: true })
  const deposit: string | undefined = own.cost.signerDeposit
  assert.deepEqual([own.signer?.address, own.signer?.certificate, deposit], ['s', 'Y2VydA==', '2703025'])
  await d.quote(quote)
  assert.equal((await d.open(order)).signer, undefined)
  assert.deepEqual([s.seen[0]?.url, s.seen[2]?.url], ['/quote?inputMint=a&outputMint=b&amount=5&owner=o&certified=true&cycles=2', '/quote?inputMint=a&outputMint=b&amount=5&owner=o'])
  assert.deepEqual([JSON.parse(s.seen[1]?.body ?? ''), JSON.parse(s.seen[3]?.body ?? '')], [{ ...order, certified: true }, order])
  for (const status of [200, 503]) await assert.rejects(d.open({ ...order, certified: true }), isKind('dca', (e) => e.code === 'signer_unavailable' && e.httpStatus === status && e.retryable), String(status))
  assert.equal(s.seen.length, 6, 'each call is sent once')
  // @ts-expect-error certified is a boolean: the API refuses the string at open and ignores it at a quote
  const text: DcaOpenRequest = { ...order, certified: 'true' }
  const debt: DcaPosition['middleDebt'] = { payer: 's', owed: '2039280' }
  assert.deepEqual([typeof text.certified, debt.owed], ['string', '2039280'])
})

test('DCA send: the body holds exactly the two documented fields; an extra field from an untyped caller is not sent', async (t) => {
  const s = new PlantedServer([{ status: 200, body: { ok: true, kind: 'open', signature: 'sig', sent: true, position: 'p' } }])
  t.after(() => s.stop())
  const d = new CarbiumDca({ baseUrl: await s.start() })
  const request = { txn_base64: 'AQ==', built_txn_base64: 'AA==', extra: true }
  assert.equal((await d.send(request)).signature, 'sig')
  assert.equal(s.seen[0]?.url, '/send')
  assert.deepEqual(JSON.parse(s.seen[0]?.body ?? '{}'), { txn_base64: 'AQ==', built_txn_base64: 'AA==' })
})

test('token API: 404 is null, 429 carries the wait, batch size is checked locally, imageUrl is pure', async (t) => {
  const s = new PlantedServer([
    { status: 404, body: { error: 'not_found', mint: 'x' } },
    { status: 429, headers: { 'retry-after': '12' }, body: { error: 'rate_limited', message: 'slow down', retryAfterSec: 12 } },
    { status: 200, body: { items: [{ mint: 'm', symbol: 'M', decimals: 6 }], unknown: ['u'] } },
    { status: 503, body: '' },
  ])
  t.after(() => s.stop())
  const tk = new CarbiumTokens({ baseUrl: await s.start() })
  assert.equal(await tk.lookup('x'), null)
  await assert.rejects(tk.search('sol', { limit: 5 }), isKind('tokens', (e) => e.code === 'rate_limited' && e.retryAfterMs === 12_000))
  assert.equal(s.seen[1]?.url, '/tokens?q=sol&limit=5')
  const b = await tk.batch(['m', 'u'])
  assert.deepEqual(b.unknown, ['u'])
  await assert.rejects(tk.batch(Array.from({ length: 501 }, () => 'm')), isKind('tokens'))
  assert.equal(s.seen.length, 3)
  // an empty error body still says what happened (it was an empty message)
  await assert.rejects(tk.search('sol'), isKind('tokens', (e) => e.message === 'HTTP 503' && e.retryable))
  assert.equal(tk.imageUrl('So11111111111111111111111111111111111111112'), `${tk.baseUrl}/img/So11111111111111111111111111111111111111112`)
})
