# Carbium

Solana mainnet developer tools for Antigravity, powered by [`@carbium/mcp`](https://github.com/carbium-sh/carbium-js) (version `0.1.12` on npm) against [carbium.sh](https://carbium.sh).

This plugin is read-only by default: no tool holds a private key, signs, sends, or moves funds. Router build actions return a single unsigned transaction for the user's own wallet to inspect and sign. Every successful answer is framed inside `<carbium-data>` tags as untrusted data, errors come back as capped `[carbium-mcp] error:` results, and keys and webhook secrets are redacted from all server output and errors.

## Install

```sh
agy plugin install https://github.com/carbium-sh/carbium-js/tree/main/plugins/carbium
```

This installs the `carbium-solana-api` skill and the MCP server. The skill teaches the agent all of Carbium's Solana API: RPC, DAS, WebSocket, Carbon Stream, quote and router, webhooks and the account API. The MCP server gives it the tools below.

## Prerequisites

- Node.js `22.12` or later (`npx -y @carbium/mcp@0.1.12 --carbium-sh-only`).
- No API key is needed to start. Documentation search, router quotes, token prices, unsigned router transaction builds, and eight public Solana JSON-RPC read methods work immediately without a key (public RPC and quote calls share 30 calls per minute per IP address).

## Environment variables (optional; none are written into the plugin's files)

The bundled `mcp_config.json` starts `npx -y @carbium/mcp@0.1.12 --carbium-sh-only` (the server then lists only the carbium.sh tools below) with no `env` block, so no key is written into plugin files. The server reads the variables below from the environment Antigravity itself was started with: set them as user environment variables, or start Antigravity from a terminal that has them, then restart Antigravity. If the server does not see `CARBIUM_KEY`, it runs keyless.

| Variable | Optional | What it enables |
|---|---|---|
| `CARBIUM_KEY` | Yes | Service key (`c_serv_...`) from [carbium.sh](https://carbium.sh) for all served `carbium_rpc` read methods, `carbium_das`, and your plan limits on `carbium_swap` (quotes then need the key's quote scope and the account's Quote module). Any other value stops the server at start. |
| `CARBIUM_ACCOUNT_KEY` | Yes | Account API key (`c_acct_...`) for read-only `carbium_account` telemetry. Any other value stops the server at start. |
| `CARBIUM_MCP_ALLOW_WRITES` | Yes | Set to `1` alongside a `CARBIUM_ACCOUNT_KEY` to list `carbium_account_write` (each change requires a full-access key with its write scope). Left unset by default. |

For agents running with a service key, create a dedicated key with per-key caps in the Carbium CLI or dashboard.

## Included tools (`carbium.sh`)

| Tool | Key | What it does |
|---|---|---|
| `carbium_docs_search` | None | Searches Carbium's own guide for methods, limits, errors, and retry rules. |
| `carbium_rpc` | None for 8 public methods; `CARBIUM_KEY` for all served read methods | Runs served Solana JSON-RPC read methods (`sendTransaction` is not offered). Keyless public methods: `getHealth`, `getVersion`, `getSlot`, `getBlockHeight`, `getEpochInfo`, `getLatestBlockhash`, `isBlockhashValid`, `getGenesisHash`. |
| `carbium_swap` | None (30 calls/min/IP); once `CARBIUM_KEY` is set, that key with the quote scope and the account's Quote module | Fetches router `quote`, `prices`, `health`, or `build` (one unsigned router transaction for `user_pubkey`; with `fee_payer`, a payer on Carbium's list, a gasless router transaction into SOL that the payer and the wallet both sign, returning `feePayer`, `gaslessAdvanceLamports`, and `gaslessReimburseLamports`). |
| `carbium_das` | `CARBIUM_KEY` | Queries ten DAS methods using Helius-compatible field names (1 credit per call). |
| `carbium_account` | `CARBIUM_ACCOUNT_KEY` | Reads account status, balance, keys, usage (daily, per key, load, hourly, latency, quote), webhooks, modules, invoices, payments, crypto intents, and activity. |
| `carbium_account_write` | `CARBIUM_ACCOUNT_KEY` and `CARBIUM_MCP_ALLOW_WRITES=1`; each change needs a full-access key with its write scope | Opt-in account mutations (webhook pause/resume/test, key caps/limits/scope/allowlist, enable free module plan). Caps, scope and allowlist replace the whole list; an empty cap list or allowlist is refused. Disabled by default. |

Costly RPC queries (`getTokenAccountsByOwner` or `ByDelegate` without a mint, and full `getBlock`) report their credit cost and require `confirm_cost: true`.

## Example workflows

- "Check the current Solana slot and cluster health on Carbium" (keyless `carbium_rpc`: `getSlot`, `getHealth`).
- "Get a Solana router quote for 1 SOL to USDC and explain the route" (keyless `carbium_swap` quote).
- "Search the Carbium docs for rate limits and error retry rules" (`carbium_docs_search`).

## Links

- Documentation: https://carbium.sh/docs
- SDKs and tools: https://carbium.sh/sdk
- Source and issues: https://github.com/carbium-sh/carbium-js
