// The checks before signing a swap. swapRefusals against twelve real unsigned swap answers (test/swaps.json: four version 0
// with router forms 1, 2 and 4, concentrated-liquidity and Whirlpool legs and an integrator fee, three version 1, two
// gasless builds behind a fee payer, one leg on xMM, venue 39, and two routes through Caracal, venue 41), the compact form 3 laid out
// as cqxp-pid compact.rs reads it (the service has not served one), and copies with one thing changed, each refused for
// its own reason; swapBalanceRefusals through a client against scripted simulation answers. Last, swaps whose fee payer is not
// repaid: six that landed and two as served (test/sponsored.json), and the builds of swaps.json laid out that way.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { getAddressDecoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder } from '@solana/kit'
import { createCarbium, quoteRefusals, swapBalanceRefusals, swapRefusals, type Quote, type SwapCheck } from '../dist/index.mjs'
import { PlantedServer, rpcOk } from './helpers/planted.ts'

interface Fixture { name: string; user: string; feePayer?: string; quote: Quote; transaction: string }
const { swaps } = JSON.parse(readFileSync(new URL('swaps.json', import.meta.url), 'utf8')) as { swaps: Fixture[] }
const [meteora, clmm, pancake, integrated, v1sol, v1usdc, , gasless] = swaps as [Fixture, Fixture, Fixture, Fixture, Fixture, Fixture, Fixture, Fixture]
const xmm = swaps.find((f) => f.name.includes('one leg on xMM'))!
const SYSTEM = '11111111111111111111111111111111', TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', BUDGET = 'ComputeBudget111111111111111111111111111111'
const ATTACKER = getAddressDecoder().decode(new Uint8Array(32).fill(9)), FEE_PAYER = getAddressDecoder().decode(new Uint8Array(32).fill(7))
const ROUTER = 'cqXpiki8fwAWY72xtzqPLmstzf3MZ4kjJBhRatZrWMs'
const integrator = { account: integrated.quote.integratorFee!.account, bps: integrated.quote.integratorFee!.feeBps }
const check = (f: Fixture, extra: Partial<SwapCheck> = {}, asked = f === integrated): SwapCheck =>
  ({ user: f.user, quote: f.quote, ...(f.feePayer ? { feePayer: f.feePayer } : {}), ...(asked ? { integrator } : {}), ...extra })

// A compiled message as kit reads it, to change one thing and write it back. A version 1 message keeps its instructions as
// headers and payloads; open joins them into one list as version 0 has it, and close splits them again.
interface Ix { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }
interface Msg { version: 0 | 1 | 'legacy'; header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number }; staticAccounts: string[]; instructions: Ix[]; addressTableLookups?: unknown[]; configMask?: number; configValues?: Array<{ value: number | bigint }> }
interface V1 { instructionHeaders: Array<{ programAccountIndex: number }>; instructionPayloads: Array<{ instructionAccountIndices: number[]; instructionData: Uint8Array }> }
function open(f: Fixture): Msg {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(f.transaction))
  const m = structuredClone(getCompiledTransactionMessageDecoder().decode(t.messageBytes)) as unknown as Msg & V1
  if (m.version === 1) m.instructions = m.instructionHeaders.map((h, i) => ({ programAddressIndex: h.programAccountIndex, accountIndices: m.instructionPayloads[i]!.instructionAccountIndices, data: m.instructionPayloads[i]!.instructionData }))
  for (const ix of m.instructions) if (ix.data) ix.data = Uint8Array.from(ix.data)
  return m
}
function close(m: Msg, extra: number[] = []): string {
  const signatures = new Array(64 * m.header.numSignerAccounts).fill(0), ixs = m.instructions
  if (m.version !== 1) return Buffer.from([m.header.numSignerAccounts, ...signatures, ...getCompiledTransactionMessageEncoder().encode(m as never), ...extra]).toString('base64')
  const msg = getCompiledTransactionMessageEncoder().encode({
    ...m,
    numInstructions: ixs.length,
    numStaticAccounts: m.staticAccounts.length,
    instructionHeaders: ixs.map((ix) => ({ programAccountIndex: ix.programAddressIndex, numInstructionAccounts: ix.accountIndices?.length ?? 0, numInstructionDataBytes: ix.data?.length ?? 0 })),
    instructionPayloads: ixs.map((ix) => ({ instructionAccountIndices: ix.accountIndices ?? [], instructionData: ix.data ?? new Uint8Array() })),
  } as never)
  return Buffer.from([...msg, ...signatures, ...extra]).toString('base64')
}
/** A read-only static key at the end; every index past the old static keys (a looked-up account) moves up one. */
function addKey(m: Msg, key: string): number {
  const at = m.staticAccounts.length
  m.staticAccounts.push(key)
  m.header.numReadonlyNonSignerAccounts++
  for (const ix of m.instructions) {
    if (ix.programAddressIndex >= at) ix.programAddressIndex++
    ix.accountIndices = (ix.accountIndices ?? []).map((i) => (i >= at ? i + 1 : i))
  }
  return at
}
const routerIx = (m: Msg): Ix => m.instructions.find((ix) => m.staticAccounts[ix.programAddressIndex] === ROUTER)!
const router = (m: Msg): Uint8Array => routerIx(m).data!
const le = (d: Uint8Array, at: number, v: bigint, bytes: number): void => {
  for (let i = 0; i < bytes; i++) d[at + i] = Number((v >> BigInt(8 * i)) & 255n)
}
const read = (d: Uint8Array, at: number, bytes: number): bigint => [...d.subarray(at, at + bytes)].reduceRight((v, b) => (v << 8n) | BigInt(b), 0n)
const creates = (m: Msg): Ix[] => m.instructions.filter((i) => i.data?.length === 1)
/** A System transfer, as a gasless build lays its advance (fee payer to wallet) and its repayment (wallet to fee payer). */
function transfer(m: Msg, from: number, to: number, lamports: bigint): Ix {
  const data = Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  le(data, 4, lamports, 8)
  return { programAddressIndex: m.staticAccounts.includes(SYSTEM) ? m.staticAccounts.indexOf(SYSTEM) : addKey(m, SYSTEM), accountIndices: [from, to], data }
}
/** A writable signer in front of the others, key 0 (a gasless build's fee payer); every account index moves up one. */
function addSigner(m: Msg, key: string): void {
  m.staticAccounts.unshift(key)
  m.header.numSignerAccounts++
  for (const ix of m.instructions) {
    ix.programAddressIndex++
    ix.accountIndices = (ix.accountIndices ?? []).map((i) => i + 1)
  }
}
const lamports = (ix: Ix): bigint => read(ix.data!, 4, 8)
/** The router instruction rewritten in compact form 3: [3][flags][input][quoted out][slippage][legs], then the bytes given. */
function compact(m: Msg, flags: number, legs: number, bytes: number[]): void {
  const d = router(m), c = new Uint8Array(21 + bytes.length)
  c.set([0x03, flags])
  c.set(d.subarray(1, 19), 2) // input, quoted out and slippage, verbatim
  c[20] = legs
  c.set(bytes, 21)
  routerIx(m).data = c
}

test('each real swap the service builds passes, version 0 and 1, its integrator fee included when asked', () => {
  for (const f of swaps) assert.deepEqual(swapRefusals(f.transaction, check(f)), [], f.name)
})

test('a quote is held to what was asked: a lowered minimum, more input or another pair is refused (each passed, as the transaction was compared with the quote alone)', () => {
  // Live answers of 24 Dec 2026: the fee off the input and off the output, an integrator fee, 0 and 43.21% of slippage.
  for (const [bps, srcAmountIn, destAmountOut, minAmountOut] of [[50, '10000000', '604487', '601464'], [333, '1234567', '20402194', '19722801'], [333, '7777777', '7175995', '6937033'], [0, '999999', '1000392', '1000392'], [4321, '123456789', '19908', '11305'],
    // By the guide's formulas, two fees off the output rounded apart: 3 units, the most there can be.
    [100, '1', '504778', '499727'], [1, '1', '9993', '9989'], [1, '1', '9262868919', '9261942629']] as const) {
    const asked = { src_mint: 'a', dst_mint: 'b', amount_in: srcAmountIn, slippage_bps: bps }
    const quote = { srcAmountIn, destAmountOut, minAmountOut, inputMint: 'a', outputMint: 'b' }
    assert.deepEqual(quoteRefusals(quote, asked), [], `${bps} bps`)
    assert.deepEqual(quoteRefusals({ ...quote, minAmountOut: '1' }, asked), [`a minimum of 1, under the ${bps} bps of slippage you asked`])
  }
  const asked = { src_mint: 'a', dst_mint: 'b', amount_in: 1000, slippage_bps: 50 }
  const quote = { srcAmountIn: '1000', destAmountOut: '1000000', minAmountOut: '995000', inputMint: 'a', outputMint: 'b' }
  assert.deepEqual(quoteRefusals({ ...quote, minAmountOut: '994997' }, asked), [], 'the rounding of the service')
  assert.equal(quoteRefusals({ ...quote, minAmountOut: '994996' }, asked).length, 1)
  assert.deepEqual(quoteRefusals({ ...quote, srcAmountIn: '1001' }, asked), ['a quote that takes 1001, over the 1000 you asked'])
  assert.deepEqual(quoteRefusals({ ...quote, srcAmountIn: '900' }, asked), [], 'a partial fill takes less')
  assert.deepEqual(quoteRefusals({ ...quote, inputMint: 'x' }, asked), ['a quote of x to b, not the pair you asked for'])
  assert.deepEqual(quoteRefusals({ ...quote, outputMint: 'x' }, asked), ['a quote of a to x, not the pair you asked for'])
})

