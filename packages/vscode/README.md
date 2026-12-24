# Carbium

Run Solana RPC, DAS, quote and price requests from a file and read the answer beside it, with every integer exact.
Watch live subscriptions and Carbon Stream, inspect any address or signature, and see your Carbium usage and webhooks, all in the editor.

No key is needed to start: open the Carbium panel, choose **Open a sample request file** and click **Run** above a request.

## Request files

A `.carbium.jsonc` file is a list of requests. Each one has a **Run** link above it, and the answer opens beside the file.

```jsonc
[
  { "method": "getSlot" },
  { "method": "prices", "params": { "mints": ["So11111111111111111111111111111111111111112"] } }
]
```

- The editor completes and checks every method and its params: 78 methods over RPC, DAS, quotes, live subscriptions and Carbon Stream.
- Your params are sent exactly as written. Answers keep every number as the service sent it, so a u64 such as `18446744073709551615` stays whole.
- Comments and trailing commas are fine, and the file can live in your repo: keys never go in it.

## Quotes you can read

A `quote` shows the amount out, the minimum out, the route with each market and its share, the price impact and the router fee, as plain text above the JSON. If the service answers another pair, a larger input or a minimum below your slippage, the first line says not to use the quote.

```text
// Quote         1 SOL to USDC
// Amount out    59.841373 USDC
// Minimum out   59.542166 USDC, at 0.50% slippage
// Route         m-dlmm 56%, pancakeswap-v3 44%
// Price impact  0.00% below market value, fees included
// Router fee    0.0005 SOL, 0.05%
```

The `swap` method builds one unsigned transaction for your own wallet from a quote. The extension never signs or sends.

## Live views

Click **Run live** on any of the nine WebSocket subscriptions, or on a Carbon Stream request. The view counts messages, bytes and credits as they arrive.
It stops when you click **Stop**, when you close its tab, and by itself at 1,000 messages or 5 MiB received.

## Inspect an address or signature

Put the cursor on an address or a transaction signature, or paste one, and run **Carbium: Inspect Address or Signature**. Accounts, token accounts, mints and transactions open decoded.

## Search the docs

**Carbium: Search Docs** searches the Carbium guide: methods, limits, error codes and retry rules.

## The panel

The Carbium panel shows whether quotes are ready. With a Read only account key it also shows your plan, credits, usage per key, and each webhook with its latest deliveries.

## Carbon Stream

Watch the Yellowstone gRPC stream in the editor, on any system and with nothing to install. The method is `carbonStream`, and its params are the filters:

```jsonc
[
  { "method": "carbonStream", "params": { "accounts": { "mine": { "account": ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"] } } } }
]
```

- It needs the DEV plan or above, and a service key with the `grpc` scope.
- It uses port 9443 and HTTP/2, which your firewall or proxy must let through. In a remote window the stream leaves from the remote machine.
- A filter field it does not know is refused before anything is sent, with the nearest real name.
- It asks before a filter that costs 10 credits to start. Whole programs, all transactions, blocks and entries need the BUSINESS plan.
- After five lost connections in a row, or when nothing arrives for 45 seconds, it stops and says why.

To build your own, **Carbium: New Carbon Stream Client** opens a TypeScript client with reconnect and resume built in. That client runs on macOS and linux-x64.

## AI chat

The extension offers the Carbium MCP server to the editor's chat, read only: docs search, RPC reads and quotes. Turn it off by setting `carbium.mcp.enabled` to `off`. Your keys join when the editor's chat starts the server from this extension. A chat that starts it another way gets the calls that need no key.

In some editors the server is off until you set `carbium.mcp.enabled` to `on`. There it runs without your keys: docs search, quotes, prices and the RPC calls that need no key.

## Keys and limits

| What | Key |
|---|---|
| `getHealth`, `getSlot`, `getVersion`, `getBlockHeight`, `getEpochInfo`, `getLatestBlockhash`, `isBlockhashValid`, `getGenesisHash` | none |
| `quote`, `swap`, `prices`, `health` | none; with a key, your account needs the free Quote module |
| Search Docs | none |
| Every other RPC method, all DAS methods, live views, Inspect | a service key (`c_serv_`) |
| `carbonStream` | a service key with the `grpc` scope, on the DEV plan or above |
| Plan, usage and webhooks in the panel | a Read only account key (`c_acct_`) |

- Calls with no key share 30 calls a minute per IP address.
- A service key spends the account's credits. The extension asks before a request that can cost many.
- The extension reads only: it does not send transactions, change webhooks or make keys. It refuses an account key that can change your account.
- Carbon Stream and webhooks need the DEV plan or above, and live prices need a quote plan that has them.

A free key comes from [carbium.sh](https://carbium.sh). Add it with **Carbium: Set or Remove Keys**.

## Privacy

- Keys are kept in the editor's secret storage and nowhere else: not in settings, files or logs. **Set or Remove Keys** deletes them.
- Answers are not saved to disk. Only the files you save are.
- In a folder you have not trusted, your keys are not used.
- There is no telemetry. The extension calls only `services.carbium.sh` and `carbium.sh`: when you run a request, a live view or a stream, inspect, search the docs, set a key or open the panel, and when your editor's chat uses the Carbium tools.
- [Privacy policy](https://carbium.sh/privacy)

## Links

[Docs](https://carbium.sh/docs) | [All SDKs and tools](https://carbium.sh/sdk) | [Source and issues](https://github.com/carbium-sh/carbium-js)
