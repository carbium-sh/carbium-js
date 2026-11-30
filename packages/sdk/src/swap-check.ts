/**
 * Checks of the unsigned transaction `swap` returns, before your wallet signs it. A tampered answer can carry an instruction
 * that takes from your wallet, a raised input, a lowered floor, a route leg that spends more than its share, or an output
 * paid to an account that is not yours; sign only when both checks return no reason.
 * @module
 */
import type { RpcApi } from './rpc/client.ts'
import type { Quote } from './rpc/types.ts'

/** What the swap must do: the quote it was built from, and the wallet that signs. */
export interface SwapCheck {
  /** The wallet that signs and pays, base58. */
  user: string
  /** The quote the swap was built from. */
  quote: Pick<Quote, 'srcAmountIn' | 'minAmountOut' | 'inputMint' | 'outputMint'>
  /** The least output you accept, in the output token's base units. Default: the quote's minAmountOut. */
  minAmountOut?: string | bigint
  /**
   * Only when you asked the quote for an integrator fee: the wallet you named and the bps you asked. Any other bps, or a fee
   * you did not ask for, is refused, and one create of that wallet's token account is allowed. Which account the router pays
   * the fee into is not checked (the router does not check it either): a tampered answer could pay your fee to someone else,
   * at no cost to the trader.
   */
  integrator?: { account: string; bps: number }
  /** The most priority fee to pay, in lamports. Default 420,000: the service's highest price at the most compute. */
  maxPriorityLamports?: number | bigint
  /**
   * The most lamports the wallet may spend beyond a SOL input, the network fee and the rent of the accounts the swap opens
   * (a venue's own charges). Default 10,000,000 (0.01 SOL). A SOL output gets no allowance: it must reach your minimum.
   */
  maxLamportsSpent?: number | bigint
}

const SOL = 'So11111111111111111111111111111111111111112'
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function fromBase58(s: string): Uint8Array {
  let n = 0n
  for (const c of s) {
    const i = B58.indexOf(c)
    if (i < 0) throw new TypeError(`not base58: ${s}`)
    n = n * 58n + BigInt(i)
  }
  const out: number[] = []
  for (; n > 0n; n >>= 8n) out.unshift(Number(n & 255n))
  for (const c of s) {
    if (c !== '1') break
    out.unshift(0)
  }
  return Uint8Array.from(out)
}
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean => !!a && a.length === b.length && a.every((x, i) => x === b[i])
const ROUTER = fromBase58('cqXpiki8fwAWY72xtzqPLmstzf3MZ4kjJBhRatZrWMs')
const ATA = fromBase58('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const BUDGET = fromBase58('ComputeBudget111111111111111111111111111111')

/** A refusal that ends the parse: what follows cannot be read. */
class Stop extends Error {}

class Reader {
  b: Uint8Array
  pos = 0
  constructor(b: Uint8Array) {
    this.b = b
  }
  take(n: number): Uint8Array {
    if (this.pos + n > this.b.length) throw new Stop('a transaction that does not decode')
    return this.b.subarray(this.pos, (this.pos += n))
  }
  u8(): number {
    return this.take(1)[0]!
  }
  /** n bytes, little-endian. */
  le(n: number): bigint {
    const s = this.take(n)
    let v = 0n
    for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(s[i]!)
    return v
  }
  /** Solana's compact-u16, shortest form only, as the runtime reads it. */
  shortvec(): number {
    let v = 0
    for (let i = 0; i < 3; i++) {
      const b = this.u8()
      v |= (b & 0x7f) << (7 * i)
      if (!(b & 0x80)) {
        if ((i > 0 && b === 0) || (i === 2 && b > 3)) throw new Stop('a transaction that does not decode')
        return v
      }
    }
    throw new Stop('a transaction that does not decode')
  }
}

/** A transaction's signers, keys and instructions; fee is the priority fee a version 1 transaction sets in its config. */
interface Message { signatures: number; header: number[]; keys: Uint8Array[]; ixs: Array<{ p: number; a: number[]; d: Uint8Array }>; fee?: bigint }

/**
 * A version 0 transaction (its signatures, then the message) or a version 1 one (the message, then its signatures), read to
 * its last byte.
 */
function message(transaction: string): Message {
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(transaction), (c) => c.charCodeAt(0))
  } catch {
    throw new Stop('a transaction that does not decode')
  }
  const r = new Reader(bytes)
  if (bytes[0] === 0x81) return messageV1(r)
  const signatures = r.shortvec()
  r.take(64 * signatures)
  const prefix = r.u8()
  if (prefix !== 0x80) throw new Stop(prefix < 0x80 ? 'a legacy transaction' : `a message of version ${prefix & 0x7f}`)
  const header = [r.u8(), r.u8(), r.u8()]
  const keys = Array.from({ length: r.shortvec() }, () => r.take(32))
  r.take(32) // the blockhash
  const ixs = Array.from({ length: r.shortvec() }, () => ({ p: r.u8(), a: Array.from(r.take(r.shortvec())), d: r.take(r.shortvec()) }))
  for (let n = r.shortvec(); n > 0; n--) {
    r.take(32)
    r.take(r.shortvec())
    r.take(r.shortvec())
  }
  if (r.pos !== bytes.length) throw new Stop('bytes past the end of the message')
  return { signatures, header, keys, ixs }
}