test('a swap through Caracal is not refused: router venues 40 to 60 have no leg fields, 61 is refused', () => {
  const at = (venue: number, field: number[] = []): string[] => {
    const m = open(xmm), d = router(m)
    assert.equal(d[23], 39)
    routerIx(m).data = Uint8Array.from([...d.slice(0, 23), venue, ...field, ...d.slice(24)])
    return swapRefusals(close(m), check(xmm))
  }
  const compactAt = (venue: number): string[] => {
    const m = open(xmm)
    compact(m, 0b101, 1, [venue])
    return swapRefusals(close(m), check(xmm))
  }
  for (let venue = 40; venue <= 60; venue++) {
    assert.deepEqual(at(venue), [], `venue ${venue}`)
    assert.deepEqual(compactAt(venue), [], `venue ${venue}, compact`)
    assert.notDeepEqual(at(venue, [0]), [], `venue ${venue} with a field byte`)
  }
  for (const why of [at(61), compactAt(61)]) assert.ok(why.some((w) => w.includes('a leg on a venue this check does not know (61)')))
})

test('router venues 0 to 61: the ones the router has no accounts for are refused, every other passes with its leg fields', () => {
  const zeros = (n: number): number[] => new Array<number>(n).fill(0)
  const clmmLeg = [1, ...zeros(24)] // exact input, no price limit
  const FIELDS: Record<number, number[]> = { 3: clmmLeg, 4: clmmLeg, 24: clmmLeg, 25: clmmLeg, 10: zeros(27), 32: zeros(27), 15: zeros(2), 17: zeros(3), 18: zeros(2), 19: zeros(3), 20: zeros(2), 21: zeros(2), 22: zeros(2), 23: zeros(2), 26: zeros(1), 27: zeros(2), 34: zeros(2), 35: zeros(1), 38: zeros(1) }
  const refused = (lay: (m: Msg, venue: number) => void): number[] => Array.from({ length: 62 }, (_, venue) => venue).filter((venue) => {
    const m = open(xmm)
    lay(m, venue)
    const why = swapRefusals(close(m), check(xmm))
    if (why.length) assert.deepEqual(why, [`a leg on a venue this check does not know (${venue})`])
    return why.length > 0
  })
  const none = [1, 15, 16, 18, 21, 22, 23, 26, 61]
  assert.deepEqual(refused((m, venue) => { const d = router(m); routerIx(m).data = Uint8Array.from([...d.slice(0, 23), venue, ...(FIELDS[venue] ?? []), ...d.slice(24)]) }), none)
  // The compact form has no room for the fields of 17, 19, 20, 27, 34 and 35.
  assert.deepEqual(refused((m, venue) => compact(m, 0b101, 1, [venue, ...([10, 32, 38].includes(venue) ? [0] : [])])), [...none, 17, 19, 20, 27, 34, 35].sort((a, b) => a - b))
})

// Venues 49 to 60: the leg's account count, with the venue's program last, and where it holds the account it spends, the account
// it pays and the signer.
const VENUES: Array<[venue: number, accounts: number, input: number, output: number, signer: number]> = [
  [49, 15, 6, 7, 8], [50, 18, 6, 7, 8], [51, 18, 7, 6, 8], [52, 18, 6, 7, 8], [53, 18, 7, 6, 8], [54, 11, 3, 6, 2], [55, 12, 4, 7, 2], [56, 15, 3, 6, 2], [57, 12, 6, 7, 5], [58, 13, 1, 2, 0], [59, 18, 2, 3, 1], [60, 16, 11, 12, 0],
]

for (const [venue, accounts, inAt, outAt, signerAt] of VENUES) {
  test(`venue ${venue}: an honest swap passes both checks; a changed input account, output account, signer or program is refused`, async (t) => {
    // xmm (SOL in, USDC out) with its leg, router accounts 5 to 16, laid as the venue's. Its keys: 0 the wallet, 1 the router's
    // temporary wrapped SOL account, 4 the wallet's USDC account, 9 the venue's program. Key 3 is made the wallet's own wrapped
    // SOL account, which 50 to 53 spend from; key 5 an account the swap has no business with; the leg's others are its pool, key 2.
    const LEG = 5, WALLET = 0, TEMP = 1, POOL = 2, OWN_SOL = 3, OUT = 4, STRAY = 5, PROGRAM = 9
    const { user, quote } = xmm, SOL = quote.inputMint, OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', program = open(xmm).staticAccounts[PROGRAM]!
    const input = Number(quote.srcAmountIn), min = Number(quote.minAmountOut)
    const ownSol = venue >= 50 && venue <= 53
    const build = (change: (m: Msg, leg: number[]) => void = () => {}): string => {
      const m = open(xmm), ix = routerIx(m), leg = new Array<number>(accounts).fill(POOL)
      assert.equal(ix.accountIndices![LEG + 11], PROGRAM)
      router(m)[23] = venue
      Object.assign(leg, { [inAt]: ownSol ? OWN_SOL : TEMP, [outAt]: OUT, [signerAt]: WALLET, [accounts - 1]: PROGRAM })
      change(m, leg)
      ix.accountIndices!.splice(LEG, 12, ...leg)
      return close(m)
    }
    // A stand-in for the chain, which reads the leg out of the transaction it is sent: it fails without the venue's program or
    // the leg's signature, else it takes the input from the account the leg spends and pays the one it names, whoever's it is.
    const simulate = ({ body }: { body: string }, strayOwner: string, ownBefore: number, ownAfter: number) => {
      const m = open({ ...xmm, transaction: (JSON.parse(body) as { params: [string] }).params[0] })
      const leg = routerIx(m).accountIndices!.slice(LEG, LEG + accounts), from = leg[inAt]!, to = leg[outAt]!
      const err = m.staticAccounts[leg.at(-1)!] !== program || leg[signerAt]! >= m.header.numSignerAccounts ? { InstructionError: [2, { Custom: 6024 }] } : null
      const tb = (accountIndex: number, mint: string, owner: string, amount: number) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: null, uiAmountString: '' } })
      const own = (amount: number) => (ownSol && ownBefore ? [tb(OWN_SOL, SOL, user, amount)] : [])
      const stray = (amount: number) => tb(STRAY, from === STRAY ? OTHER : quote.outputMint, strayOwner, amount)
      const pre = m.staticAccounts.map(() => 5 * input), post = [...pre]
      post[WALLET]! -= 15_000 + (from === STRAY ? 0 : input)
      return rpcOk({ context: { slot: 1 }, value: { err, logs: [], fee: 15_000, preBalances: pre, postBalances: post,
        preTokenBalances: [...own(ownBefore), tb(OUT, quote.outputMint, user, 0), stray(input)],
        postTokenBalances: [...own(ownAfter), tb(OUT, quote.outputMint, user, to === OUT ? min : 0), stray(input - (from === STRAY ? input : 0) + (to === STRAY ? min : 0))] } })
    }
    const balances = async (transaction: string, strayOwner: string = ATTACKER, ownBefore = 0, ownAfter = ownBefore): Promise<string[]> => {
      const s = new PlantedServer([(req) => simulate(req, strayOwner, ownBefore, ownAfter)])
      t.after(() => s.stop())
      return swapBalanceRefusals(createCarbium({ endpoint: await s.start(), retry: false }).rpc, transaction, check(xmm))
    }
    const honest = build()
    assert.deepEqual(swapRefusals(honest, check(xmm)), [])
    assert.deepEqual(await balances(honest), [])
    assert.deepEqual(await balances(build((_, leg) => { leg[inAt] = STRAY }), user), [`your ${OTHER} falls by ${input}`], 'another input account')
    assert.deepEqual(await balances(build((_, leg) => { leg[outAt] = STRAY })), [`your ${quote.outputMint} rises by 0, under ${min}`], 'another output account')
    assert.match((await balances(build((_, leg) => { leg[signerAt] = STRAY }))).join(), /^the swap fails in simulation/, 'a signer that does not sign')
    assert.match((await balances(build((m) => { m.staticAccounts[PROGRAM] = ATTACKER }))).join(), /^the swap fails in simulation/, 'another program')
    // Another account that does sign, or a program in the router's place, shows in the bytes.
    assert.deepEqual(swapRefusals(build((m, leg) => { m.header.numSignerAccounts = 2; m.staticAccounts[1] = ATTACKER; leg[signerAt] = 1 }), check(xmm)), ['another signer or fee payer'], 'another signer')
    assert.ok(swapRefusals(build((m) => { m.staticAccounts[m.staticAccounts.indexOf(ROUTER)] = program }), check(xmm)).includes('no Carbium Router instruction last'), "the program in the router's place")
    if (!ownSol) return
    // The wallet's own wrapped SOL account, when it was there before, ends with what it held; drained, the swap is refused.
    assert.deepEqual(await balances(honest, ATTACKER, input), [], 'wrapped SOL held')
    assert.match((await balances(honest, ATTACKER, input, 0)).join(), /^your SOL changes by -\d+ lamports, under/, 'wrapped SOL drained')
  })
}

