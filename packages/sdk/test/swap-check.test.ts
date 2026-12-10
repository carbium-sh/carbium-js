// The checks before signing a swap. swapRefusals against ten real unsigned swap answers (test/swaps.json: four version 0
// with router forms 1, 2 and 4, concentrated-liquidity and Whirlpool legs and an integrator fee, three version 1, two
// gasless builds behind a fee payer, and one leg on xMM, venue 39, which has no leg fields), the compact form 3 laid out
// as cqxp-pid compact.rs reads it (the service has not served one), and copies with one thing changed, each refused for
// its own reason; swapBalanceRefusals through a client against scripted simulation answers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { getAddressDecoder, getAddressEncoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getProgramDerivedAddress, getTransactionDecoder, type Address } from '@solana/kit'
import { createCarbium, swapBalanceRefusals, swapRefusals, type Quote, type SwapCheck } from '../dist/index.mjs'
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
// A loaned swap's lender, derived as the router derives it: the program address of ["cqlend", [k]], k = the user key's first
// byte mod 16. test/loans.json holds two loaned swaps that landed on cqV's test router, which runs the router's code.
const TEST_ROUTER = 'cqXtJqWEkaEXxNTrBCGkLbdKCa4jaipy1zBcGkQTLHW'
const lenderOf = async (program: string, k: number): Promise<string> => (await getProgramDerivedAddress({ programAddress: program as Address, seeds: ['cqlend', Uint8Array.of(k)] }))[0]
const keyByte = (user: string): number => getAddressEncoder().encode(user as Address)[0]!
const lenderFor = (user: string, program = ROUTER): Promise<string> => lenderOf(program, keyByte(user) % 16)
const LENDER = { meteora: await lenderFor(meteora.user), v1sol: await lenderFor(v1sol.user), gasless: await lenderFor(gasless.user) }
interface Simulation { fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances: unknown[]; postTokenBalances: unknown[]; loadedAddresses: { writable: string[]; readonly: string[] } | null }
const { loans } = JSON.parse(readFileSync(new URL('loans.json', import.meta.url), 'utf8')) as { loans: Array<Fixture & { slot: number; simulation: Simulation }> }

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
/** The router instruction made a loaned one: 0x05 before its data, and the lender as its account 5. */
function loan(m: Msg, lender: string): void {
  const ix = routerIx(m), at = addKey(m, lender)
  ix.data = Uint8Array.from([5, ...ix.data!])
  ix.accountIndices!.splice(5, 0, at)
}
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
    ['an integrator fee for a wallet you did not name', integrated, () => {}, /an instruction a swap does not need/, { integrator: { account: ATTACKER, bps: integrator.bps } }],
    ['a priority price of 10^12 micro-lamports', clmm, (m) => le(m.instructions[1]!.data!, 1, 10n ** 12n, 8), /a priority fee over the cap/],
    ['a priority fee one lamport over your cap', clmm, () => {}, /a priority fee over the cap/, { maxPriorityLamports: fee - 1n }],
    ['a second unit price', clmm, (m) => m.instructions.unshift({ ...m.instructions[1]!, data: Uint8Array.from(m.instructions[1]!.data!) }), /a compute budget set twice/],
    ['a second signer', clmm, (m) => { m.header.numSignerAccounts = 2 }, /another signer or fee payer/],
    ['another fee payer', clmm, (m) => { m.staticAccounts[0] = ATTACKER }, /another signer or fee payer/],
    ['a legacy message', meteora, (m) => { m.version = 'legacy'; delete m.addressTableLookups }, /a legacy transaction/],
    ['the router not last', clmm, (m) => m.instructions.push(m.instructions.splice(2, 1)[0]!), /no Carbium Router instruction last/],
    ['two router instructions', meteora, (m) => m.instructions.push({ ...m.instructions.at(-1)! }), /an instruction a swap does not need/],
    ['a venue the check does not know', clmm, (m) => { router(m)[23] = 40 }, /a venue this check does not know \(40\)/],
    ['the archived venue 16', meteora, (m) => { router(m)[23] = 16 }, /a venue this check does not know \(16\)/],
    ['a router instruction of another kind', meteora, (m) => { router(m)[0] = 0x10 }, /a router instruction of kind 16/],
    ['a loaned swap whose lender is not yours', meteora, (m) => loan(m, ATTACKER), /^a loaned swap whose lender is not yours$/],
    ['a loaned swap with no lender', meteora, (m) => { const ix = routerIx(m); ix.data = Uint8Array.from([5, ...ix.data!]); ix.accountIndices = ix.accountIndices!.slice(0, 5) }, /^a loaned swap whose lender is not yours$/],
    ['a loaned swap of a kind the check does not know', meteora, (m) => { loan(m, LENDER.meteora); router(m)[1] = 0x10 }, /a router instruction of kind 16/],
    ['a loaned swap behind a fee payer', gasless, (m) => loan(m, LENDER.gasless), /^a loaned swap behind a fee payer$/],
    ['a loaned swap in a version 1 transaction', v1sol, (m) => loan(m, LENDER.v1sol), /^a loaned swap in a version 1 transaction$/],
    ['a byte past the router instruction', meteora, (m) => { const ix = m.instructions.at(-1)!; ix.data = Uint8Array.from([...ix.data!, 0]) }, /bytes past the end of the router instruction/],
    ['an integrator fee not asked for', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, {}, false],
    ['an integrator fee above the one asked', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, { integrator: { ...integrator, bps: 10 } }],
    ['a compact leg on a venue the check does not know', clmm, (m) => compact(m, 0b101, 1, [40]), /a venue this check does not know \(40\)/],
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
  const OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', SOL0 = 1_000_000_000, RENT = 2_039_280
  // pancake is SOL in, USDC out: the swap opens the wallet's USDC account (account 2, no balance before) and pays its rent.
  const g = pancake, USDC = g.quote.outputMint, input = Number(g.quote.srcAmountIn), min = BigInt(g.quote.minAmountOut)
  const paid = [SOL0 - input - 15_000 - RENT, 0, RENT]
  // clmm is USDC in, SOL out: the router closes its temporary account to the wallet, so the output shows in lamports.
  const h = clmm, hIn = BigInt(h.quote.srcAmountIn), hOut = Number(h.quote.minAmountOut), hUsdc = h.quote.inputMint
  const spentUsdc = [tb(1, hUsdc, h.user, hIn)], noUsdc = [tb(1, hUsdc, h.user, 0n)]
  // v1sol is SOL in, USDC out in a version 1 transaction, read the same way.
  const v = v1sol, vMin = BigInt(v.quote.minAmountOut), vPaid = [SOL0 - Number(v.quote.srcAmountIn) - 15_000 - RENT, 0, RENT]
  // gasless is USDC in, SOL out behind a fee payer (account 0, its lamports unchanged): your wallet is account 1, with no SOL
  // before. The check reads token balances by owner and mint, so the scripted ones need not sit at the build's own index.
  const gl = gasless, glIn = BigInt(gl.quote.srcAmountIn), glOut = Number(gl.quote.minAmountOut), FP = 5 * SOL0, glHalf = Math.ceil((glOut + 15_000) / 2)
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