/**
 * Version 1: the version byte, header, config mask, blockhash, instruction and key counts, keys, the config values the mask
 * names, each instruction's program, account count and data length, then their accounts and data, then a signature per
 * signer. It has no lookup tables, and the runtime ignores compute budget instructions in it.
 */
function messageV1(r: Reader): Message {
  r.u8()
  const header = [r.u8(), r.u8(), r.u8()]
  const mask = Number(r.le(4))
  // Bits 0 and 1 together: the priority fee in lamports (u64). Bits 2, 3 and 4: the compute, loaded-data and heap limits (u32).
  if (mask > 31 || (mask & 3) === 1 || (mask & 3) === 2) throw new Stop('a transaction config this check does not know')
  r.take(32) // the blockhash
  const count = r.u8()
  const keys = Array.from({ length: r.u8() }, () => r.take(32))
  const fee = mask & 3 ? r.le(8) : 0n
  for (const bit of [4, 8, 16]) if (mask & bit) r.take(4)
  const heads = Array.from({ length: count }, () => ({ p: r.u8(), n: r.u8(), len: Number(r.le(2)) }))
  const ixs = heads.map(({ p, n, len }) => ({ p, a: Array.from(r.take(n)), d: r.take(len) }))
  r.take(64 * header[0]!)
  if (r.pos !== r.b.length) throw new Stop('bytes past the end of the transaction')
  return { signatures: header[0]!, header, keys, ixs, fee }
}

// The router's venues (cqxp-pid route.rs) by the bytes of their leg fields. Venues 3, 4, 24 and 25 (concentrated liquidity)
// and 10 and 32 (Whirlpool) carry an exact-output flag or a price limit and are read field by field. 16 was never built.
const EMPTY = new Set([0, 1, 2, 5, 6, 7, 8, 9, 11, 12, 13, 14, 28, 29, 30, 31, 33, 36, 37])
const CLMM = new Set([3, 4, 24, 25])
const WHIRLPOOL = new Set([10, 32])
const FIELDS: Record<number, number> = { 15: 2, 17: 3, 18: 2, 19: 3, 20: 2, 21: 2, 22: 2, 23: 2, 26: 1, 27: 2, 34: 2, 35: 1, 38: 1, 39: 1 }

/** One leg of a full route body: its venue and fields, then percent, input index, output index and last-percent flag. */
function leg(r: Reader, why: string[]): void {
  const venue = r.u8()
  if (CLMM.has(venue)) {
    const exactIn = r.u8(), limit = r.le(16)
    r.le(8)
    if (exactIn !== 1 || limit !== 0n) why.push(`a leg on venue ${venue} that is not exact-input with no price limit`)
  } else if (WHIRLPOOL.has(venue)) {
    r.le(8)
    const limit = r.le(16)
    r.take(2)
    if (r.u8() !== 0) for (let n = Number(r.le(4)); n > 0; n--) r.take(2)
    if (limit !== 0n) why.push(`a leg on venue ${venue} with a price limit`)
  } else if (FIELDS[venue] !== undefined) r.take(FIELDS[venue])
  else if (!EMPTY.has(venue)) throw new Stop(`a leg on a venue this check does not know (${venue})`)
  r.take(5)
}