test('every venue that carries leg fields: an honest leg passes, an exact-output leg or a price limit (all 16 bytes) is refused', () => {
  const big = 1n << 64n // a price limit whose low eight bytes are zero
  for (const venue of [3, 4, 24, 25]) {
    const set = (change: (d: Uint8Array) => void): string[] => {
      const m = open(clmm)
      router(m)[23] = venue
      change(router(m))
      return swapRefusals(close(m), check(clmm))
    }
    assert.deepEqual(set(() => {}), [], `venue ${venue}`)
    assert.ok(set((d) => { d[24] = 0 }).some((w) => w.includes(`a leg on venue ${venue} that is not exact-input`)), `venue ${venue} exact output`)
    assert.ok(set((d) => le(d, 25, big, 16)).some((w) => w.includes(`a leg on venue ${venue} that is not exact-input with no price limit`)), `venue ${venue} limit`)
  }
  for (const venue of [10, 32]) {
    const set = (change: (d: Uint8Array) => void): string[] => {
      const m = open(integrated)
      router(m)[54] = venue
      change(router(m))
      return swapRefusals(close(m), check(integrated))
    }
    assert.deepEqual(set(() => {}), [], `venue ${venue}`)
    assert.ok(set((d) => le(d, 63, big, 16)).some((w) => w.includes(`a leg on venue ${venue} with a price limit`)), `venue ${venue} limit`)
  }
})