test('a loaned swap passes with your lender as the router\'s account 5, for each of the 16 by your key\'s first byte, and with no other', async () => {
  const mine = getAddressEncoder().encode(meteora.user as Address)
  for (let b = 0; b < 32; b++) {
    const user = getAddressDecoder().decode(Uint8Array.from([b, ...mine.subarray(1)]))
    const built = (lender: string, change: (m: Msg) => void = () => {}): string => {
      const m = open(meteora)
      m.staticAccounts[0] = user
      change(m)
      loan(m, lender)
      return close(m)
    }
    assert.deepEqual(swapRefusals(built(await lenderOf(ROUTER, b % 16)), check(meteora, { user })), [], `key byte ${b}`)
    assert.deepEqual(swapRefusals(built(await lenderOf(ROUTER, (b + 1) % 16)), check(meteora, { user })), ['a loaned swap whose lender is not yours'], `key byte ${b}, another lender`)
    assert.deepEqual(swapRefusals(built(await lenderOf(TEST_ROUTER, b % 16)), check(meteora, { user })), ['a loaned swap whose lender is not yours'], `key byte ${b}, the test router's lender`)
    // The compact form 3 behind the loan byte reads the same.
    assert.deepEqual(swapRefusals(built(await lenderOf(ROUTER, b % 16), (m) => compact(m, 0b101, 1, [4])), check(meteora, { user })), [], `key byte ${b}, compact`)
  }
})

test('the two loaned swaps that landed: their lender is the one the seed rule names, from a lookup table, checked in the simulation', async (t) => {
  for (const l of loans) {
    const testLender = await lenderFor(l.user, TEST_ROUTER), liveLender = await lenderFor(l.user)
    assert.ok(l.simulation.loadedAddresses!.writable.includes(testLender), `${l.name}: the chain's lender is the derived one`)
    // The live router and its lender in place of the test ones.
    const m = open(l)
    m.staticAccounts = m.staticAccounts.map((k) => (k === TEST_ROUTER ? ROUTER : k))
    const f = { ...l, transaction: close(m) }
    const sim = (change: (s: Simulation) => void = () => {}) => {
      const s = structuredClone(l.simulation)
      s.loadedAddresses!.writable = s.loadedAddresses!.writable.map((k) => (k === testLender ? liveLender : k))
      change(s)
      return rpcOk({ context: { slot: l.slot }, value: { err: null, logs: [], ...s } })
    }
    const lent = routerIx(m).accountIndices![5]!
    assert.ok(lent >= m.staticAccounts.length, `${l.name}: the lender comes from a lookup table`)
    assert.deepEqual(swapRefusals(f.transaction, check(f)), [], l.name)
    const refused = ['a loaned swap whose lender is not yours or does not end where it began']
    for (const [name, reply, want] of [
      ['as landed', sim(), []],
      ['another lender in the lookup table', sim((s) => { s.loadedAddresses!.writable = s.loadedAddresses!.writable.map((k) => (k === liveLender ? ATTACKER : k)) }), refused],
      ['the lender one lamport short after', sim((s) => { s.postBalances[lent]! -= 1 }), refused],
      ['a simulation that names no loaded accounts', sim((s) => { s.loadedAddresses = null }), refused],
    ] as Array<[string, ReturnType<typeof rpcOk>, string[]]>) {
      const s = new PlantedServer([reply])
      t.after(() => s.stop())
      assert.deepEqual(await swapBalanceRefusals(createCarbium({ endpoint: await s.start(), retry: false }).rpc, f.transaction, check(f)), want, `${l.name}: ${name}`)
    }
  }
})
