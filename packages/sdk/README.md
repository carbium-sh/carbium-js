# @carbium/sdk

The guide in your language: [Español](https://carbium.sh/es/sdk/typescript) · [日本語](https://carbium.sh/ja/sdk/typescript) · [Português](https://carbium.sh/pt/sdk/typescript) · [한국어](https://carbium.sh/ko/sdk/typescript) · [简体中文](https://carbium.sh/zh/sdk/typescript) · [Bahasa Indonesia](https://carbium.sh/id/sdk/typescript) · [Deutsch](https://carbium.sh/de/sdk/typescript) · [Français](https://carbium.sh/fr/sdk/typescript) · [Italiano](https://carbium.sh/it/sdk/typescript)

Typed TypeScript client for Carbium's Solana services on [services.carbium.sh](https://carbium.sh): JSON-RPC (every
served method, DAS included), WebSocket subscriptions, Carbon Stream (Yellowstone gRPC), quote and swap, the account
API, webhook signature checks, the DCA API on the dex and the token API. No runtime dependencies. ESM and CJS. Node
22.12 or later and browsers (Carbon Stream and Carbon Quotes are Node only).

The SDK never holds a private key, signs or sends on its own: swap and DCA calls return one unsigned transaction for
your own wallet to sign, and `sendTransaction` takes bytes you signed. Every method the SDK offers is served; what the
services do not serve is not here.

```sh
npm install @carbium/sdk
```

Deno: `deno add jsr:@carbium/sdk`. Deno takes a version once it is 24 hours old; `--minimum-dependency-age=0` after
`add` skips the wait. To update: `npm install @carbium/sdk@latest`; each version's notes are at
https://github.com/carbium-sh/carbium-js/releases.

## Quick start

A service key (`c_serv_…`) comes from the dashboard at carbium.sh. Without one, services.carbium.sh answers twelve
methods at 30 calls a minute per IP address: `quote`, `swap`, `prices`, `health` and the reads `getHealth`,
`getVersion`, `getSlot`, `getBlockHeight`, `getEpochInfo`, `getLatestBlockhash`, `isBlockhashValid` and
`getGenesisHash`. Every other call is refused with 401, which the quick start's catch prints.

```js
import { createCarbium, isCarbiumError } from '@carbium/sdk'

const carbium = createCarbium({ apiKey: process.env.CARBIUM_KEY })
try {
  const { context, value } = await carbium.rpc.getLatestBlockhash()
  console.log('blockhash', value.blockhash, 'valid until block height', value.lastValidBlockHeight, 'at slot', context.slot)
} catch (error) {
  if (!isCarbiumError(error)) throw error
  console.log(error.kind, error.httpStatus, error.code, error.reason, error.message)
}
```

## RPC, DAS and the quote plane

```ts
// Standard Solana methods and the fee extras take positional params, as on the wire.
const balance = await carbium.rpc.getBalance('So11111111111111111111111111111111111111112')
const { value: accounts } = await carbium.rpc.getMultipleAccounts([a, b], { encoding: 'base64' })
const fees = await carbium.rpc.getPriorityFeeEstimate({ accountKeys: [a], options: { recommended: true } })

// DAS methods take one object in Helius field names.
const asset = await carbium.das.getAsset({ id: mint })
const page = await carbium.das.getAssetsByOwner({ ownerAddress: owner, limit: 1000 })

// Any served method by name, typed.
const slot = await carbium.call('getSlot', [{ commitment: 'confirmed' }])

// A JSON-RPC batch (1 to 100 calls; at most two permit methods, one simulateTransaction or preflighted sendTransaction and
// two getBlock calls; DAS only with DAS; scans, getTokenLargestAccounts among them, getSupply, getLargestAccounts, the fee
// extras, getTransactionsForAddress and the quote plane never batch).
const [s, h] = await carbium.batch([{ method: 'getSlot' }, { method: 'getHealth' }])
```

Answers are plain JSON: integers above 2^53 lose their last digits, as in any JSON client. That touches lamport
totals such as `getSupply` and the rent-exempt `rentEpoch` marker (u64::MAX, still equal to `18446744073709551615` in
JavaScript); token amounts and quote-plane amounts are decimal strings and stay exact.