test('a tampered swap is refused before signing, each change for its own reason', () => {
  const m0 = open(clmm), limit = read(m0.instructions[0]!.data!, 1, 4), price = read(m0.instructions[1]!.data!, 1, 8)
  const fee = (limit * price + 999_999n) / 1_000_000n, v1fee = BigInt(open(v1sol).configValues![0]!.value)
  const g0 = open(gasless), gfee = (read(g0.instructions[0]!.data!, 1, 4) * read(g0.instructions[1]!.data!, 1, 8) + 999_999n) / 1_000_000n
  const cases: Array<[string, Fixture, (m: Msg) => void, RegExp, Partial<SwapCheck>?, boolean?]> = [
    ['a raised input', clmm, (m) => le(router(m), 1, BigInt(clmm.quote.srcAmountIn) + 1n, 8), /an input of \d+, not the quote's/],
    ['a floor one under the minimum', clmm, (m) => le(router(m), 9, BigInt(clmm.quote.minAmountOut) - 1n, 8), /a floor of \d+, under/],
    ['a slippage of 100%', meteora, (m) => le(router(m), 17, 10000n, 2), /a floor of 0, under/],
    ['an xMM leg: a raised input', xmm, (m) => le(router(m), 1, BigInt(xmm.quote.srcAmountIn) + 1n, 8), /an input of \d+, not the quote's/],
    ['an xMM leg: a floor one under the minimum', xmm, (m) => le(router(m), 9, BigInt(xmm.quote.minAmountOut) - 1n, 8), /a floor of \d+, under/],
    // Venue 39 as the router read it before 2 Dec 2026, with one field byte after the venue: no longer a leg the router takes.
    ['an xMM leg with a field byte', xmm, (m) => { const d = router(m); assert.equal(d[23], 39); routerIx(m).data = Uint8Array.from([...d.slice(0, 24), 0, ...d.slice(24)]) }, /bytes past the end of the router instruction/],
    ['a minimum of your own above the quote', clmm, () => {}, new RegExp(`a floor of ${clmm.quote.minAmountOut}, under ${BigInt(clmm.quote.minAmountOut) + 1n}`), { minAmountOut: BigInt(clmm.quote.minAmountOut) + 1n }],
    ['an added SOL transfer', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, SYSTEM), accountIndices: [0, 0], data: Uint8Array.from([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]) }), /an instruction a swap does not need/],
    ['an added token approve', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, TOKEN), accountIndices: [4, 0, 0], data: Uint8Array.from([4, 255, 255, 255, 255, 255, 255, 255, 255]) }), /an instruction a swap does not need/],
    ['a durable nonce first', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, SYSTEM), accountIndices: [0, 0, 0], data: Uint8Array.from([4, 0, 0, 0]) }), /an instruction a swap does not need/],
    ['a program read from a lookup table', clmm, (m) => { m.instructions[0]!.programAddressIndex = m.staticAccounts.length }, /an instruction a swap does not need \(instruction 0\)/],
    ['a token account created for another owner', clmm, (m) => { const at = addKey(m, ATTACKER); creates(m)[0]!.accountIndices![2] = at }, /an instruction a swap does not need/],
    ['a token account create that is not idempotent', clmm, (m) => { creates(m)[0]!.data = Uint8Array.from([0]) }, /an instruction a swap does not need/],
    ['a token account create paid by another account', clmm, (m) => { creates(m)[0]!.accountIndices![0] = 1 }, /an instruction a swap does not need/],
    ['the integrator create for another wallet', integrated, (m) => { const at = addKey(m, ATTACKER); creates(m).find((i) => i.accountIndices![2] !== 0)!.accountIndices![2] = at }, /an instruction a swap does not need/],
    ['a second integrator create', integrated, (m) => { const i = m.instructions.findIndex((ix) => ix.data?.length === 1 && ix.accountIndices![2] !== 0); m.instructions.splice(i, 0, structuredClone(m.instructions[i]!)) }, /an instruction a swap does not need \(instruction 3\)/],
    ['an integrator fee for a wallet you did not name', integrated, () => {}, /an instruction a swap does not need/, { integrator: { account: ATTACKER, bps: integrator.bps } }],
    ['a priority price of 10^12 micro-lamports', clmm, (m) => le(m.instructions[1]!.data!, 1, 10n ** 12n, 8), /a priority fee over the cap/],
    ['a priority fee one lamport over your cap', clmm, () => {}, /a priority fee over the cap/, { maxPriorityLamports: fee - 1n }],
    ['a second unit price', clmm, (m) => m.instructions.unshift({ ...m.instructions[1]!, data: Uint8Array.from(m.instructions[1]!.data!) }), /a compute budget set twice/],
    ['a second signer', clmm, (m) => { m.header.numSignerAccounts = 2 }, /another signer or fee payer/],
    ['another fee payer', clmm, (m) => { m.staticAccounts[0] = ATTACKER }, /another signer or fee payer/],
    ['a legacy message', meteora, (m) => { m.version = 'legacy'; delete m.addressTableLookups }, /a legacy transaction/],
    ['the router not last', clmm, (m) => m.instructions.push(m.instructions.splice(2, 1)[0]!), /no Carbium Router instruction last/],
    ['two router instructions', meteora, (m) => m.instructions.push({ ...m.instructions.at(-1)! }), /an instruction a swap does not need/],
    ['a venue the check does not know', clmm, (m) => { router(m)[23] = 61 }, /a venue this check does not know \(61\)/],
    ['the archived venue 16', meteora, (m) => { router(m)[23] = 16 }, /a venue this check does not know \(16\)/],
    ['venue 23, which the router refuses', meteora, (m) => { const d = router(m); routerIx(m).data = Uint8Array.from([...d.slice(0, 23), 23, 1, 7, ...d.slice(24)]) }, /a venue this check does not know \(23\)/],
    ['a router instruction of another kind', meteora, (m) => { router(m)[0] = 0x10 }, /a router instruction of kind 16/],
    ['a byte past the router instruction', meteora, (m) => { const ix = m.instructions.at(-1)!; ix.data = Uint8Array.from([...ix.data!, 0]) }, /bytes past the end of the router instruction/],
    ['an integrator fee not asked for', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, {}, false],
    ['an integrator fee above the one asked', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, { integrator: { ...integrator, bps: 10 } }],
    ['a compact leg on a venue the check does not know', clmm, (m) => compact(m, 0b101, 1, [61]), /a venue this check does not know \(61\)/],
    ['a compact form with a raised input', clmm, (m) => { compact(m, 0b101, 1, [4]); le(router(m), 2, BigInt(clmm.quote.srcAmountIn) + 1n, 8) }, /an input of \d+, not the quote's/],
    ['a compact form with a floor under the minimum', clmm, (m) => { compact(m, 0b101, 1, [4]); le(router(m), 10, BigInt(clmm.quote.minAmountOut) - 1n, 8) }, /a floor of \d+, under/],
    ['a compact form with an integrator fee not asked for', clmm, (m) => compact(m, 0b1101, 1, [20, 0, 4]), /an integrator fee of 20 bps you did not ask for/],
    ['version 1: a raised input', v1sol, (m) => le(router(m), 1, BigInt(v1sol.quote.srcAmountIn) + 1n, 8), /an input of \d+, not the quote's/],
    ['version 1: a floor one under the minimum', v1usdc, (m) => le(router(m), 9, BigInt(v1usdc.quote.minAmountOut) - 1n, 8), /a floor of \d+, under/],
    ['version 1: an added SOL transfer', v1sol, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, SYSTEM), accountIndices: [0, 0], data: Uint8Array.from([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]) }), /an instruction a swap does not need/],
    ['version 1: a compute unit price, which sets nothing there', v1sol, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, BUDGET), data: Uint8Array.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) }), /an instruction a swap does not need \(instruction 0\)/],
    ['version 1: a priority fee of 10^12 lamports', v1sol, (m) => { m.configValues![0]!.value = 10n ** 12n }, /a priority fee over the cap/],
    ['version 1: a priority fee one lamport over your cap', v1sol, () => {}, /a priority fee over the cap/, { maxPriorityLamports: v1fee - 1n }],
    ['version 1: a config bit this check does not know', v1sol, (m) => { m.configMask! |= 1 << 5 }, /a transaction config this check does not know/],
    ['version 1: only bit 0 of the priority fee pair', v1sol, (m) => { m.configMask! &= ~2 }, /a transaction config this check does not know/],
    ['version 1: only bit 1 of the priority fee pair', v1sol, (m) => { m.configMask! &= ~1 }, /a transaction config this check does not know/],
    ['version 1: no fee in the config and a compute unit price', v1sol, (m) => { m.configMask = 28; m.configValues = m.configValues!.slice(1); m.instructions.unshift({ programAddressIndex: addKey(m, BUDGET), data: Uint8Array.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) }) }, /an instruction a swap does not need \(instruction 0\)/],
    ['version 1: a second signer', v1sol, (m) => { m.header.numSignerAccounts = 2 }, /another signer or fee payer/],
    ['version 1: another fee payer', v1sol, (m) => { m.staticAccounts[0] = ATTACKER }, /another signer or fee payer/],
    ['version 1: a token account created for another owner', v1usdc, (m) => { const at = addKey(m, ATTACKER); creates(m)[0]!.accountIndices![2] = at }, /an instruction a swap does not need/],
    ['version 1: the router not last', v1usdc, (m) => m.instructions.push(m.instructions.shift()!), /no Carbium Router instruction last/],
    ['gasless: checked as if you paid', gasless, () => {}, /another signer or fee payer/, { feePayer: gasless.user }],
    ['gasless: a fee payer you did not name', gasless, () => {}, /another signer or fee payer/, { feePayer: ATTACKER }],
    ['gasless: another fee payer at key 0', gasless, (m) => { m.staticAccounts[0] = ATTACKER }, /another signer or fee payer/],
    ['gasless: another wallet at key 1', gasless, (m) => { m.staticAccounts[1] = ATTACKER }, /another signer or fee payer/],
    ['gasless: a third signer', gasless, (m) => { m.header.numSignerAccounts = 3 }, /another signer or fee payer/],
    ['gasless: your wallet a read-only signer', gasless, (m) => { m.header.numReadonlySignerAccounts = 1 }, /another signer or fee payer/],
    ['gasless: the repayment one lamport more', gasless, (m) => le(m.instructions.at(-1)!.data!, 4, lamports(m.instructions.at(-1)!) + 1n, 8), /a repayment of \d+ lamports beyond the advance, over the fees of \d+/],
    ['gasless: the advance one lamport less', gasless, (m) => le(m.instructions[2]!.data!, 4, lamports(m.instructions[2]!) - 1n, 8), /a repayment of \d+ lamports beyond the advance/],
    ['gasless: no advance', gasless, (m) => { m.instructions.splice(2, 1) }, /a repayment of \d+ lamports beyond the advance/],
    ['gasless: no repayment', gasless, (m) => { m.instructions.pop() }, /no repayment of the fee payer last/],
    ['gasless: the repayment to another wallet', gasless, (m) => { const at = addKey(m, ATTACKER); m.instructions.at(-1)!.accountIndices![1] = at }, /no repayment of the fee payer last/],
    ['gasless: a second repayment', gasless, (m) => { m.instructions.splice(-1, 0, { ...m.instructions.at(-1)!, data: Uint8Array.from(m.instructions.at(-1)!.data!) }) }, /the fee payer in instruction 5/],
    ['gasless: a second advance', gasless, (m) => { m.instructions.splice(2, 0, { ...m.instructions[2]!, data: Uint8Array.from(m.instructions[2]!.data!) }) }, /the fee payer in instruction 3/],
    ['gasless: the advance taken from your wallet', gasless, (m) => { m.instructions[2]!.accountIndices = [1, 0] }, /the fee payer in instruction 2/],
    ['gasless: a SOL transfer from your wallet', gasless, (m) => { m.instructions.splice(3, 0, transfer(m, 1, addKey(m, ATTACKER), 10n ** 9n)) }, /an instruction a swap does not need \(instruction 3\)/],
    ['gasless: the router signed by the fee payer', gasless, (m) => { routerIx(m).accountIndices![0] = 0 }, /the fee payer in instruction 4/],
    ['gasless: a token account create paid by the fee payer', gasless, (m) => { creates(m)[0]!.accountIndices![0] = 0 }, /the fee payer in instruction 3/],
    ['gasless: a token account create for the fee payer', gasless, (m) => { creates(m)[0]!.accountIndices![2] = 0 }, /the fee payer in instruction 3/],
    ['gasless: the router last', gasless, (m) => m.instructions.push(m.instructions.splice(4, 1)[0]!), /no Carbium Router instruction before the repayment/],
    ['gasless: a raised input', gasless, (m) => le(router(m), 1, BigInt(gasless.quote.srcAmountIn) + 1n, 8), /an input of \d+, not the quote's/],
    ['gasless: a priority fee one lamport over your cap', gasless, () => {}, /a priority fee over the cap/, { maxPriorityLamports: gfee - 1n }],
    // The runtime holds the limit to 1,400,000: a repayment priced on a larger one is a fee the fee payer never pays.
    ['gasless: a limit over 1,400,000 and the repayment priced on it', gasless, (m) => {
      le(m.instructions[0]!.data!, 1, 0xffffffffn, 4)
      le(m.instructions[1]!.data!, 1, 97n, 8)
      le(m.instructions.at(-1)!.data!, 4, lamports(m.instructions[2]!) + 10_000n + (0xffffffffn * 97n + 999_999n) / 1_000_000n, 8)
    }, /a repayment of \d+ lamports beyond the advance, over the fees of 10136/],
    ['gasless: no compute-unit limit', gasless, (m) => { m.instructions.splice(0, 1) }, /a gasless swap with no compute-unit limit/],
    ['a System transfer in a build with no fee payer', clmm, (m) => { m.instructions.unshift(transfer(m, 0, 1, 10n ** 9n)) }, /an instruction a swap does not need \(instruction 0\)/],
    ['gasless: the advance through another program', gasless, (m) => { const at = addKey(m, ATTACKER); m.instructions[2]!.programAddressIndex = at }, /the fee payer in instruction 2/],
    ['gasless: the repayment through another program', gasless, (m) => { const at = addKey(m, ATTACKER); m.instructions.at(-1)!.programAddressIndex = at }, /no repayment of the fee payer last/],
    ['gasless: a repayment of another System kind', gasless, (m) => { m.instructions.at(-1)!.data![0] = 8 }, /no repayment of the fee payer last/],
    ['gasless: a repayment a byte longer', gasless, (m) => { const ix = m.instructions.at(-1)!; ix.data = Uint8Array.from([...ix.data!, 0]) }, /no repayment of the fee payer last/],
    ['gasless: a repayment naming a third account', gasless, (m) => { m.instructions.at(-1)!.accountIndices!.push(2) }, /no repayment of the fee payer last/],
  ]
  for (const [name, f, change, reason, extra, asked] of cases) {
    const m = open(f)
    change(m)
    const why = swapRefusals(close(m), check(f, extra, asked))
    assert.ok(why.some((w) => reason.test(w)), `${name}: ${JSON.stringify(why)}`)
  }
  // A priority fee at your cap passes; honest compact legs pass (a Whirlpool leg and venue 38 carry one byte more).
  assert.deepEqual(swapRefusals(clmm.transaction, check(clmm, { maxPriorityLamports: fee })), [])
  for (const [legs, bytes] of [[1, [4]], [2, [9, 3]], [2, [10, 1, 24]], [1, [38, 2]], [1, [39]]] as Array<[number, number[]]>) {
    const m = open(clmm)
    compact(m, 0b101, legs, bytes)
    assert.deepEqual(swapRefusals(close(m), check(clmm)), [], `compact ${bytes}`)
  }
  const m = open(meteora)
  assert.deepEqual(swapRefusals(close(m, [0]), check(meteora)), ['bytes past the end of the message'])
  // Naming your own wallet as the fee payer is a build you pay for, checked as one.
  assert.deepEqual(swapRefusals(clmm.transaction, check(clmm, { feePayer: clmm.user })), [])
  // Gasless: a fee at your cap passes, and so does a build with no advance whose repayment is the fees alone.
  assert.deepEqual(swapRefusals(gasless.transaction, check(gasless, { maxPriorityLamports: gfee })), [])
  const free = open(gasless)
  le(free.instructions.at(-1)!.data!, 4, 10_000n + gfee, 8)
  free.instructions.splice(2, 1)
  assert.deepEqual(swapRefusals(close(free), check(gasless)), [])
  // A version 1 build behind a fee payer reads the same, its priority fee from the config: v1usdc with a fee payer in front.
  const v1g = open(v1usdc), cfg = BigInt(v1g.configValues![0]!.value)
  addSigner(v1g, FEE_PAYER)
  v1g.instructions.unshift(transfer(v1g, 0, 1, 2_000_000n))
  v1g.instructions.push(transfer(v1g, 1, 0, 2_010_000n + cfg))
  assert.deepEqual(swapRefusals(close(v1g), check(v1usdc, { feePayer: FEE_PAYER })), [])
  le(v1g.instructions.at(-1)!.data!, 4, 2_010_001n + cfg, 8)
  assert.deepEqual(swapRefusals(close(v1g), check(v1usdc, { feePayer: FEE_PAYER })), [`a repayment of ${10_001n + cfg} lamports beyond the advance, over the fees of ${10_000n + cfg}`])
  // Version 1: a fee at your cap passes; a byte after its signatures, or a signature cut short, is refused.
  assert.deepEqual(swapRefusals(v1sol.transaction, check(v1sol, { maxPriorityLamports: v1fee })), [])
  // Each config value is there only when its mask bit is set (fee, compute limit, loaded-data limit, heap): any subset reads.
  for (const keep of [0, 3, 7, 11, 19, 28]) {
    const v = open(v1sol), bits = [3, 4, 8, 16]
    v.configValues = v.configValues!.filter((_, i) => (keep & bits[i]!) === bits[i])
    v.configMask = keep
    assert.deepEqual(swapRefusals(close(v), check(v1sol)), [], `config mask ${keep}`)
  }
  assert.deepEqual(swapRefusals(close(open(v1sol), [0]), check(v1sol)), ['bytes past the end of the transaction'])
  assert.deepEqual(swapRefusals(Buffer.from(v1sol.transaction, 'base64').subarray(0, -1).toString('base64'), check(v1sol)), ['a transaction that does not decode'])
  assert.deepEqual(swapRefusals(meteora.transaction.slice(0, 100), check(meteora)), ['a transaction that does not decode'])
  assert.deepEqual(swapRefusals('not base64!', check(meteora)), ['a transaction that does not decode'])
})

