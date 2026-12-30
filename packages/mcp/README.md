# @carbium/mcp

The guide in your language: [Español](https://carbium.sh/es/sdk/mcp) · [日本語](https://carbium.sh/ja/sdk/mcp) · [Português](https://carbium.sh/pt/sdk/mcp) · [한국어](https://carbium.sh/ko/sdk/mcp) · [简体中文](https://carbium.sh/zh/sdk/mcp) · [Bahasa Indonesia](https://carbium.sh/id/sdk/mcp) · [Deutsch](https://carbium.sh/de/sdk/mcp) · [Français](https://carbium.sh/fr/sdk/mcp) · [Italiano](https://carbium.sh/it/sdk/mcp)

An MCP server for Carbium's Solana services on [services.carbium.sh](https://carbium.sh), for Claude Code, Claude
Desktop, Cursor, VS Code, Codex and any MCP client. It runs on `@carbium/sdk`: Solana JSON-RPC reads by method name,
DAS, swap quotes and prices, unsigned swap and DCA transactions, token metadata, Carbium's own documentation, and the
account API (usage, keys, webhooks). Read-only by design: no tool holds a key, signs, sends or moves funds; swap and DCA
tools return one unsigned transaction for the user's own wallet. Every answer is wrapped as untrusted data, and keys
never appear in any output.

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=carbium&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjYXJiaXVtL21jcCJdfQ==)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Carbium-0098FF?style=flat-square)](https://insiders.vscode.dev/redirect/mcp/install?name=carbium&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40carbium%2Fmcp%22%5D%7D)
[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=carbium&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40carbium%2Fmcp%22%5D%7D)

```sh
npx -y @carbium/mcp
```

Works without a key for the docs search, token data and DCA reads, and for quotes, prices and eight Solana read methods
at up to 30 calls a minute per IP address. Add a free key from [carbium.sh](https://carbium.sh) for the rest.

It runs on Node 22.12 or later. `npx -y @carbium/mcp` takes the newest version at each start; a container runs the tag
it names, so change the tag to update. Each version's notes are at https://github.com/carbium-sh/carbium-js/releases.

## Add it to your client

The key goes in the server's environment, never in a URL. Without any key five tools work: the three on the
public hosts, and `carbium_swap` and the public methods of `carbium_rpc` at 30 calls a minute per IP address. Each client
reads its own file and its own variable syntax. A variable your client cannot fill in counts as no key, and the server
says so on stderr.

Claude Code, from the command line:

```sh
claude mcp add carbium --env CARBIUM_KEY="$CARBIUM_KEY" -- npx -y @carbium/mcp
```

Claude Code, a shared `.mcp.json` at the project root, reading `CARBIUM_KEY` from your environment:

```json
{
  "mcpServers": {
    "carbium": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@carbium/mcp"],
      "env": { "CARBIUM_KEY": "${CARBIUM_KEY:-}" }
    }
  }
}
```

Claude Desktop, `claude_desktop_config.json` (in `~/Library/Application Support/Claude/` on macOS,
`%APPDATA%\Claude\` on Windows, `~/.config/Claude/` on Linux). This file expands no variables, so the key is written
in it:

```json
{
  "mcpServers": {
    "carbium": {
      "command": "npx",
      "args": ["-y", "@carbium/mcp"],
      "env": { "CARBIUM_KEY": "your c_serv_ key" }
    }
  }
}
```

Cursor, `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project), where a variable is written `${env:NAME}`:

```json
{
  "mcpServers": {
    "carbium": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@carbium/mcp"],
      "env": { "CARBIUM_KEY": "${env:CARBIUM_KEY}" }
    }
  }
}
```

VS Code with Copilot, `.mcp.json` at the workspace root or `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "carbium": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@carbium/mcp"],
      "env": { "CARBIUM_KEY": "${CARBIUM_KEY:-}" },
      "tools": ["*"]
    }
  }
}
```

An existing `.vscode/mcp.json`, the format of VS Code's deprecated Local harness, takes the same entry under a
top-level `servers` key, with the variable written `${env:CARBIUM_KEY}`.

Codex, `~/.codex/config.toml`, where `env_vars` forwards the variable from your environment:

```toml
[mcp_servers.carbium]
command = "npx"
args = ["-y", "@carbium/mcp"]
env_vars = ["CARBIUM_KEY"]
```

Gemini CLI, as an extension that asks for both keys when you install it (either may stay empty) and keeps them as
hidden settings:

```sh
gemini extensions install https://github.com/carbium-sh/carbium-js
```

Antigravity, as a plugin that also carries the `carbium-solana-api` skill:

```sh
agy plugin install https://github.com/carbium-sh/carbium-js/tree/main/plugins/carbium
```

In a container (ghcr.io), for clients that run one: `-i`, never `-t`; add `-e CARBIUM_ACCOUNT_KEY` for the account
tools. It runs as a non-root user and works with `--read-only`.

```json
{
  "mcpServers": {
    "carbium": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "CARBIUM_KEY", "ghcr.io/carbium-sh/carbium-mcp:0.1.20"],
      "env": { "CARBIUM_KEY": "${CARBIUM_KEY:-}" }
    }
  }
}
```

| Variable | What it is | Tools it enables |
|---|---|---|
| none | | `carbium_docs_search`, `carbium_tokens`, `carbium_dca`; `carbium_swap` and the public methods of `carbium_rpc`, at 30 calls a minute per IP address |
| `CARBIUM_KEY` | a service key (`c_serv_…`) from the carbium.sh dashboard | every method of `carbium_rpc`, `carbium_das`, `carbium_swap`. For quotes at your plan's limits add the free Quote module on [the MODULES page](https://carbium.sh/modules): a new key does not have it, and until then `carbium_swap` asks without the key and says so once. From 1 January 2027 every quote plan has a [number of quotes a month](https://carbium.sh/pricing.md) |
| `CARBIUM_ACCOUNT_KEY` | an account API key (`c_acct_…`) | `carbium_account`, `carbium_partner` |
| `CARBIUM_MCP_ALLOW_WRITES=1` | with an account key of full access | `carbium_account_write` |

Started with the argument `--carbium-sh-only`, the server lists and describes only the carbium.sh tools: `carbium_tokens`
and `carbium_dca` are left out, and no instruction or description names them. Without it, every tool above is listed.

## Strands Agents

[Strands Agents](https://strandsagents.com) starts this server through its own MCP client and gives its tools to your
agent. `npx` runs the server, so the machine needs Node 22.12 or later for Python too. The examples need no Carbium key
and no model: they list the tools and ask for a quote, 1 SOL to USDC.

Python (`pip install strands-agents`):

```python
from mcp import StdioServerParameters, stdio_client
from strands import Agent
from strands.tools.mcp import MCPClient

carbium = MCPClient(lambda: stdio_client(
    StdioServerParameters(command="npx", args=["-y", "@carbium/mcp"])
))

agent = Agent(tools=[carbium])
print(agent.tool_names)
print(agent.tool.carbium_swap(
    action="quote",
    src_mint="So11111111111111111111111111111111111111112",
    dst_mint="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount_in=1_000_000_000,
))
```

TypeScript (`npm install @strands-agents/sdk @modelcontextprotocol/client`):

```ts
import { Agent, McpClient } from '@strands-agents/sdk'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const carbium = new McpClient({
  transport: () => new StdioClientTransport({ command: 'npx', args: ['-y', '@carbium/mcp'] }),
})

const agent = new Agent({ tools: [carbium] })
await agent.initialize()
console.log(agent.tools.map((tool) => tool.name))
const quote = await agent.tool.carbium_swap!.invoke({
  action: 'quote',
  src_mint: 'So11111111111111111111111111111111111111112',
  dst_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  amount_in: 1_000_000_000,
})
console.log(JSON.stringify(quote))
await carbium.disconnect()
```

With a [model provider](https://strandsagents.com/docs/user-guide/sdk/model-providers/) set up, ask in plain words:
`agent("How much USDC do I get for 1 SOL?")` in Python, `await agent.invoke('How much USDC do I get for 1 SOL?')` in
TypeScript, before the disconnect.

The MCP client does not pass your shell's own variables on to the server, so hand it the key yourself: add
`env={"CARBIUM_KEY": os.environ["CARBIUM_KEY"]}` to `StdioServerParameters` (with `import os`), or
`env: { CARBIUM_KEY: process.env.CARBIUM_KEY! }` beside `args` in TypeScript.

## Tools

| Tool | What it does | Key |
|---|---|---|
| `carbium_docs_search` | searches Carbium's own guide (carbium.sh/skill.md, its area files and llms.txt, and the DCA guide unless `--carbium-sh-only`): methods, limits, errors, retry rules | none |
| `carbium_tokens` | token names, symbols, decimals, logos and volume: lookup, search, batch, image_url | none |
| `carbium_dca` | DCA reads (quote, positions, history, position, health) and unsigned builds (open, update, withdraw, close); every new DCA has a signer of its own, and a quote counts its SOL deposit with `cycles` and `owner` | none |
| `carbium_rpc` | any served Solana JSON-RPC read method with positional params; `sendTransaction` is not offered | service; none for `getHealth`, `getVersion`, `getSlot`, `getBlockHeight`, `getEpochInfo`, `getLatestBlockhash`, `isBlockhashValid`, `getGenesisHash` |
| `carbium_das` | the ten DAS methods with one params object (Helius field names) | service |
| `carbium_swap` | quote (with `user_pubkey`, a wallet on Carbium's fee list is quoted with no router fee; `usd` true adds the USD values; `dex` pins up to 64 venue labels; `maxAccounts` caps the accounts; `integrator_fee_bps` with `integrator_fee_account` adds your own fee), prices, health, and `build`: one unsigned swap transaction for `user_pubkey`; with `fee_payer` (a payer on Carbium's list), a gasless swap into SOL that the payer and the wallet both sign, its answer carrying `feePayer`, `gaslessAdvanceLamports` and `gaslessReimburseLamports` | none, or service (Quote module and quote scope) |
| `carbium_account` | whoami, overview, balance, keys_list, usage (daily, per key, load, hourly, latency, quote), webhooks, modules, invoices, payments, crypto_intent, activity | account |
| `carbium_partner` | the questions of [carbium.sh/partners](https://carbium.sh/partners), and one request: your client shows you the whole text, and it goes to Carbium in your name only when you accept it there | account |
| `carbium_account_write` | webhook pause, resume and test; key caps, limits, scope and allowlist (each replaces the whole list; an empty cap list or allowlist, or a range wider than /8 (IPv4) or /16 (IPv6), is refused); enable a free module plan. Listed as destructive | account, full access, writes on |

Costly shapes state their cost and need `confirm_cost: true`: `getTokenAccountsByOwner` or `ByDelegate` without a
mint (up to 9,981 credits) and a full `getBlock`. `getTransactionsForAddress` takes at most 10 rows in `full` and 100
otherwise, so a walk holds at most 101 credits. The gate lowers that row count and refuses the other costly shapes. Lists are cut to `limit` (default 20, at most 100) and every answer to 60,000 characters.
DAS lists and `getTransactionsForAddress` are asked for no more rows than that, so with `page` the pages count by the rows
shown; when `params` asked for more, or for no number, a full answer says in `truncated` that more may follow. The `next`, `cursor`
or `paginationToken` of a cut list stands after the last record shown, so following it reads every record. A list paged by
number has none, and in a cut answer of full transactions in base64 the `paginationToken` is the service's own: there the
`truncated` note says that records were passed over, and to ask again with a smaller `limit`.

### What the model sees

Every data answer starts with a fixed note that the strings inside come from the chain or third parties and are data,
not instructions, followed by the JSON inside `<carbium-data>` tags. `structuredContent` carries the same data with a
short untrusted-data note, and over 60,000 characters only that note and a hint to narrow the call. When the server has
something to tell you itself, it stands above that note as "From Carbium" and in `structuredContent` as `carbium`.
Hidden characters are stripped from every string before keys are redacted, and free-text fields (names, symbols,
descriptions, URIs, memos, log lines) are capped. Failures come back as `isError` results with the service's kind, code, reason, request id, the error data fields the guide tells a caller to act
on (code, why, direct_why, message, known_dex, min_amount_in, max_amount_in, max_out, min_out_atoms, srcAmountUsd,
usdUnavailable, contextSlot, gate_mint, gate_min, holding, gate_decimals, and a 501's field, value and served) and one hint; a swap refusal the guide calls final says that quoting
again does not help. Keys, account keys and webhook secrets are
redacted from every byte that leaves the server, errors included.

### A capped key for an agent

Give an agent its own service key and cap it from the CLI or the dashboard, so a runaway loop costs little. The CLI
needs a full-access sign-in, and refuses a write without `--allow-writes`:

```sh
carbium login --email you@example.com --full
carbium modules enable quote --plan free --allow-writes   # once per account, before a key can have the quote scope
carbium keys create --name mcp-agent --scope rpc,quote --save-as agent --allow-writes
carbium keys caps <id> --set write_send=deny --set compute=deny --set gpa=1 --set scan=1 --set range=1 --set bounded_disk=2 --allow-writes
```

Token scans cannot be capped per key: the account's credits are the ceiling, so an agent belongs on its own account or
one with a small balance.

## Hosted later

The same tools will run at carbium.sh/mcp over streamable HTTP with the key as a request header. That route is a
separate release; this package is stdio only.

## Privacy and support

Privacy policy: https://carbium.sh/privacy. Support: support@carbium.sh.

MIT. Issues: https://github.com/carbium-sh/carbium-js/issues.
