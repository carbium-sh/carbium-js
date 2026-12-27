// The code in the three packages' READMEs: every ts and js block type-checks against the built SDK under the cookbook's
// strict options (tsc), with what the text around it assumes declared from DECLARES; every json block parses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SDK = fileURLToPath(new URL('..', import.meta.url))
const PACKAGES = ['sdk', 'cli', 'mcp']

const C = `import type { Carbium, ResultOf } from '@carbium/sdk'; declare const carbium: Carbium`
/** What each block assumes from the text around it, keyed by the block's first line. The block itself is never edited. */
const DECLARES: Record<string, string> = {
  "import { createCarbium, isCarbiumError } from '@carbium/sdk'": '',
  '// Standard Solana methods and the fee extras take positional params, as on the wire.': `${C}; declare const a: string, b: string, mint: string, owner: string`,
  "const capped = await carbium.quote.quote({ src_mint: SOL, dst_mint: USDC, amount_in: '100000000', slippage_bps: 50, maxAccounts: 32, integrator_fee_bps: 25, integrator_fee_account: treasury })": `${C}; declare const SOL: string, USDC: string, treasury: string`,
  "const quote = await carbium.quote.quote({ src_mint: SOL, dst_mint: USDC, amount_in: '100000000', slippage_bps: 50 })": `${C}; import type { KeyPairSigner } from '@solana/kit'; declare const SOL: string, USDC: string, wallet: KeyPairSigner`,
  "import { createCarbium, quoteRefusals, swapBalanceRefusals, swapRefusals } from '@carbium/sdk'": `${C}; import type { KeyPairSigner } from '@solana/kit'; declare const asked: import('@carbium/sdk').QuoteParams, wallet: KeyPairSigner, quote: ResultOf<'quote'>, swap: ResultOf<'swap'>, myRpc: string`,
  "import { swapRefusals, swapSponsored } from '@carbium/sdk'": `${C}; declare const quote: ResultOf<'quote'>, user: string, app: string`,
  "import { getBase64Encoder, getTransactionDecoder, signTransaction, getBase64EncodedWireTransaction } from '@solana/kit'": `${C}; import type { generateKeyPair } from '@solana/kit'; declare const swap: ResultOf<'swap'>, keyPair: Awaited<ReturnType<typeof generateKeyPair>>`,
  "import { VersionedTransaction } from '@solana/web3.js'": `${C}; import type { Keypair } from '@solana/web3.js'; declare const swap: ResultOf<'swap'>, keypair: Keypair`,
  'const socket = carbium.socket({ onReseed: ({ gap }) => reloadStateOverRpc() })': `${C}; declare const pubkey: string; declare function reloadStateOverRpc(): void`,
  "import { CarbiumStream } from '@carbium/sdk/stream'": 'declare const apiKey: string, programId: string; declare function handle(tx: unknown): void; declare function reloadOverRpc(): Promise<void>',
  "import { carbonQuotes } from '@carbium/sdk/quotes'": 'declare const apiKey: string, SOL: string, USDC: string',
  "import { verifyWebhook } from '@carbium/sdk/webhooks'": `import type { IncomingMessage } from 'node:http'; declare const rawBody: Uint8Array, request: IncomingMessage`,
  "import { CarbiumAccount } from '@carbium/sdk/account'": `import type { KeyPairSigner } from '@solana/kit'; declare const wallet: KeyPairSigner`,
  "import { CarbiumAccount, CarbiumSession } from '@carbium/sdk/account'": '',
  "import { CarbiumDca } from '@carbium/sdk/dca'": 'declare const USDC: string, SOL: string, owner: string, signedBase64: string',
  "import { CarbiumTokens } from '@carbium/sdk/tokens'": 'declare const mints: string[], mint: string',
  "import { Agent, McpClient } from '@strands-agents/sdk'": '',
}

/** What a block uses of a library this repository does not install, as its published types have it (@strands-agents/sdk 1.30.0, @modelcontextprotocol/client 2.6.0). */
const OUTSIDE = `declare module '@strands-agents/sdk' {
  export class McpClient { constructor(options: { transport: () => unknown }); disconnect(): Promise<void> }
  export class Agent {
    constructor(options: { tools: McpClient[] })
    readonly tools: { name: string }[]
    readonly tool: Record<string, { invoke(args: Record<string, unknown>): Promise<unknown> }>
    initialize(): Promise<void>
  }
}
declare module '@modelcontextprotocol/client/stdio' {
  export class StdioClientTransport { constructor(server: { command: string; args?: string[]; env?: Record<string, string> }) }
}
`

interface Block { pkg: string; line: number; lang: string; code: string }