test('the balance check: your output rises by the minimum and nothing else of yours falls, in one simulation', async (t) => {
  const tb = (accountIndex: number, mint: string, owner: string, amount: bigint | string) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: null, uiAmountString: '' } })
  // Lamports per account before and after (account 0 is the wallet, or behind a fee payer the fee payer, with the wallet at 1),
  // the network fee, and the token balances.
  const sim = (pre: number[], post: number[], tokensBefore: unknown[], tokensAfter: unknown[], err: unknown = null, fee: number | null = 15_000) =>
    rpcOk({ context: { slot: 1 }, value: { err, logs: [], fee, preBalances: pre, postBalances: post, preTokenBalances: tokensBefore, postTokenBalances: tokensAfter } })
  const OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', SOL0 = 1_000_000_000, RENT = 754_475
  // pancake is SOL in, USDC out: the swap opens the wallet's USDC account (account 2, no balance before) and pays its rent.
  const g = pancake, USDC = g.quote.outputMint, input = Number(g.quote.srcAmountIn), min = BigInt(g.quote.minAmountOut)
  const paid = [SOL0 - input - 15_000 - RENT, 0, RENT]
  // clmm is USDC in, SOL out: the router closes its temporary account to the wallet, so the output shows in lamports.
  const h = clmm, hIn = BigInt(h.quote.srcAmountIn), hOut = Number(h.quote.minAmountOut), hUsdc = h.quote.inputMint
  const spentUsdc = [tb(1, hUsdc, h.user, hIn)], noUsdc = [tb(1, hUsdc, h.user, 0n)]
  // v1usdc is USDC in, 0.07 SOL out: over the 0.001 SOL a new account may hold as rent.
  const w = v1usdc, SOL = w.quote.outputMint, wOut = Number(w.quote.minAmountOut), wHalf = Math.ceil(wOut / 2)
  const wSpent = [tb(1, hUsdc, w.user, BigInt(w.quote.srcAmountIn))], wNone = [tb(1, hUsdc, w.user, 0n)]
  // v1sol is SOL in, USDC out in a version 1 transaction, read the same way.
  const v = v1sol, vMin = BigInt(v.quote.minAmountOut), vPaid = [SOL0 - Number(v.quote.srcAmountIn) - 15_000 - RENT, 0, RENT]
  // gasless is USDC in, SOL out behind a fee payer (account 0, its lamports unchanged): your wallet is account 1, with no SOL
  // before. The check reads token balances by owner and mint, so the scripted ones need not sit at the build's own index.
  const gl = gasless, glIn = BigInt(gl.quote.srcAmountIn), glOut = Number(gl.quote.minAmountOut), FP = 5 * SOL0, glHalf = Math.ceil((glOut + 15_000) / 2), glWrap = Math.ceil(glOut / 2)
  const glSpent = [tb(2, hUsdc, gl.user, glIn)], glNone = [tb(2, hUsdc, gl.user, 0n)]
  const cases: Array<[string, Fixture, ReturnType<typeof rpcOk>, RegExp | null]> = [
    ['an honest token output', g, sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min)]), null],
    ['the output paid to another wallet', g, sim([SOL0, 0, 0], paid, [], [tb(2, USDC, ATTACKER, min)]), new RegExp(`your ${USDC} rises by 0, under ${min}`)],
    ['half the output paid to another wallet', g, sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min / 2n), tb(3, USDC, ATTACKER, min - min / 2n)]), new RegExp(`your ${USDC} rises by ${min / 2n}, under ${min}`)],
    ['the output one under the minimum', g, sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min - 1n)]), new RegExp(`your ${USDC} rises by ${min - 1n}, under ${min}`)],
    ['more SOL spent than the input', g, sim([SOL0, 0, 0], [SOL0 - 3 * input - 15_000 - RENT, 0, RENT], [], [tb(2, USDC, g.user, min)]), /your SOL changes by -\d+ lamports, under/],
    ['another token of yours drained', g, sim([SOL0, 0, 0], paid, [tb(3, OTHER, g.user, 5n)], [tb(2, USDC, g.user, min), tb(3, OTHER, g.user, 0n)]), new RegExp(`your ${OTHER} falls by 5`)],
    ['an honest SOL output', h, sim([SOL0, 0], [SOL0 + hOut - 15_000, 0], spentUsdc, noUsdc), null],
    ['the SOL output paid to another wallet', h, sim([SOL0, 0], [SOL0 - 15_000, 0], spentUsdc, noUsdc), new RegExp(`your SOL changes by 0 lamports, under ${hOut}`)],
    ['a SOL output one under the minimum', h, sim([SOL0, 0], [SOL0 + hOut - 1 - 15_000, 0], spentUsdc, noUsdc), new RegExp(`your SOL changes by ${hOut - 1} lamports, under ${hOut}`)],
    ['more of a token input spent', h, sim([SOL0, 0], [SOL0 + hOut - 15_000, 0], [tb(1, hUsdc, h.user, hIn * 3n)], noUsdc), new RegExp(`your ${hUsdc} falls by ${hIn * 3n}, more than ${hIn}`)],
    ['a swap that fails', g, sim([1], [1], [], [], { InstructionError: [3, { Custom: 6004 }] }), /the swap fails in simulation/],
    ['an RPC with no balances', g, rpcOk({ context: { slot: 1 }, value: { err: null, logs: [] } }), /a simulation with no balances/],
    ['an RPC with no fee', g, sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min)], null, null), /a simulation with no balances/],
    ['an honest version 1 swap', v, sim([SOL0, 0, 0], vPaid, [], [tb(2, USDC, v.user, vMin)]), null],
    ['a version 1 output paid to another wallet', v, sim([SOL0, 0, 0], vPaid, [], [tb(2, USDC, ATTACKER, vMin)]), new RegExp(`your ${USDC} rises by 0, under ${vMin}`)],
    // clmm's create, instruction 2, opens account 4: rent set aside for it must sit in a token account after the swap.
    ['a create that opens no token account', h, sim([SOL0, 0, 0, 0, 0], [SOL0 + hOut - 15_000 - RENT, 0, 0, 0, RENT], spentUsdc, noUsdc), /a token account create that opens account 4, which is no token account/],
    ['a create that opens your token account', h, sim([SOL0, 0, 0, 0, 0], [SOL0 + hOut - 15_000 - RENT, 0, 0, 0, RENT], spentUsdc, [...noUsdc, tb(4, OTHER, h.user, 0n)]), null],
    // A new account's lamports are rent only up to 1,000,000, and wrapped SOL in it is never rent (account 2 is new in each).
    ["the SOL output paid to a stranger's new account", w, sim([SOL0, 0, 0], [SOL0 - 15_000, 0, SOL0], wSpent, wNone), new RegExp(`your SOL changes by 1000000 lamports, under ${wOut}`)],
    ["the SOL output paid to a stranger's new wrapped SOL account", w, sim([SOL0, 0, 0], [SOL0 - 15_000 - RENT, 0, RENT + wOut], wSpent, [...wNone, tb(2, SOL, ATTACKER, BigInt(wOut))]), new RegExp(`your SOL changes by 0 lamports, under ${wOut}`)],
    ['half the SOL output in your own new wrapped SOL account', w, sim([SOL0, 0, 0], [SOL0 - 15_000 - RENT, 0, RENT + wHalf], wSpent, [...wNone, tb(2, SOL, w.user, BigInt(wHalf))]), new RegExp(`your SOL changes by ${wHalf} lamports, under ${wOut}`)],
    ['the SOL output in your own new wrapped SOL account', w, sim([SOL0, 0, 0], [SOL0 - 15_000 - RENT, 0, RENT + wOut], wSpent, [...wNone, tb(2, SOL, w.user, BigInt(wOut))]), null],
    ["3 SOL more sent to a stranger's new account", g, sim([5 * SOL0, 0, 0, 0], [2 * SOL0 - input - 15_000 - RENT, 0, RENT, 3 * SOL0], [], [tb(2, USDC, g.user, min)]), new RegExp(`your SOL changes by ${1_000_000 - input - 3 * SOL0} lamports, under`)],
    ["a gasless output paid to a stranger's new account", gl, sim([FP, 0, 0, 0], [FP, 0, 0, SOL0], glSpent, glNone), new RegExp(`your SOL changes by 1015000 lamports, under ${glOut}`)],
    ['half a gasless output in your own new wrapped SOL account', gl, sim([FP, RENT + 15_000, 0, 0], [FP, 0, 0, RENT + glWrap], glSpent, [...glNone, tb(3, SOL, gl.user, BigInt(glWrap))]), new RegExp(`your SOL changes by ${glWrap} lamports, under ${glOut}`)],
    ['an honest gasless swap', gl, sim([FP, 0, 0], [FP, glOut - 15_000, 0], glSpent, glNone), null],
    // Just over half: counting your wallet's own new lamports a second time, as rent, would pass it.
    ['a gasless swap that pays you just over half', gl, sim([FP, 0, 0], [FP, glHalf - 15_000, 0], glSpent, glNone), new RegExp(`your SOL changes by ${glHalf} lamports, under ${glOut}`)],
    ['a gasless output paid to the fee payer', gl, sim([FP, 0, 0], [FP + glOut, 0, 0], glSpent, glNone), new RegExp(`your SOL changes by 15000 lamports, under ${glOut}`)],
  ]
  for (const [name, f, reply, reason] of cases) {
    const s = new PlantedServer([reply])
    t.after(() => s.stop())
    const why = await swapBalanceRefusals(createCarbium({ endpoint: await s.start(), retry: false }).rpc, f.transaction, check(f))
    if (reason) assert.ok(why.some((w) => reason.test(w)), `${name}: ${JSON.stringify(why)}`)
    else assert.deepEqual(why, [], name)
    assert.equal(s.seen.length, 1, `${name}: one simulation`)
    const sent = JSON.parse(s.seen[0]!.body) as { method: string; params: [string, Record<string, unknown>] }
    assert.equal(sent.method, 'simulateTransaction')
    assert.deepEqual(sent.params, [f.transaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }])
  }
  // Another fee payer is refused from the bytes, before any simulation.
  const s = new PlantedServer([sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min)])])
  t.after(() => s.stop())
  const rpc = createCarbium({ endpoint: await s.start(), retry: false }).rpc
  assert.deepEqual(await swapBalanceRefusals(rpc, g.transaction, check(g, { user: ATTACKER })), ['another signer or fee payer'])
  assert.deepEqual(await swapBalanceRefusals(rpc, v.transaction, check(v, { user: ATTACKER })), ['another signer or fee payer'])
  assert.deepEqual(await swapBalanceRefusals(rpc, gl.transaction, check(gl, { feePayer: gl.user })), ['another signer or fee payer'])
  assert.deepEqual(await swapBalanceRefusals(rpc, gl.transaction, check(gl, { feePayer: ATTACKER })), ['another signer or fee payer'])
  assert.equal(s.seen.length, 0)
  // Naming your own wallet as the fee payer is a build you pay for, checked as one.
  const own = new PlantedServer([sim([SOL0, 0, 0], paid, [], [tb(2, USDC, g.user, min)])])
  t.after(() => own.stop())
  assert.deepEqual(await swapBalanceRefusals(createCarbium({ endpoint: await own.start(), retry: false }).rpc, g.transaction, check(g, { feePayer: g.user })), [])
})