Token scans (`getTokenAccountsByOwner`, `getTokenAccountsByDelegate`) are billed by rows, 1 credit for 20 then 1 per row,
up to 9,981 credits; `getProgramAccounts` costs 10; a `getTransactionsForAddress` walk costs 1 plus 1 per upstream call
after the first, up to 1,025 at `limit` 1000. Name a mint, keep `limit` small, and read the method notes at https://carbium.sh/skill/rpc.md before running
one in a loop.

Quote with `quote`. The old REST path `GET /cq1/quote` is no longer offered, and with it went `carbium.cq1Quote`,
`JsonRpcTransport.cq1Quote`, the `Cq1Quote` and `Cq1QuoteParams` types and `carbium quote --rest`; to move off it, see
"Moving off `GET /cq1/quote`" in https://carbium.sh/skill/quote.md.

### Swap: quote, build, sign with your own wallet, send

With a key, the quote plane needs the account's quote module (free plan) and the quote scope on the key. With no key
it answers at the limit above.

From 1 January 2027 every quote plan has a number of quotes a month (https://carbium.sh/pricing.md). Past it, `quote`
and `prices` on the free plan answer 402 with `reason` `FREE_QUOTES_SPENT` until the 1st of the next month, 00:00 UTC,
or until you take a paid quote plan. On a paid plan they go on at up to 10 a second, once the quotes you added are used
too, and above that answer 429 `QUOTES_SPENT`. The account client's `usage.quote()` says in `month` how many are used.

```ts
const quote = await carbium.quote.quote({ src_mint: SOL, dst_mint: USDC, amount_in: '100000000', slippage_bps: 50 })
const swap = await carbium.quote.swap({ quote_id: quote.quoteId, user_pubkey: wallet.address })
// swap.transaction is one unsigned v0 transaction, base64; your wallet is its only signer.
```

A quote also takes an account cap (the transaction loads, or the router instruction lists, at most this many) and your own integrator fee:

```ts
const capped = await carbium.quote.quote({ src_mint: SOL, dst_mint: USDC, amount_in: '100000000', slippage_bps: 50, maxAccounts: 32, integrator_fee_bps: 25, integrator_fee_account: treasury })
// capped.integratorFee is { amount, feeBps, mint, account }; destAmountOut and minAmountOut are what the trader receives after it.
```

The fee is taken in the token `integratorFee.mint` names. A SOL fee goes to that wallet itself, a token fee to its
associated token account; when that is missing, the swap opens it and the trader pays its rent, once. A fee that cannot
be paid is skipped and the swap still lands: a small SOL fee to a wallet that holds no SOL is lost, so keep 0.001 SOL on
it.

A quote with no route under `maxAccounts` answers `-32055` (kind `route`): change the ask, a retry gives the same
answer.

Carbium's router fee depends on the pair: 0 between USDC and USDT and when SOL or USDC buys SPDR
(`SPDRqi64yCd5seujmhHs6sdzCkkS5BqgJ4BN3arDDWA`), 0.02% between SOL and USDC and between any other two of USDC, USDT,
PYUSD, USDG, USD1 and USDS, 0.05% for every other pair. `platformFee` in the quote names it, and is absent when no fee
is taken: also on a very small amount, and for some Token-2022 tokens.

Name the wallet that will sign with `user_pubkey`: a wallet on Carbium's fee list is quoted with no router fee
(`platformFee` absent, `feeSkipped: 'waived'`) unless you ask an integrator fee, and a buy of a token whose hook admits
only holders of a gate token this wallet lacks answers `-32098` (`error.data.code` `hook_token_gate`). `usd: true` adds `srcAmountUsd`
and `dstAmountUsd`, or `usdUnavailable`.

Check the transaction before your wallet signs it. A tampered answer can carry an instruction that takes from your
wallet, a raised input, a lowered floor, a route leg that spends more than its share, or an output paid to someone else.
`quoteRefusals` holds the quote to what you asked: the pair, the input and your slippage. `swapRefusals` reads the bytes; `swapBalanceRefusals` simulates the swap on an RPC you trust (not the one that built it)
and checks your own balances, which catches an output paid to an account that is not yours. One limit: it takes up to
1,000,000 lamports (0.001 SOL) in each account the swap opens for rent, whoever owns the account, so SOL up to that sent to
a stranger's new account passes. Sign only when all three return no reason. Add `integrator: { account, bps }` when you asked the quote for a fee (its bps is checked, not the account the
fee is paid into). Both checks read v0 and `txVersion: 1` builds. For a gasless swap into SOL, send `fee_payer` (a payer
on Carbium's list) with `swap`: the answer then carries `feePayer`, `gaslessAdvanceLamports` and
`gaslessReimburseLamports`, and the payer signs key 0, your wallet key 1. Give the checks the same payer as `feePayer`:
your repayment may return its advance plus the network and priority fees, no more.

```ts
import { createCarbium, quoteRefusals, swapBalanceRefusals, swapRefusals } from '@carbium/sdk'
const check = { user: wallet.address, quote }
const trusted = createCarbium({ endpoint: myRpc })
// asked: the params you gave quote()
const why = [...quoteRefusals(quote, asked), ...swapRefusals(swap.transaction, check), ...(await swapBalanceRefusals(trusted.rpc, swap.transaction, check))]
if (why.length) throw new Error(`not signed: ${why.join('; ')}`)
```

A swap your app pays for, on any pair: `swapSponsored` names your app's own wallet as `payer`. It covers the network
fee and the rent of every account the swap leaves open, and is not paid back; the user needs no SOL beyond the SOL
they sell. The answer says what that can cost the payer: `networkFeeLamports`, `lendLamports` (what the router borrows
from it inside the swap), `payerAccounts` (each token account it opens; that stays its owner's, the user or your
integrator fee wallet) and `payerMaxLamports`, all of it together. The payer signs key 0, the user key 1. Run both
checks before each of them signs, with `feePayer` and `repaid: false`; `maxLamportsSpent` is then the most the payer
may be out in this one swap. A user can close an account you opened and keep its rent, so limit what you pay per user
too:

```ts
import { swapRefusals, swapSponsored } from '@carbium/sdk'
const paid = await swapSponsored(carbium.quote, { quote_id: quote.quoteId, user_pubkey: user, payer: app })
const refused = swapRefusals(paid.transaction, { user, quote, feePayer: app, repaid: false, maxLamportsSpent: 5_000_000 })
```

With `@solana/kit` 8:

```ts
import { getBase64Encoder, getTransactionDecoder, signTransaction, getBase64EncodedWireTransaction } from '@solana/kit'
const tx = getTransactionDecoder().decode(getBase64Encoder().encode(swap.transaction))
const signed = await signTransaction([keyPair], tx)
const signature = await carbium.rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', skipPreflight: true })
```

With `@solana/web3.js` 3:

```ts
import { VersionedTransaction } from '@solana/web3.js'
const tx = VersionedTransaction.deserialize(Buffer.from(swap.transaction, 'base64'))
await tx.sign([keypair])
const signature = await carbium.rpc.sendTransaction(Buffer.from(tx.serialize()).toString('base64'), { encoding: 'base64', skipPreflight: true })
```

Then poll `getSignatureStatuses` and resend the same bytes until the block height passes `swap.lastValidBlockHeight`.
The SDK never retries `sendTransaction`. Quote again (never re-sign the old message) when the blockhash expires or
when `swap` answers a code that asks for a new quote (`-32095`, `-32074`, `-32081` to `-32083`, `-32096`, `-32093`).
A `-32093` at HTTP 200 is final when its `error.data.code` is `lamports_short`, `payer_absent`, `payer_not_system` or a
`token_*` code (the wallet cannot pay), and with `fee_payer` also `gasless_unsupported`, `gasless_not_to_sol` or a
`gasless_payer_*` code; `gasless_out_short` then needs a larger amount or less slippage. With `swapSponsored`,
`fee_payer_short` means the payer holds less than `payerMaxLamports` and a wallet's rent minimum (fund it), or is no plain
wallet; `integrator_fee_invalid` asks for another `integrator_fee_account`; and `gasless_out_short` means the user would keep
some SOL but less than that minimum: on a swap from SOL, sell all of it or leave the minimum. Any other code still asks for a new
quote. At HTTP 503 it is retried with backoff.

## Errors and retries

Every failure is a `CarbiumError`. Check it with `isCarbiumError(e)`, not `instanceof` (a dual ESM and CJS install can
load two copies of the class).

| Field | Meaning |
|---|---|
| `kind` | `auth`, `credits`, `rate_limit`, `request`, `upstream`, `node`, `route`, `transport`, `socket`, `stream`, `account`, `dca`, `tokens`, `webhook` |
| `httpStatus` | the HTTP status, 0 when nothing answered |
| `code` | the JSON-RPC code, an HTTP API's error string, a gRPC status or a close code |
| `reason` | the door's `error.data.reason`, a close reason or a gRPC status name |
| `retryable` | whether waiting and sending the same request can change the answer |
| `retryAfterMs` | the server's wait hint |
| `requestId` | `x-request-id`, to quote to support |
| `data` | `error.data` as served |

The retry policy is the one published at https://carbium.sh/skill/account.md ("One retry and backoff policy") and applies to every HTTP call on services.carbium.sh: wait the larger of the server's hint
(`retry-after-ms`, else `retryAfterMs` in the error's data, else `Retry-After`) and 250 ms doubling to 4 s, plus up to 250 ms of jitter; a hint is never cut, and a hint over `maxHintMs` (30 s by default) is not waited for: the error comes back at once with it in `retryAfterMs`;
at most 4 attempts unless the published row says otherwise; a 500, 502, 503 or 504 on a read is retried (a 504 once), except a 502 `response too large`, a 504 `upstream_slow` and the 503s that say no quote service stands behind the endpoint (`quote upstream not configured`, `swap upstream not configured`, `quote plane upstream not configured`). `sendTransaction`, 401, 402 (credits, or the free plan's quotes of the month, used up), 403, bad params (apart from `getTransactionsForAddress`'s `-32602` "the walk read no history", which is retried unless it names a token filter: then check the address, the commitment and the pagination token), unknown methods and every
answer marked `retryable: false` are never retried. `createCarbium({ retry: false })` turns retries off, and
`{ retry: { maxAttempts } }` lowers the attempt count. In a batch, a call that comes back with `HISTORY_INDEX_UNAVAILABLE` or `das upstream timed out`
(neither is charged) is sent again alone within the same attempts, unless the batch holds a `sendTransaction`; if it still fails, its error stays in its own result. Keys never appear in error messages, data or logs.

## WebSocket subscriptions

```ts
const socket = carbium.socket({ onReseed: ({ gap }) => reloadStateOverRpc() })
const sub = socket.accountSubscribe(pubkey, (n) => console.log(n.context.slot, n.value.lamports), { commitment: 'confirmed' })
await sub.ready
await sub.unsubscribe()
```

All nine served subscriptions have a method (`accountSubscribe`, `programSubscribe`, `logsSubscribe`,
`signatureSubscribe`, `slotSubscribe`, `rootSubscribe`, `slotsUpdatesSubscribe`, `blockSubscribe`, `priceSubscribe`).
`priceSubscribe` pushes the prices table as it changes (it needs the quote module, a quote plan with price streams and a
key with the QUOTE scope, -32001 otherwise): first the table, or the 1 to 1,000 mints you name, with its header, then
the changed rows only; about once a minute a notification carries the header again, and after a reconnect the stream
starts again with a snapshot that replaces your table. The client follows the server's close codes: it reconnects and
binds every live subscription again after 1013, 1012, 1001 and network drops, reconnects once after 1008
`credits_exhausted`, and stops with `onFatal` on a key refusal, except a first handshake refused because the plan term
ended: the account moves to Free within about a minute, so it waits a minute and tries once more. A handshake refused
where its status cannot be read (a browser, or Node's own `WebSocket`) looks like a network drop and is retried with
backoff to 30 s; pass the `ws` package to see a 401 or 403 at once. Nothing is replayed by the server after a
disconnect: `onReseed` fires after every reconnect so you re-read what you may have missed (`gap: true` after
`stream_gap_reseed_required`). `signatureSubscribe` fires once; after a reconnect, check `getSignatureStatuses`. With
no subscription left the socket closes its connection: at once after the last `unsubscribe()`, half a second later
when the last one ended by itself (the one message of `signatureSubscribe`, a refusal). So a program that waits for
one signature ends without `close()`, and the next subscribe opens the socket again.

The key travels in the `Sec-WebSocket-Protocol` handshake header by default, which works in browsers and Node. In
Node you may pass the `ws` package, 8.23.0 or later (`new CarbiumSocket({ apiKey, WebSocket: ws, carrier: 'header' })`) to use the
`x-api-key` header and see handshake refusals by status. Any key used in a browser is visible to that page's user.

## Carbon Stream (Yellowstone gRPC, Node only)

Install the stock client beside the SDK: `npm install @triton-one/yellowstone-grpc`. The key needs the grpc scope and
a plan with streams. The stream client checks the server against the system's CA certificates, not the ones Node
bundles, so a slim image such as `node:24-slim` needs the `ca-certificates` package or `SSL_CERT_FILE` set to a CA bundle.

```ts
import { CarbiumStream } from '@carbium/sdk/stream'

const stream = await CarbiumStream.connect({ apiKey })
const live = stream.subscribeWithReconnect(
  { transactions: { pool: { accountInclude: [programId], accountExclude: [], accountRequired: [], vote: false, failed: false } } },
  {
    onUpdate: (u) => { if (u.transaction) handle(u.transaction) },
    onReseed: async ({ lastSlot }) => { await reloadOverRpc() },
  },
)
// later
live.close()
```

`subscribeWithReconnect` puts the whole filter set in the first message (a filter change needs a new stream), pings
every 10 s, retries with the published waits, re-seeds through `onReseed` on `OUT_OF_RANGE` (after a wait when it comes
again within 30 s), and resumes from the last slot when the retained floor allows (a resume can replay one slot you
already saw: dedupe on `(slot, signature)`); when it cannot resume (confirmed or finalized commitment, no slot seen yet,
a floor past the last slot or one that cannot be read, or no floor at all: nothing retained to replay), it re-seeds
through `onReseed` before it goes live. A throw in `onUpdate` stops the stream: `done` rejects with a `CarbiumError`
carrying the thrown error as its `cause`. Fields the service refuses (`tokenAccounts`, cuckoo filters,
`includeUpdateParent`, `blockFooter`), a `transactionsStatus` filter that names no account and no signature
(`accountExclude` alone does not count), and a `transactions` filter that names neither and sets neither `vote` nor
`failed` are caught before any call. The seven unary calls (`getSlot`, `getBlockHeight`, `getLatestBlockhash`,
`isBlockhashValid`, `getVersion`, `ping`, `subscribeReplayInfo`) are on the same object.
`onUpdate` must not block: a reader that takes no frame for 10 s is cut.

## Carbon Quotes (quotes over gRPC, Node only)

`quote`, `swap`, `prices` and `health` over one open gRPC connection to `services.carbium.sh`, on port 443 like
every other call, with the same key and limits. Install three packages beside the SDK:

```sh
npm install @connectrpc/connect@^2.4.2 @connectrpc/connect-node@^2.4.2 @bufbuild/protobuf@^2.17.0
```

```ts
import { carbonQuotes } from '@carbium/sdk/quotes'
import { createCarbium } from '@carbium/sdk'

const carbium = createCarbium({ apiKey, fetch: carbonQuotes() })
const quote = await carbium.quote.quote({ src_mint: SOL, dst_mint: USDC, amount_in: '100000000', slippage_bps: 50 })
```

All clients of a process share one connection per endpoint. Nothing else changes: the same methods, params, answers, errors and retries. Every other call, and a quote call with a
param the gRPC contract does not know, goes over HTTP as before. Pass `carbonQuotes({ fetch })` to keep a `fetch` of your
own for those. A client with an `endpoint` of its own stays on it: give `carbonQuotes({ endpoint })` a gRPC endpoint too.
The service also answers on port 2053: `carbonQuotes({ endpoint: 'https://services.carbium.sh:2053' })`.
The contract is [quotes.proto](https://carbium.sh/proto/carbium/quotes/v1/quotes.proto).

## Webhooks

```ts
import { verifyWebhook } from '@carbium/sdk/webhooks'

// in your HTTPS handler, with the RAW body bytes (never a re-encoded JSON string)
const events = await verifyWebhook(rawBody, request.headers, process.env.CARBIUM_WEBHOOK_SECRET ?? '')
```

Standard Webhooks: HMAC-SHA256 over `webhook-id.webhook-timestamp.body` with the secret's base64 after `whsec_`,
`v1,` entries in `webhook-signature` (two during a rotation), 300 s of clock tolerance. Throws a `CarbiumError` of kind
`webhook` with reason `missing_header`, `bad_timestamp`, `stale`, `bad_secret`, `no_match` or `bad_json`. Dedupe on
`webhook-id`: it stays the same across retries.

## Account API

An account API key (`c_acct_…`, made on the dashboard) runs the account by API: service keys, webhooks, usage and
records. Calls cost no credits; 600 per 10 minutes per key.

```ts
import { CarbiumAccount } from '@carbium/sdk/account'

const account = new CarbiumAccount({ apiKey: process.env.CARBIUM_ACCOUNT_KEY ?? '' })
const keys = await account.keys.list()
const { webhook, secret } = await account.webhooks.create({ key_id: keys[0]!.key_id, url: 'https://hooks.example.com/carbium', addresses: [wallet.address] })
const result = await account.webhooks.test(webhook.webhook_id) // read result.outcome
```

Groups: `keys` (list, create, rotate, revoke, delete, rename, setScope, setCaps, setAllowlist, setLimits), `webhooks`
(list, get, deliveries, create, update, delete, rotateSecret, test), `usage` (daily, perKey, load, hourly, latency, quote),
`account` (get, balance, invoices, payments, modules, cryptoIntent, createCryptoIntent), `modules.enableFree`, `self`,
`activity`. With a full key, `createCryptoIntent` buys credits on the running paid plan in USDC or USDT: before your
wallet signs its `tx`, check it as step 3 of the crypto-intent steps at https://carbium.sh/skill/account.md says, with `blocks` in
place of `months` (its one `TransferChecked` moves the plan's `amount_minor` from `GET /v1/plans` × `blocks` × 10,000 to
the token account of Carbium's wallet as the guide prints it, never the answer's own amount or recipient). Plans,
modules, card payments and making account keys stay on the dashboard.

`usage.quote({ group: 'key' })` answers one line per day, service key and kind of call: `key_id` says which key used the
quotes, `failed_by` why calls failed (`{ lamports_short: 19 }`). `key_id` is null for a key rotated or deleted since.

Ask to work with Carbium, as on https://carbium.sh/partners. `partnerQuestions` needs no key and gives what each kind of partner is asked. The request
goes to Carbium in your name, so read it before you send it:

```ts
import { CarbiumAccount, CarbiumSession } from '@carbium/sdk/account'

const { common, kinds } = await CarbiumSession.partnerQuestions() // each question: id, label, type, required, choices
const account = new CarbiumAccount({ apiKey: process.env.CARBIUM_ACCOUNT_KEY ?? '' })
const { reference } = await account.partners.request({
  id: crypto.randomUUID(), // keep it: the same id sent again makes no second request, a changed answer needs a new one
  kind: 'other', name: 'Ada Example', email: 'ada@example.com', company: 'Example Labs', website: 'https://example.com',
  message: 'We would like to show your quotes in our app.', details: { subject: 'Quotes in our app' },
})
```

`sponsor: 'yes'` also asks for a sponsored plan, with `sponsor_plan`, `sponsor_months` and `sponsor_use`; their choices are in `common`.

A 400 names the first wrong answer in the error's `data`: `code`, `field` and `reason`.

## DCA API

```ts
import { CarbiumDca } from '@carbium/sdk/dca'

const dca = new CarbiumDca()
const quote = await dca.quote({ inputMint: USDC, outputMint: SOL, amount: '1000000' })
const build = await dca.open({ owner, inputMint: USDC, outputMint: SOL, cycles: 10, amountPerCycle: '1000000', frequency: 'daily' })
// build.txn_base64 is unsigned: sign it with the owner's wallet, then send it yourself or relay it:
const sent = await dca.send({ txn_base64: signedBase64 })
```

Reads: `quote`, `positions`, `history`, `position`, `health`. Builders: `open`, `update`, `withdraw`, `close`. `send`
relays bytes the owner signed. Server-side only: the API refuses a browser page, and the error there says so, with no code.
Elsewhere errors are kind `dca` with the API's `err` string as `code`.

Every new DCA has a signer of its own. The opening's answer names it in `signer`, and the opening puts a small SOL deposit
on it, `cost.signerDeposit`, which pays the network fee of each buy; what is left comes back when the DCA ends. For the
deposit in a quote's `cost`, pass `cycles` and `owner`. Verify the signer before the owner signs, with `keeperOf` in the DCA
guide's [check.mjs](https://carbium.io/docs/dca/check.mjs). `certified` is still accepted and changes nothing.

## Token API

```ts
import { CarbiumTokens } from '@carbium/sdk/tokens'

const tokens = new CarbiumTokens()
const sol = await tokens.lookup('So11111111111111111111111111111111111111112')
const top = await tokens.search('', { limit: 20 })
const { items, unknown } = await tokens.batch(mints) // up to 500
const src = tokens.imageUrl(mint) // for an <img>
```

Keyless, browser-friendly, 300 requests a minute per client over all routes, 180 of them for `lookup`.

## Browsers

The core works in browsers and in Cloudflare Workers with the same code: RPC, DAS, quotes, swaps and their checks, the
WebSocket, webhook checks and the token API. DAS, the WebSocket and most RPC methods need a key, as in Node, and a key used
in a page is visible to everybody who opens it. `swapBalanceRefusals` needs an RPC that takes calls from a page;
api.mainnet-beta.solana.com refuses them.

A page can read `x-request-id` and `retry-after` of an answer, not the exact `retry-after-ms`, so after a rate limit the retry
waits at least the full second `retry-after` names, unless the error's data holds a shorter hint.

`@carbium/sdk/stream`, `@carbium/sdk/quotes`, the DCA API and the account API are for servers and say so in a page.

## Limits the SDK checks before sending

Every `endpoint`, `baseUrl` and socket `url` must be `https://` or `wss://`. `http://` and `ws://` are taken only for
`localhost`, `127.x.x.x` and `[::1]`, so a stand-in on your own machine still works. Any other clear-text host, and a
URL with a user or password in it, is refused before a request or a socket is made: a key sent there would travel
unencrypted, and an answer could be changed on the way. A URL that carries a key or a token is refused the same way, in
any spelling: a key label (`c_serv_`, `c_acct_`, `whsec_`) anywhere in it, the subprotocol form `api-key.<key>`, or a
parameter whose name is or ends in `api-key`, `api_key`, `apiKey` or `token` (such as `x-api-key` or `access_token`), in
any case, also percent-encoded or split by a tab or line break; pass the key as `apiKey`, which goes in a header.
`checkEndpoint(url)` is the same check for your own code. It reads the URL only: a `fetch` of your own or a proxy set in
the environment is outside it.

Body 51,200 bytes; batch 1 to 100 calls with at most two permit methods, one call that needs a compute permit
(`simulateTransaction`, `sendTransaction` with preflight) and two `getBlock` calls (the client refuses a batch over them
before sending it, a request error with no code; the door's own answer to one is 400 `-32600` `BATCH_PERMIT_CAP`); DAS only with DAS; scans (`getTokenLargestAccounts` among them), `getSupply`,
`getLargestAccounts`, the fee extras, `getTransactionsForAddress` and the quote plane never batch; a method the services
do not serve is refused before it is sent; token `batch` up to 500 mints.

Every JSON-RPC call over HTTP names this package and its version in the header `solana-client`
(`js/@carbium/sdk@<version>`), so that we can count which versions are in use. It holds no key and nothing about your app.

MIT. Issues: https://github.com/carbium-sh/carbium-js/issues. Docs: https://carbium.sh/docs and https://carbium.sh/skill.md.