/** Every fenced block of each README; line is the README line of the block's first code line. */
const blocks: Block[] = PACKAGES.flatMap((pkg) => {
  const out: Block[] = []
  let open: Block | undefined
  readFileSync(join(SDK, '..', pkg, 'README.md'), 'utf8').split('\n').forEach((l, i) => {
    const fence = /^```(\w*)\s*$/.exec(l)
    if (!fence) {
      if (open) open.code += l + '\n'
    } else if (open) {
      out.push(open)
      open = undefined
    } else open = { pkg, line: i + 2, lang: fence[1] ?? '', code: '' }
  })
  if (open) throw new Error(`packages/${pkg}/README.md:${open.line - 1}: a fence that never closes (or a fence form this parser does not read before it)`)
  return out
})

test('every ts and js block of the three READMEs type-checks against the built SDK under the cookbook strict options', (t) => {
  const dir = mkdtempSync(join(SDK, 'test', '.readme-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const unused = new Set(Object.keys(DECLARES))
  for (const b of blocks.filter((x) => /^(ts|js|typescript|javascript)$/.test(x.lang))) {
    const first = b.code.split('\n')[0] ?? ''
    const declares = DECLARES[first]
    assert.ok(declares !== undefined, `packages/${b.pkg}/README.md:${b.line} is a block with no DECLARES entry: add one keyed by its first line, ${first}`)
    unused.delete(first)
    writeFileSync(join(dir, `${b.pkg}-${b.line}.ts`), `${declares}\n${b.code}export {}\n`)
  }
  assert.deepEqual([...unused], [], 'DECLARES entries that no README block starts with')
  const compilerOptions = { target: 'es2023', lib: ['es2023'], module: 'nodenext', moduleResolution: 'nodenext', strict: true, noUncheckedIndexedAccess: true, verbatimModuleSyntax: true, erasableSyntaxOnly: true, skipLibCheck: true, noEmit: true, types: ['node'] }
  writeFileSync(join(dir, 'outside.d.ts'), OUTSIDE)
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['*.ts'] }))
  const r = spawnSync(join(SDK, 'node_modules', '.bin', 'tsc'), ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' })
  // file line 1 holds the declares, so file line n is README line (block line + n - 2)
  const out = `${r.stdout}${r.stderr}`.replace(/[^\s(]*\b(\w+)-(\d+)\.ts\((\d+),(\d+)\)/g, (_m, pkg: string, start: string, l: string, c: string) => `packages/${pkg}/README.md:${Number(start) + Number(l) - 2}:${c}`)
  assert.equal(r.status, 0, out || String(r.error))
})

test('the two signing blocks of the SDK README sign: run with a throwaway key on a made-up unsigned transaction, nothing sent', async (t) => {
  // A type check does not see a missing await: web3.js 3 signs asynchronously and serialize() does not wait for it.
  const dir = mkdtempSync(join(SDK, 'test', '.readme-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { generateKeyPair } = await import('@solana/kit')
  const { Keypair } = await import('@solana/web3.js')
  const kit = await generateKeyPair()
  const web3 = await Keypair.generate()
  const signers = [
    { from: '@solana/kit', name: 'keyPair', key: kit, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', kit.publicKey)) },
    { from: '@solana/web3.js', name: 'keypair', key: web3, publicKey: web3.publicKey.toBytes() },
  ]
  for (const s of signers) {
    const block = blocks.find((b) => b.pkg === 'sdk' && b.code.includes(`from '${s.from}'`))
    assert.ok(block, `packages/sdk/README.md has no block that imports ${s.from}`)
    // One signature (all zero), then a v0 message: header, one account (the signer), blockhash, no instructions, no tables.
    const unsigned = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from([0x80, 1, 0, 0, 1]), s.publicKey, Buffer.alloc(32), Buffer.from([0, 0])])
    const lines = block.code.split('\n')
    const file = join(dir, `sign-${s.name}.mjs`)
    writeFileSync(file, [...lines.filter((l) => l.startsWith('import ')), `export default async function ({ carbium, swap, ${s.name} }) {`, ...lines.filter((l) => !l.startsWith('import ')), '}'].join('\n'))
    let wire = ''
    const carbium = { rpc: { sendTransaction: async (sent: string) => { wire = sent; return 'not sent' } } }
    const run = (await import(pathToFileURL(file).href)).default
    await run({ carbium, swap: { transaction: unsigned.toString('base64') }, [s.name]: s.key })
    const bytes = Buffer.from(wire, 'base64')
    const pub = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(s.publicKey).toString('base64url') } })
    assert.ok(verify(null, bytes.subarray(65), pub, bytes.subarray(1, 65)), `packages/sdk/README.md:${block.line}: the block sends a transaction its key has not signed`)
  }
})

test('every json block of the three READMEs parses', () => {
  const json = blocks.filter((b) => b.lang === 'json')
  assert.ok(json.length > 0, 'no json block found')
  for (const b of json) assert.doesNotThrow(() => JSON.parse(b.code), `packages/${b.pkg}/README.md:${b.line}`)
})

test('each README names the Node its package.json engines field asks for, and no other', () => {
  for (const pkg of PACKAGES) {
    const engines = (JSON.parse(readFileSync(join(SDK, '..', pkg, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node
    assert.match(engines, /^>=\d+(\.\d+)*$/, `packages/${pkg}/package.json engines.node is ${engines}`)
    const want = engines.slice(2)
    const named = [...readFileSync(join(SDK, '..', pkg, 'README.md'), 'utf8').matchAll(/\bNode(?:\.js)?\s+(\d+(?:\.\d+)*)/g)].map((m) => m[1])
    assert.ok(named.length > 0, `packages/${pkg}/README.md names no Node version; engines.node asks for ${engines}`)
    for (const v of named) assert.equal(v, want, `packages/${pkg}/README.md says Node ${v}, engines.node asks for ${engines}`)
  }
})
