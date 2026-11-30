// The checks before signing a swap. swapRefusals against four real unsigned swap answers (test/swaps.json: each router form
// the service lays, a concentrated-liquidity leg, a Whirlpool leg, an integrator fee) and copies of them with one thing
// changed, each refused for its own reason; swapBalanceRefusals through a client against scripted simulation answers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { getAddressDecoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder } from '@solana/kit'
import { createCarbium, swapBalanceRefusals, swapRefusals, type Quote, type SwapCheck } from '../dist/index.mjs'
import { PlantedServer, rpcOk } from './helpers/planted.ts'

interface Fixture { name: string; user: string; quote: Quote; transaction: string }
const { swaps } = JSON.parse(readFileSync(new URL('swaps.json', import.meta.url), 'utf8')) as { swaps: Fixture[] }
const [meteora, clmm, pancake, integrated] = swaps as [Fixture, Fixture, Fixture, Fixture]
const SYSTEM = '11111111111111111111111111111111', TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const ATTACKER = getAddressDecoder().decode(new Uint8Array(32).fill(9))
const integrator = { account: integrated.quote.integratorFee!.account, bps: integrated.quote.integratorFee!.feeBps }
const check = (f: Fixture, extra: Partial<SwapCheck> = {}, asked = f === integrated): SwapCheck => ({ user: f.user, quote: f.quote, ...(asked ? { integrator } : {}), ...extra })

// A compiled v0 message as kit reads it, to change one thing and write it back.
interface Ix { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }
interface Msg { version: 0 | 'legacy'; header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number }; staticAccounts: string[]; instructions: Ix[]; addressTableLookups?: unknown[] }
function open(f: Fixture): Msg {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(f.transaction))
  const m = structuredClone(getCompiledTransactionMessageDecoder().decode(t.messageBytes)) as unknown as Msg
  for (const ix of m.instructions) if (ix.data) ix.data = Uint8Array.from(ix.data)
  return m
}
function close(m: Msg, extra: number[] = []): string {
  const msg = getCompiledTransactionMessageEncoder().encode(m as never)
  return Buffer.from([m.header.numSignerAccounts, ...new Array(64 * m.header.numSignerAccounts).fill(0), ...msg, ...extra]).toString('base64')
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
const router = (m: Msg): Uint8Array => m.instructions.at(-1)!.data!
const u64 = (d: Uint8Array, at: number, v: bigint): void => new DataView(d.buffer, d.byteOffset).setBigUint64(at, v, true)

test('each real swap the service builds passes, its integrator fee included when asked', () => {
  for (const f of swaps) assert.deepEqual(swapRefusals(f.transaction, check(f)), [], f.name)
})

test('a tampered swap is refused before signing, each change for its own reason', () => {
  const cases: Array<[string, Fixture, (m: Msg) => void, RegExp, Partial<SwapCheck>?, boolean?]> = [
    ['a raised input', clmm, (m) => u64(router(m), 1, BigInt(clmm.quote.srcAmountIn) + 1n), /an input of \d+, not the quote's/],
    ['a floor one under the minimum', clmm, (m) => u64(router(m), 9, BigInt(clmm.quote.minAmountOut) - 1n), /a floor of \d+, under/],
    ['a slippage of 100%', meteora, (m) => router(m).set([0x10, 0x27], 17), /a floor of 0, under/],
    ['an added SOL transfer', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, SYSTEM), accountIndices: [0, 0], data: Uint8Array.from([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]) }), /an instruction a swap does not need/],
    ['an added token approve', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, TOKEN), accountIndices: [4, 0, 0], data: Uint8Array.from([4, 255, 255, 255, 255, 255, 255, 255, 255]) }), /an instruction a swap does not need/],
    ['a durable nonce first', clmm, (m) => m.instructions.unshift({ programAddressIndex: addKey(m, SYSTEM), accountIndices: [0, 0, 0], data: Uint8Array.from([4, 0, 0, 0]) }), /an instruction a swap does not need/],
    ['a token account created for another owner', clmm, (m) => { const at = addKey(m, ATTACKER); m.instructions.find((i) => i.data?.length === 1)!.accountIndices![2] = at }, /an instruction a swap does not need/],
    ['a priority fee of 60 SOL', clmm, (m) => u64(m.instructions[1]!.data!, 1, 10n ** 12n), /a priority fee over the cap/],
    ['a second unit price', clmm, (m) => m.instructions.unshift({ ...m.instructions[1]!, data: Uint8Array.from(m.instructions[1]!.data!) }), /a compute budget set twice/],
    ['a second signer', clmm, (m) => { m.header.numSignerAccounts = 2 }, /another signer or fee payer/],
    ['another fee payer', clmm, (m) => { m.staticAccounts[0] = ATTACKER }, /another signer or fee payer/],
    ['a legacy message', meteora, (m) => { m.version = 'legacy'; delete m.addressTableLookups }, /a legacy transaction/],
    ['the router not last', clmm, (m) => m.instructions.push(m.instructions.splice(2, 1)[0]!), /no Carbium Router instruction last/],
    ['two router instructions', meteora, (m) => m.instructions.push({ ...m.instructions.at(-1)! }), /an instruction a swap does not need/],
    ['an exact-output leg', clmm, (m) => { assert.equal(router(m)[23], 4); router(m)[24] = 0 }, /a leg on venue 4 that is not exact-input with no price limit/],
    ['a price limit on a concentrated-liquidity leg', pancake, (m) => { assert.equal(router(m)[23], 24); router(m)[25] = 1 }, /a leg on venue 24 that is not exact-input/],
    ['a price limit on a Whirlpool leg', integrated, (m) => { assert.equal(router(m)[54], 10); router(m)[63] = 1 }, /a leg on venue 10 with a price limit/],
    ['a venue the check does not know', clmm, (m) => { router(m)[23] = 40 }, /a venue this check does not know \(40\)/],
    ['the archived venue 16', meteora, (m) => { router(m)[23] = 16 }, /a venue this check does not know \(16\)/],
    ['a router instruction of another kind', meteora, (m) => { router(m)[0] = 0x10 }, /a router instruction of kind 16/],
    ['a byte past the router instruction', meteora, (m) => { const ix = m.instructions.at(-1)!; ix.data = Uint8Array.from([...ix.data!, 0]) }, /bytes past the end of the router instruction/],
    ['an integrator fee not asked for', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, {}, false],
    ['an integrator fee above the one asked', integrated, () => {}, /an integrator fee of 20 bps you did not ask for/, { integrator: { ...integrator, bps: 10 } }],
  ]
  for (const [name, f, change, reason, extra, asked] of cases) {
    const m = open(f)
    change(m)
    const why = swapRefusals(close(m), check(f, extra, asked))
    assert.ok(why.some((w) => reason.test(w)), `${name}: ${JSON.stringify(why)}`)
  }
  const m = open(meteora)
  assert.deepEqual(swapRefusals(close(m, [0]), check(meteora)), ['bytes past the end of the message'])
  assert.deepEqual(swapRefusals(Buffer.from([0x81, ...Buffer.from(meteora.transaction, 'base64').subarray(65)]).toString('base64'), check(meteora)), ['a version 1 transaction: this check reads version 0 (quote without txVersion 1)'])
  assert.deepEqual(swapRefusals(meteora.transaction.slice(0, 100), check(meteora)), ['a transaction that does not decode'])
})