test('real swaps that open accounts pass the balance check, and SOL sent on to a new account does not', async (t) => {
  const { swaps: opened } = JSON.parse(readFileSync(new URL('opened.json', import.meta.url), 'utf8')) as { swaps: Array<Fixture & { simulation: { preBalances: number[]; postBalances: number[] } }> }
  for (const f of opened) {
    const run = async (value: unknown): Promise<string[]> => {
      const s = new PlantedServer([rpcOk({ context: { slot: 1 }, value })])
      t.after(() => s.stop())
      return swapBalanceRefusals(createCarbium({ endpoint: await s.start(), retry: false }).rpc, f.transaction, check(f))
    }
    const { preBalances: pre, postBalances: post } = f.simulation
    assert.ok(pre.some((n, i) => n === 0 && post[i]! > 0), `${f.name}: opens an account`)
    assert.deepEqual(swapRefusals(f.transaction, check(f)), [], f.name)
    assert.deepEqual(await run(f.simulation), [], f.name)
    const sent = { ...f.simulation, preBalances: [...pre, 0], postBalances: [post[0]! - 20_000_000, ...post.slice(1), 20_000_000] }
    assert.match((await run(sent)).join(), /^your SOL changes by -?\d+ lamports, under/, f.name)
  }
})

interface Sponsored extends Fixture { feePayer: string; simulation: Simulation }
interface Balance { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number; uiAmount: number | null; uiAmountString: string } }
interface Simulation { err: unknown; logs: string[]; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances: Balance[]; postTokenBalances: Balance[]; loadedAddresses?: { writable: string[]; readonly: string[] } | null }
const { swaps: sponsored } = JSON.parse(readFileSync(new URL('sponsored.json', import.meta.url), 'utf8')) as { swaps: Sponsored[] }
const [, solOut, ownFee, coins, , curve, v1served, opens] = sponsored as [Sponsored, Sponsored, Sponsored, Sponsored, Sponsored, Sponsored, Sponsored, Sponsored]
const asks = (f: Fixture): Partial<SwapCheck> => (f.quote.integratorFee ? { integrator: { account: f.quote.integratorFee.account, bps: f.quote.integratorFee.feeBps } } : {})
/** The check of a swap whose fee payer is not repaid. */
const unpaid = (f: Fixture, extra: Partial<SwapCheck> = {}): SwapCheck => ({ user: f.user, quote: f.quote, feePayer: f.feePayer ?? FEE_PAYER, repaid: false, ...asks(f), ...extra })
/** The same payer named as one that is repaid. */
const paidBack = (f: Sponsored): SwapCheck => ({ user: f.user, quote: f.quote, feePayer: f.feePayer, ...asks(f) })
/** A plain build laid out behind a payer that is not repaid: it funds the creates, and lends to the router, whose accounts end with it. */
function wrap(f: Fixture, lend = 2_000_000n, alone = false): Msg {
  const m = open(f)
  if (!alone) addSigner(m, FEE_PAYER)
  for (const ix of creates(m)) ix.accountIndices![0] = 0
  const system = m.staticAccounts.includes(SYSTEM) ? m.staticAccounts.indexOf(SYSTEM) : addKey(m, SYSTEM), ix = routerIx(m)
  const head = new Uint8Array(9)
  head[0] = 6
  le(head, 1, lend, 8)
  ix.data = Uint8Array.from([...head, ...ix.data!])
  ix.accountIndices!.push(0, system)
  return m
}
// Two are served now: a version 1 build and a version 0 one with a create. None yet: version 1 with a create (v1usdc stands in),
// an integrator other than the payer (integrated), and the router form 2 of the others.
const wrapped = swaps.filter((f) => !f.feePayer && f !== clmm && f !== v1sol)