/** The router instruction's terms: tag, input, floor, legs and integrator fee. */
function route(d: Uint8Array, check: SwapCheck, why: string[]): void {
  const r = new Reader(d)
  const tag = r.u8()
  let input: bigint, out: bigint, slippage: bigint, integrator: number | undefined
  if (tag === 0x03) {
    // Compact: [flags][in][quoted out][slippage][legs] then the integrator bps on flag bit 3, then a venue byte per leg, with
    // a direction byte for Whirlpool and a hop count for 38; its legs are exact-input with no price limit by construction.
    const flags = r.u8()
    input = r.le(8)
    out = r.le(8)
    slippage = r.le(2)
    const legs = r.u8()
    if (flags & 0b1000) integrator = Number(r.le(2))
    for (let i = 0; i < legs; i++) {
      const venue = r.u8()
      if (WHIRLPOOL.has(venue) || venue === 38) r.u8()
      else if (!EMPTY.has(venue) && !CLMM.has(venue)) throw new Stop(`a leg on a venue this check does not know (${venue})`)
    }
  } else if (tag === 0x01 || tag === 0x02 || tag === 0x04) {
    input = r.le(8)
    out = r.le(8)
    slippage = r.le(2)
    for (let n = Number(r.le(4)); n > 0; n--) leg(r, why)
    r.take(4) // WSOL used, WSOL in, platform fee bps
    if (tag === 0x04) integrator = Number(r.le(2))
    if (tag !== 0x01) r.u8() // middle accounts
  } else throw new Stop(`a router instruction of kind ${tag}`)
  if (r.pos !== d.length) throw new Stop('bytes past the end of the router instruction')
  if (input !== BigInt(check.quote.srcAmountIn)) why.push(`an input of ${input}, not the quote's ${check.quote.srcAmountIn}`)
  const want = BigInt(check.minAmountOut ?? check.quote.minAmountOut)
  const floor = (out * (10000n - (slippage > 10000n ? 10000n : slippage))) / 10000n
  if (floor < want) why.push(`a floor of ${floor}, under ${want}`)
  if (integrator !== undefined && integrator !== check.integrator?.bps) why.push(`an integrator fee of ${integrator} bps you did not ask for`)
}

/**
 * The reasons not to sign, from the transaction's bytes alone: a version 0 or 1 transaction your wallet alone signs and pays
 * for, a priority fee of at most the cap (set by one compute-unit limit and one price in version 0, by the config in
 * version 1), idempotent creates of your own token accounts (and one of the integrator's when you asked a fee), and one
 * Carbium Router instruction, last, with the quote's input, a floor at least your minimum, legs that spend exactly their
 * share, and no fee you did not ask for. Empty means none.
 */