test('the balance check: your output rises by the minimum and nothing else of yours falls, in one simulation', async (t) => {
  const tb = (accountIndex: number, mint: string, owner: string, amount: bigint | string) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: null, uiAmountString: '' } })
  const sim = (lamports: [number, number], pre: unknown[], post: unknown[], err: unknown = null) => rpcOk({ context: { slot: 1 }, value: { err, logs: [], preBalances: [lamports[0], 0], postBalances: [lamports[1], 0], preTokenBalances: pre, postTokenBalances: post } })
  const OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', SOL0 = 1_000_000_000
  // pancake is SOL in, USDC out: the swap creates the wallet's USDC account (no balance before) and pays its rent.
  const g = pancake, USDC = g.quote.outputMint, input = Number(g.quote.srcAmountIn), spent = SOL0 - input - 15_000 - 2_039_280
  // clmm is USDC in, SOL out: the router closes its temporary account to the wallet, so the output shows in lamports.
  const h = clmm, hIn = BigInt(h.quote.srcAmountIn), hOut = Number(h.quote.minAmountOut)
  const cases: Array<[string, Fixture, ReturnType<typeof rpcOk>, RegExp | null]> = [
    ['an honest token output', g, sim([SOL0, spent], [], [tb(2, USDC, g.user, g.quote.minAmountOut)]), null],
    ['the output paid to another wallet', g, sim([SOL0, spent], [], [tb(2, USDC, ATTACKER, g.quote.minAmountOut)]), new RegExp(`your ${USDC} rises by 0, under`)],
    ['more SOL spent than the input', g, sim([SOL0, SOL0 - 3 * input], [], [tb(2, USDC, g.user, g.quote.minAmountOut)]), /your SOL changes by -\d+ lamports, under/],
    ['another token of yours drained', g, sim([SOL0, spent], [tb(3, OTHER, g.user, 5n)], [tb(2, USDC, g.user, g.quote.minAmountOut), tb(3, OTHER, g.user, 0n)]), new RegExp(`your ${OTHER} falls by 5`)],
    ['an honest SOL output', h, sim([SOL0, SOL0 + hOut - 15_000], [tb(1, h.quote.inputMint, h.user, hIn)], [tb(1, h.quote.inputMint, h.user, 0n)]), null],
    ['more of a token input spent', h, sim([SOL0, SOL0 + hOut], [tb(1, h.quote.inputMint, h.user, hIn * 3n)], [tb(1, h.quote.inputMint, h.user, 0n)]), new RegExp(`your ${h.quote.inputMint} falls by ${hIn * 3n}, more than ${hIn}`)],
    ['a swap that fails', g, sim([1, 1], [], [], { InstructionError: [3, { Custom: 6004 }] }), /the swap fails in simulation/],
    ['an RPC with no balances', g, rpcOk({ context: { slot: 1 }, value: { err: null, logs: [] } }), /a simulation with no balances/],
  ]
  for (const [name, f, reply, reason] of cases) {
    const s = new PlantedServer([reply])
    t.after(() => s.stop())
    const why = await swapBalanceRefusals(createCarbium({ endpoint: await s.start(), retry: false }).rpc, f.transaction, check(f))
    if (reason) assert.ok(why.some((w) => reason.test(w)), `${name}: ${JSON.stringify(why)}`)
    else assert.deepEqual(why, [], name)
    const sent = JSON.parse(s.seen[0]!.body) as { method: string; params: [string, Record<string, unknown>] }
    assert.equal(sent.method, 'simulateTransaction')
    assert.deepEqual(sent.params, [f.transaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }])
  }
})