test('a swap whose fee payer is not repaid: six that landed and two as served pass both checks', async () => {
  assert.deepEqual([sponsored.length, open(v1served).version, creates(open(opens)).map((ix) => ix.accountIndices!.slice(0, 1).concat(ix.accountIndices![2]!))], [8, 1, [[0, 1]]])
  for (const f of sponsored) {
    assert.deepEqual(swapRefusals(f.transaction, unpaid(f)), [], f.name)
    assert.deepEqual(await balancesOf(f.transaction, f.simulation, unpaid(f)), [], f.name)
    // Named as a payer that is repaid, or not named, the same build is refused.
    assert.ok(swapRefusals(f.transaction, paidBack(f)).includes('no repayment of the fee payer last'), f.name)
    for (const nobody of [{ user: f.user, quote: f.quote }, { user: f.user, quote: f.quote, repaid: false as const }]) {
      assert.ok(swapRefusals(f.transaction, nobody).includes('another signer or fee payer'), f.name)
    }
  }
  // A build that its user signs alone is not one that a payer pays for, be nobody named or the user, and not laid out as one either.
  for (const payer of [{}, { feePayer: meteora.user }]) {
    const own: SwapCheck = { user: meteora.user, quote: meteora.quote, repaid: false, ...payer }, who = ['another signer or fee payer']
    assert.deepEqual(swapRefusals(close(wrap(meteora, 2_000_000n, true)), own), who)
    for (const transaction of [meteora.transaction, close(wrap(meteora, 2_000_000n, true))]) {
      assert.ok(swapRefusals(transaction, own).includes(who[0]!))
      assert.deepEqual(await balancesOf(transaction, solOut.simulation, own), who)
    }
  }
})

test('a swap whose fee payer is not repaid: plain builds laid out that way pass in version 0 and 1, and no build of today passes as one', () => {
  assert.deepEqual([wrapped.length, wrapped.filter((f) => open(f).version === 1).length, wrapped.filter((f) => creates(open(f)).length).length], [8, 3, 2])
  for (const f of wrapped) assert.deepEqual(swapRefusals(close(wrap(f)), unpaid(f)), [], f.name)
  // The payer as the integrator owns the integrator's create too.
  const own = wrap(integrated)
  creates(own).find((ix) => ix.accountIndices![2] !== 1)!.accountIndices![2] = 0
  assert.deepEqual(swapRefusals(close(own), unpaid(integrated, { integrator: { ...integrator, account: FEE_PAYER } })), [])
  for (const f of swaps) assert.notDeepEqual(swapRefusals(f.transaction, unpaid(f)), [], f.name)
})

