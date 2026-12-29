# carbium-js

Carbium's JavaScript and TypeScript packages for Solana on [services.carbium.sh](https://carbium.sh):

| Package | What it is |
|---|---|
| [`@carbium/sdk`](packages/sdk) | Typed client for RPC, DAS, WebSocket subscriptions, Carbon Stream (Yellowstone gRPC), quote and swap, the account API, webhook signature checks, the DCA API and the token API |
| [`carbium`](packages/cli) | The command line: sign in, service keys, RPC and DAS by method name, quotes and unsigned swap builds, prices, WebSocket and Carbon Stream tails, webhooks, usage, DCA and token lookups |
| [`@carbium/mcp`](packages/mcp) | An MCP server for Claude Code, Cursor, VS Code, Codex and any MCP client: RPC reads, DAS, quotes, prices, unsigned swap and DCA builds, token lookups, Carbium's docs and the account API |
| [`@carbium/ai-sdk`](packages/ai-sdk) | Tools for the AI SDK: live quotes, token prices and unsigned transactions with no key, wallet holdings and RPC reads with one |

Docs: https://carbium.sh/docs. The machine-readable guide is https://carbium.sh/skill.md.

Install them from npm:

```sh
npm install @carbium/sdk      # the SDK, also on JSR: deno add jsr:@carbium/sdk
npm install @carbium/ai-sdk ai zod   # the tools for the AI SDK
npm install -g carbium        # the command line; binaries, Homebrew and Scoop: https://carbium.sh/sdk/cli
npx -y @carbium/mcp           # the MCP server, started by your MCP client: https://carbium.sh/sdk/mcp
```

Add the MCP server to your editor:

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=carbium&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjYXJiaXVtL21jcCJdfQ==)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Carbium-0098FF?style=flat-square)](https://insiders.vscode.dev/redirect/mcp/install?name=carbium&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40carbium%2Fmcp%22%5D%7D)
[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=carbium&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40carbium%2Fmcp%22%5D%7D)

It answers quotes, prices, token data, the docs search and eight Solana read methods without a key, at up to 30 calls a
minute per IP address. Keys from [carbium.sh](https://carbium.sh) go into its environment and add the rest:

| Tool | What it does | Key |
|---|---|---|
| `carbium_docs_search` | searches Carbium's own guide: methods, limits, errors | none |
| `carbium_tokens` | token names, symbols, decimals, logos and volume | none |
| `carbium_dca` | recurring buys: reads, and unsigned transactions to open, change or close a plan | none |
| `carbium_swap` | quotes, prices, and one unsigned swap transaction for your own wallet | none |
| `carbium_rpc` | Solana read methods | none for eight of them, `CARBIUM_KEY` for all |
| `carbium_das` | the coins and NFTs a wallet holds, and asset data | `CARBIUM_KEY` |
| `carbium_account` | usage, keys, webhooks and invoices of your account | `CARBIUM_ACCOUNT_KEY` |

The setup for each client and every option: https://github.com/carbium-sh/carbium-js/tree/main/packages/mcp

Each package has its own version and its own releases. Nothing here holds a private key, signs or sends: swap and DCA
builds return an unsigned transaction for your own wallet.

## Development

```sh
pnpm install
pnpm build
pnpm test
```

`pnpm install` sets `core.hooksPath` to `hooks`, whose pre-push hook runs `scripts/leak-check.sh` on every pushed ref.
Versions are bumped and releases cut by the maintainers only; a GitHub release tagged `sdk-vX.Y.Z`, `cli-vX.Y.Z`,
`mcp-vX.Y.Z` or `ai-sdk-vX.Y.Z` publishes that package.

## Privacy and support

Privacy policy: https://carbium.sh/privacy. Support: support@carbium.sh.

MIT.
