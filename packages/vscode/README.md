<p align="center">
  <img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-1-quote.webp" width="880" alt="A request file in the editor. One click on Run above a quote request, and the quote opens beside the file in plain words: amount out, minimum out, route, price impact and router fee.">
</p>

**Ask Solana from a file and read the answer beside it.** RPC, DAS, quotes, prices, live subscriptions and the gRPC stream, with every number exact. You need no key to start.

[Get started](#get-started) | [Docs](https://carbium.sh/docs) | [Free key](https://carbium.sh)

The guide in your language: [Español](https://carbium.sh/es/sdk/vscode) · [日本語](https://carbium.sh/ja/sdk/vscode) · [Português](https://carbium.sh/pt/sdk/vscode) · [한국어](https://carbium.sh/ko/sdk/vscode) · [简体中文](https://carbium.sh/zh/sdk/vscode) · [Bahasa Indonesia](https://carbium.sh/id/sdk/vscode) · [Deutsch](https://carbium.sh/de/sdk/vscode) · [Français](https://carbium.sh/fr/sdk/vscode) · [Italiano](https://carbium.sh/it/sdk/vscode)

## Get started

1. Open the Carbium panel in the side bar and choose **Open a sample request file**.
2. Click **Run** above a request, or press Ctrl+Enter (Cmd+Enter on a Mac) inside it. The answer opens beside your file.
3. For accounts, DAS and live views, get a free key at [carbium.sh](https://carbium.sh) and add it with **Carbium: Set or Remove Keys**.

## Pick a method, and its params write themselves

<img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-2-complete.webp" width="880" alt="Typing a few letters of a method name under the question: What does this wallet hold? The list shows getAssetsByOwner, and Enter fills in the request with its params.">

A `.carbium.jsonc` file is a list of requests. The editor knows 78 methods over RPC, DAS, quotes, live subscriptions and Carbon Stream, and it marks a wrong param before you send anything.

```jsonc
[
  { "method": "getSlot" },
  { "method": "prices", "params": { "mints": ["So11111111111111111111111111111111111111112"] } }
]
```

- Your params are sent exactly as written. A u64 such as `18446744073709551615` comes back whole, where most JSON tools round it.
- Comments and trailing commas are fine, and the file can live in your repository: keys never go in it.

## A quote in plain words

```text
// Quote         1 SOL to USDC
// Amount out    60.563838 USDC
// Minimum out   60.261018 USDC, at 0.50% slippage
// Route         m-dlmm 100%
// Price impact  0.00% below market value, fees included
// Router fee    0.0002 SOL, 0.02%
```

It stands above the full JSON. If the answer is for another pair, takes more than you asked or allows more slippage, the first line says not to use it.

The `swap` method builds one unsigned transaction for your own wallet from a quote. The extension never signs or sends.

## Watch it live

<img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-3-live.webp" width="880" alt="A click on Run live above slotSubscribe. Slots arrive at the top of the list while messages, bytes and credits count up. A click on Stop ends it.">

Click **Run live** on any of the nine WebSocket subscriptions and see messages, bytes and credits count as they arrive. It stops when you click **Stop**, when you close the tab, and by itself at 1,000 messages or 5 MiB.

## Take a transaction apart

<img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-4-inspect.webp" width="880" alt="The signature of a payment, selected in a log file. A right click, Inspect Address or Signature, and the payment opens beside it: 0.25 USDC, from which wallet, to which wallet.">

Select an address or a signature in any file and choose **Inspect Address or Signature** from the menu of the right mouse button, or paste one into the command of the same name. A transaction opens with who gave and who got: a line for each balance that changed, up to six, with SOL, USDC and USDT by name and other coins by their address. It opens recent transactions, once they are final. Wallets, token accounts and mints open decoded too.

## Carbon Stream in the editor

Carbon Stream is our Yellowstone gRPC stream. In a request file its method is `carbonStream`, its params are the filters, and there is nothing to install on any system.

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

To build your own, **Carbium: New Carbon Stream Client** opens a TypeScript client with reconnect and resume built in. That client needs Node 22.18 or later, on macOS or linux-x64.

## Your account in the side bar

<img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-5-panel.webp" width="880" alt="The Carbium panel with sample data: quotes ready, the plan, credits left and used, and a webhook with its latest deliveries.">

With a Read only account key the panel shows your plan, your credits, the use of each key, and every webhook with its latest deliveries.

## Ask your editor's chat

The extension brings the Carbium MCP server to the editor's chat, read only: docs search, RPC reads and quotes. Ask it for the price of a token or what a method costs. Turn it off by setting `carbium.mcp.enabled` to `off`.

Your keys join when the editor's chat starts the server from this extension. A chat that starts it another way gets the calls that need no key. In some editors the server is off until you set `carbium.mcp.enabled` to `on`; there it runs without your keys.

**Carbium: Search Docs** searches the same guide by hand: methods, limits, error codes and retry rules.

## What needs a key

| What | Key |
|---|---|
| `getHealth`, `getSlot`, `getVersion`, `getBlockHeight`, `getEpochInfo`, `getLatestBlockhash`, `isBlockhashValid`, `getGenesisHash` | none |
| `quote`, `swap`, `prices`, `health` | none; with a key, your account needs the free Quote module |
| Search Docs | none |
| Every other RPC method, all DAS methods, live views, Inspect | a service key (`c_serv_`) |
| `carbonStream` | a service key with the `grpc` scope, on the DEV plan or above |
| Plan, usage and webhooks in the panel | a Read only account key (`c_acct_`) |

- Calls with no key share 30 calls a minute per IP address.
- From 1 January 2027 every quote plan has a [number of quotes a month](https://carbium.sh/pricing.md).
- A service key spends the account's credits. The extension asks before a request that can cost many.
- The extension reads only: it does not send transactions, change webhooks or make keys. It refuses an account key that can change your account.
- Carbon Stream and webhooks need the DEV plan or above, and live prices need a quote plan that has them.

## Your keys stay yours

- Keys are kept in the editor's secret storage and nowhere else: not in settings, files or logs. **Set or Remove Keys** deletes them.
- Answers are not saved to disk. Only the files you save are.
- In a folder you have not trusted, your keys are not used.
- There is no telemetry. The extension calls only `services.carbium.sh` and `carbium.sh`: when you run a request, a live view or a stream, inspect, search the docs, set a key or open the panel, and when your editor's chat uses the Carbium tools.
- [Privacy policy](https://carbium.sh/privacy)

## Links

[Docs](https://carbium.sh/docs) | [All SDKs and tools](https://carbium.sh/sdk) | [Source](https://github.com/carbium-sh/carbium-js) | [Report a problem](https://github.com/carbium-sh/carbium-js/issues)