test('a tampered swap whose fee payer is not repaid is refused, each change for its own reason', () => {
  const PUMP = '62qc2CNXwrYqQScmEdiZFFAnJR262PxWEuNQtxfafNgV' // a fee recipient of pump.fun
  const need = /an instruction a swap does not need/, payerIn = /the fee payer in instruction \d/, who = /another signer or fee payer/, end = /does not end with the fee payer and the System program/
  const put = (m: Msg, key: string, accountIndices: number[], data: number[], at = 0): void => { const programAddressIndex = addKey(m, key); m.instructions.splice(at, 0, { programAddressIndex, accountIndices, data: Uint8Array.from(data) }) }
  const own = { integrator: { ...integrator, account: opens.feePayer } }, userPays = { feePayer: opens.user }
  const owner = (key: string) => (m: Msg): void => { const at = addKey(m, key); creates(m)[0]!.accountIndices![2] = at }
  // The service's own figures for opens: a priority fee of 1,939, a network fee of 11,939 and a lend of 754,475; then 1,000,000 of rent.
  const fee = 1_939n, total = 11_939n + 754_475n + 1_000_000n, v1fee = BigInt(open(v1usdc).configValues![0]!.value)
  const cases: Array<[string, Fixture, (m: Msg) => void, RegExp, Partial<SwapCheck>?]> = [
    ['a third signer', opens, (m) => { m.header.numSignerAccounts = 3 }, who],
    ['version 1: a third signer', v1usdc, (m) => { m.header.numSignerAccounts = 3 }, who],
    ['keys 0 and 1 swapped', opens, (m) => { m.staticAccounts.splice(0, 2, m.staticAccounts[1]!, m.staticAccounts[0]!) }, who],
    ['another payer at key 0', opens, (m) => { m.staticAccounts[0] = ATTACKER }, who],
    ['another wallet at key 1', opens, (m) => { m.staticAccounts[1] = ATTACKER }, who],
    ['the user a read-only signer', opens, (m) => { m.header.numReadonlySignerAccounts = 1 }, who],
    ['the user as the payer', opens, (m) => { m.staticAccounts[0] = opens.user }, who, userPays],
    ['a System transfer from the payer', opens, (m) => { m.instructions.unshift(transfer(m, 0, 1, 1n)) }, payerIn],
    ['a repayment last', opens, (m) => { m.instructions.push(transfer(m, 1, 0, 1n)) }, payerIn],
    ['a System transfer from the user', opens, (m) => { const at = addKey(m, ATTACKER); m.instructions.unshift(transfer(m, 1, at, 1n)) }, need],
    ['version 1: a System transfer from the payer', v1usdc, (m) => { m.instructions.unshift(transfer(m, 0, 1, 1n)) }, payerIn],
    ['a durable nonce first', opens, (m) => put(m, SYSTEM, [2, 2, 1], [4, 0, 0, 0]), need],
    ['a token approve by the user', opens, (m) => put(m, TOKEN, [2, 3, 1], [4, 255, 255, 255, 255, 0, 0, 0, 0]), need],
    ['a token approve by the payer', opens, (m) => put(m, TOKEN, [2, 3, 0], [4, 255, 255, 255, 255, 0, 0, 0, 0]), payerIn],
    ['a second router instruction', opens, (m) => m.instructions.push(structuredClone(m.instructions.at(-1)!)), /the fee payer in instruction 3/],
    ['the router not last', opens, (m) => m.instructions.push(m.instructions.splice(2, 1)[0]!), /no Carbium Router instruction last/],
    ['no compute-unit limit', opens, (m) => { m.instructions.splice(0, 1) }, /no compute-unit limit/],
    ['a priority fee one lamport over the cap', opens, () => {}, /a priority fee over the cap/, { maxPriorityLamports: fee - 1n }],
    ['version 1: a priority fee one lamport over the cap', v1usdc, () => {}, /a priority fee over the cap/, { maxPriorityLamports: v1fee - 1n }],
    ['a create paid by the user', opens, (m) => { creates(m)[0]!.accountIndices![0] = 1 }, need],
    ['version 1: a create paid by the user', v1usdc, (m) => { creates(m)[0]!.accountIndices![0] = 1 }, need],
    ['a create for a stranger', opens, owner(ATTACKER), need],
    ["a create for pump.fun's recipient", opens, owner(PUMP), need],
    ['a create for a payer who is not the integrator', opens, (m) => { creates(m)[0]!.accountIndices![2] = 0 }, payerIn],
    ['the payer elsewhere in a create', opens, (m) => { creates(m)[0]!.accountIndices![3] = 0 }, payerIn, own],
    ['a create that is not idempotent', opens, (m) => { creates(m)[0]!.data = Uint8Array.from([0]) }, payerIn],
    ['ten creates', opens, (m) => { for (let i = 0; i < 9; i++) m.instructions.splice(2, 0, structuredClone(creates(m)[0]!)) }, /up to 10766414 lamports from the fee payer, over 10000000/],
    ['an outer kind that is not 6', opens, (m) => { router(m)[0] = 5 }, /a router instruction of kind 5, not a sponsored one/],
    ['a bare body', opens, (m) => { routerIx(m).data = router(m).slice(9) }, /a router instruction of kind 1, not a sponsored one/],
    ['a sponsored body in a sponsored one', opens, (m) => { const d = router(m); routerIx(m).data = Uint8Array.from([...d.slice(0, 9), ...d]) }, /a router instruction of kind 6$/],
    ['a lend cut short', opens, (m) => { routerIx(m).data = router(m).slice(0, 5) }, /a transaction that does not decode/],
    ['a byte past the body', opens, (m) => { routerIx(m).data = Uint8Array.from([...router(m), 0]) }, /bytes past the end of the router instruction/],
    ['a lend of 100 SOL', opens, (m) => le(router(m), 1, 100_000_000_000n, 8), /up to 10000\d{7} lamports from the fee payer, over 10000000/],
    ['version 1: a lend of 100 SOL', v1usdc, (m) => le(router(m), 1, 100_000_000_000n, 8), /up to 10000\d{7} lamports from the fee payer, over 10000000/],
    ['a total one lamport over your cap', opens, () => {}, new RegExp(`up to ${total} lamports from the fee payer, over ${total - 1n}`), { maxLamportsSpent: total - 1n }],
    // The integrator's create, and a version 1 build's create and config fee, count in the total: 10,000, the fee, 2,000,000, 1,000,000.
    ["a total with the integrator's create one lamport over your cap", integrated, () => {}, /up to 3014083 lamports from the fee payer, over 3014082/, { maxLamportsSpent: 3_014_082 }],
    ['version 1: a total one lamport over your cap', v1usdc, () => {}, /up to 3032424 lamports from the fee payer, over 3032423/, { maxLamportsSpent: 3_032_423 }],
    ['a second integrator create', integrated, (m) => { const i = m.instructions.findIndex((ix) => ix.data?.length === 1 && ix.accountIndices![2] !== 1); m.instructions.splice(i, 0, structuredClone(m.instructions[i]!)) }, /an instruction a swap does not need \(instruction 3\)/],
    ['a raised input', opens, (m) => le(router(m), 10, BigInt(opens.quote.srcAmountIn) + 1n, 8), /an input of \d+, not the quote's/],
    ['a floor one under the minimum', opens, (m) => le(router(m), 18, BigInt(opens.quote.minAmountOut) - 1n, 8), /a floor of \d+, under/],
    ['an integrator fee above the one asked', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, { integrator: { ...integrator, bps: 10 } }],
    ['the last two router accounts swapped', opens, (m) => { routerIx(m).accountIndices!.push(...routerIx(m).accountIndices!.splice(-2).reverse()) }, end],
    ['no payer among the router accounts', opens, (m) => { routerIx(m).accountIndices!.splice(-2, 1) }, end],
    ['another program in the place of System', opens, (m) => { const at = addKey(m, ATTACKER); routerIx(m).accountIndices!.splice(-1, 1, at) }, end],
    ['the payer in a leg', opens, (m) => { routerIx(m).accountIndices![5] = 0 }, payerIn],
    ['the payer twice more, as the integrator', opens, (m) => { routerIx(m).accountIndices![5] = 0; routerIx(m).accountIndices![6] = 0 }, payerIn, own],
  ]
  for (const [name, f, change, reason, extra] of cases) {
    const m = f === opens ? open(f) : wrap(f), honest = close(m)
    assert.deepEqual(swapRefusals(honest, unpaid(f)), [], `${name}: before the change`)
    change(m)
    // A row changes the bytes, or else only what is asked: never neither.
    assert.ok(close(m) !== honest || extra, `${name}: changed nothing`)
    const why = swapRefusals(close(m), unpaid(f, extra))
    assert.ok(why.some((w) => reason.test(w)), `${name}: ${JSON.stringify(why)}`)
  }
  // At the cap a total passes. The create for pump.fun's recipient is refused in a build you pay for, for the same reason.
  assert.deepEqual(swapRefusals(opens.transaction, unpaid(opens, { maxLamportsSpent: total })), [])
  for (const [f, most] of [[integrated, 3_014_083], [v1usdc, 3_032_424]] as const) assert.deepEqual(swapRefusals(close(wrap(f)), unpaid(f, { maxLamportsSpent: most })), [], f.name)
  const yours = open(clmm)
  owner(PUMP)(yours)
  assert.deepEqual(swapRefusals(close(yours), check(clmm)), ['an instruction a swap does not need (instruction 2)'])
  // The landed build whose payer takes the integrator fee: its second place is refused once the payer is not the integrator.
  assert.deepEqual(swapRefusals(ownFee.transaction, unpaid(ownFee, { integrator: { account: ATTACKER, bps: 20 } })), ['the fee payer in instruction 2', 'no Carbium Router instruction last'])
})

const balancesOf = (transaction: string, value: Simulation, c: SwapCheck): Promise<string[]> =>
  swapBalanceRefusals({ simulateTransaction: async () => ({ context: { slot: 1 }, value }) } as never, transaction, c)

test('a swap whose fee payer is not repaid, by its balances: the user moves by the trade, the payer by the cap at most', async () => {
  const SOL = solOut.quote.outputMint, min = Number(solOut.quote.minAmountOut)
  /** The balances of a fixture, the user's (1) or the payer's (0) lamports moved so that they change by this much. */
  const moved = (f: Sponsored, who: 0 | 1, by: number): Simulation => {
    const s = structuredClone(f.simulation)
    if (s.preBalances[who]! + by < 0) s.preBalances[who] = -by
    s.postBalances[who] = s.preBalances[who]! + by
    return s
  }
  for (const [f, sold] of [[curve, Number(curve.quote.srcAmountIn)], [coins, 0]] as const) {
    assert.deepEqual(await balancesOf(f.transaction, moved(f, 1, -sold - 2), unpaid(f)), [], f.name)
    assert.deepEqual(await balancesOf(f.transaction, moved(f, 1, -sold - 3), unpaid(f)), [`your SOL changes by ${-sold - 3} lamports, under ${-sold - 2}`], f.name)
  }
  assert.deepEqual(await balancesOf(solOut.transaction, moved(solOut, 1, min), unpaid(solOut)), [])
  const short = moved(solOut, 1, min - solOut.simulation.fee)
  assert.deepEqual(await balancesOf(solOut.transaction, short, unpaid(solOut)), [`your SOL changes by ${min - solOut.simulation.fee} lamports, under ${min}`])
  assert.deepEqual(await balancesOf(solOut.transaction, short, paidBack(solOut)), [], 'a payer that is repaid: the fee is set aside')
  // An account opened beside the swap is no rent of the user's.
  const beside = moved(solOut, 1, min - 500_000)
  beside.preBalances.push(0)
  beside.postBalances.push(500_000)
  assert.deepEqual(await balancesOf(solOut.transaction, beside, unpaid(solOut)), [`your SOL changes by ${min - 500_000} lamports, under ${min}`])

  for (const f of sponsored) {
    const cap = { maxLamportsSpent: 1_000_000 }
    assert.deepEqual(await balancesOf(f.transaction, moved(f, 0, -1_000_000), unpaid(f, cap)), [], f.name)
    assert.deepEqual(await balancesOf(f.transaction, moved(f, 0, -1_000_001), unpaid(f, cap)), [`the fee payer's ${SOL} falls by 1000001`], f.name)
    const drained = structuredClone(f.simulation)
    drained.postBalances[0]! -= 500_000_000
    assert.match((await balancesOf(f.transaction, drained, unpaid(f))).join(), /^the fee payer's So1+2 falls by 50\d{7}$/, f.name)
    const token = structuredClone(f.simulation), held = (amount: string): Balance => ({ accountIndex: 2, mint: ATTACKER, owner: f.feePayer, uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: '' } })
    token.preTokenBalances.push(held('5'))
    token.postTokenBalances.push(held('4'))
    assert.deepEqual(await balancesOf(f.transaction, token, unpaid(f)), [`the fee payer's ${ATTACKER} falls by 1`], f.name)
    // Its wrapped SOL counts with its lamports.
    const wsol = structuredClone(f.simulation), loss = 500_000_000 + wsol.preBalances[0]! - wsol.postBalances[0]!
    if (f === opens) assert.equal(loss, 500_011_939)
    wsol.preTokenBalances.push({ ...held('500000000'), mint: SOL })
    wsol.postTokenBalances.push({ ...held('0'), mint: SOL })
    assert.deepEqual(await balancesOf(f.transaction, wsol, unpaid(f)), [`the fee payer's ${SOL} falls by ${loss}`], f.name)
  }
})

test('a create funded by a payer that is not repaid names Token or Token-2022, read through the lookup tables the simulation loaded', async () => {
  const m = open(opens), create = creates(m)[0]!, { writable, readonly } = opens.simulation.loadedAddresses!
  const at = create.accountIndices![5]! - m.staticAccounts.length - writable.length
  assert.equal(readonly[at], TOKEN)
  const run = (program: string): Promise<string[]> => balancesOf(opens.transaction, { ...opens.simulation, loadedAddresses: { writable, readonly: readonly.with(at, program) } }, unpaid(opens))
  assert.deepEqual(await run('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'), [])
  assert.deepEqual(await run(ATTACKER), ['a token account create under another token program'])
  const none = { ...opens.simulation, loadedAddresses: null }
  assert.deepEqual(await balancesOf(opens.transaction, none, unpaid(opens)), ['a simulation with no loadedAddresses: simulate on an RPC that returns them'])
  // A static token program needs no lookup.
  const own = addKey(m, TOKEN)
  create.accountIndices![5] = own
  assert.deepEqual(await balancesOf(close(m), none, unpaid(opens)), [])
})