export function swapRefusals(transaction: string, check: SwapCheck): string[] {
  const why: string[] = []
  try {
    const m = message(transaction)
    const key = (i: number): Uint8Array | undefined => m.keys[i] // a loaded account is not known from the bytes
    if (m.signatures !== 1 || m.header[0] !== 1 || m.header[1] !== 0 || !same(key(0), fromBase58(check.user))) why.push('another signer or fee payer')
    let limit = 1_400_000n, price = 0n, limits = 0, prices = 0, routers = 0, integratorCreates = 0
    m.ixs.forEach((ix, n) => {
      const program = key(ix.p), d = ix.d
      // An idempotent token account create that you pay for: yours, or (once, when you asked a fee) the integrator's.
      const create = same(program, ATA) && d.length === 1 && d[0] === 1 && ix.a.length === 6 && ix.a[0] === 0
      const budget = m.fee === undefined && same(program, BUDGET) && !ix.a.length
      if (budget && d.length === 5 && d[0] === 2) {
        limit = new Reader(d.subarray(1)).le(4)
        limits++
      } else if (budget && d.length === 9 && d[0] === 3) {
        price = new Reader(d.subarray(1)).le(8)
        prices++
      } else if (create && ix.a[2] === 0) {
        // yours
      } else if (create && check.integrator && same(key(ix.a[2]!), fromBase58(check.integrator.account)) && integratorCreates === 0) {
        integratorCreates++
      } else if (same(program, ROUTER) && n === m.ixs.length - 1) {
        routers++
        route(d, check, why)
      } else why.push(`an instruction a swap does not need (instruction ${n})`)
    })
    if (routers !== 1) why.push('no Carbium Router instruction last')
    if (limits > 1 || prices > 1) why.push('a compute budget set twice')
    if ((m.fee ?? (limit * price + 999_999n) / 1_000_000n) > BigInt(check.maxPriorityLamports ?? 420_000)) why.push('a priority fee over the cap')
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    why.push(e.message)
  }
  return why
}

/**
 * The reasons not to sign, from one simulation of the transaction on an RPC you trust: it fails, its fee payer is not you,
 * your output rises by less than your minimum, your input token falls by more than the quote's input, another token of yours
 * falls, or your SOL (the network fee and the rent of the accounts the swap opens set aside) falls by more than a SOL input
 * plus maxLamportsSpent. It catches an output paid to an account that is not yours, which the bytes cannot show. Simulate on
 * an RPC other than the one that built the swap: the same party could lie in both.
 */
export async function swapBalanceRefusals(rpc: Pick<RpcApi, 'simulateTransaction'>, transaction: string, check: SwapCheck): Promise<string[]> {
  let payer: Uint8Array | undefined
  try {
    payer = message(transaction).keys[0]
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    return [e.message]
  }
  if (!same(payer, fromBase58(check.user))) return ['another signer or fee payer']
  const { value: v } = await rpc.simulateTransaction(transaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' })
  if (v.err) return [`the swap fails in simulation: ${JSON.stringify(v.err)}`]
  const pre = v.preBalances, post = v.postBalances
  if (!pre || !post || !v.preTokenBalances || !v.postTokenBalances || v.fee == null) return ['a simulation with no balances: simulate on an RPC that returns them']
  // Your net change per mint; native SOL and wrapped SOL together under SOL's mint. Account 0 is the fee payer, you; your SOL
  // gets back the network fee and the rent of each account the swap opens, so what is left is what the swap itself moved.
  let sol = BigInt(post[0]!) - BigInt(pre[0]!) + BigInt(v.fee)
  post.forEach((lamports, i) => {
    if (i > 0 && pre[i] === 0 && lamports > 0) sol += BigInt(lamports)
  })
  const change = new Map<string, bigint>([[SOL, sol]])
  for (const [sign, list] of [[-1n, v.preTokenBalances], [1n, v.postTokenBalances]] as const) {
    for (const b of list) if (b.owner === check.user) change.set(b.mint, (change.get(b.mint) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount))
  }
  const { inputMint, outputMint } = check.quote, input = BigInt(check.quote.srcAmountIn), floor = BigInt(check.minAmountOut ?? check.quote.minAmountOut)
  const got = (mint: string): bigint => change.get(mint) ?? 0n
  const why: string[] = []
  const solLeast = outputMint === SOL ? floor : -BigInt(check.maxLamportsSpent ?? 10_000_000) - (inputMint === SOL ? input : 0n)
  if (got(SOL) < solLeast) why.push(`your SOL changes by ${got(SOL)} lamports, under ${solLeast}`)
  if (outputMint !== SOL && got(outputMint) < floor) why.push(`your ${outputMint} rises by ${got(outputMint)}, under ${floor}`)
  if (inputMint !== SOL && got(inputMint) < -input) why.push(`your ${inputMint} falls by ${-got(inputMint)}, more than ${input}`)
  for (const [mint, d] of change) if (d < 0n && mint !== inputMint && mint !== SOL) why.push(`your ${mint} falls by ${-d}`)
  return why
}
