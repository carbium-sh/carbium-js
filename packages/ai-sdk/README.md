# @carbium/ai-sdk

Live Solana quotes in your [AI SDK](https://ai-sdk.dev) app, with one line of tools. No Carbium key and no sign-up.

```sh
npm install @carbium/ai-sdk ai zod
```

```ts
import { generateText, isStepCount } from 'ai'
import { carbiumTools } from '@carbium/ai-sdk'

const { text } = await generateText({
  model: 'anthropic/claude-sonnet-5.6',
  tools: carbiumTools(),
  stopWhen: isStepCount(5),
  prompt: 'How much USDC would 1 SOL get right now?',
})

console.log(text)
```

The model calls `getQuote` and answers from the live router. Use any model the AI SDK supports; only the model provider
needs its own key. This runs on ai 7. On ai 6, import `stepCountIs` in place of `isStepCount`; the rest is the same.

## Tools

| Tool | What it does | Carbium key |
|---|---|---|
| `getQuote` | A router quote in plain token amounts: what you get, the least you get, USD values and the route | none |
| `getToken` | Finds a token by mint, symbol or name, with its decimals, USD price and daily volume | none |
| `buildTransaction` | One unsigned transaction at a fresh quote, for the user's own wallet | none |
| `getWallet` | What a wallet holds: SOL, tokens with USD values, NFTs | needed |
| `readSolana` | `getSlot` and `getEpochInfo` | none |
| | `getBalance`, `getAccountInfo`, `getTokenSupply`, `getTokenLargestAccounts`, `getSignaturesForAddress`, `getTransaction` | needed |

Amounts go in and out in the token's own units, such as `"1.5"`. A token is a mint address, or `SOL`, `USDC` or `USDT`.
New coins are quoted too. When a coin's decimals are not known yet, the answer gives base units and the USD value and
says so.

To use fewer tools, pick them: `const { getQuote, getToken } = carbiumTools()`.

## Add a key

Without a key you get 30 calls a minute per IP address, and one tool call can use two of them. A free key from
[carbium.sh](https://carbium.sh) gives you limits of your own and the wallet and account reads. Set it on your server:

```sh
CARBIUM_KEY=your_service_key
```

Or pass `carbiumTools({ apiKey })`. Never put the key in a browser: anyone who opens the page can read it.

## Build a transaction

No tool holds a private key, signs or sends. `buildTransaction` checks the transaction against its quote and the wallet
you named, and throws when they differ. Your app takes the base64 transaction from the tool result and hands it to the
user's wallet:

```ts
import { generateText, isStepCount } from 'ai'
import { carbiumTools } from '@carbium/ai-sdk'

const wallet = 'the wallet address of your user'

const { steps } = await generateText({
  model: 'anthropic/claude-sonnet-5.6',
  tools: carbiumTools(),
  stopWhen: isStepCount(5),
  prompt: `Build a transaction that sells 0.1 SOL for USDC from the wallet ${wallet}`,
})

for (const result of steps.flatMap((step) => step.toolResults)) {
  if (!result.dynamic && result.toolName === 'buildTransaction') console.log(result.output.transaction)
}
```

Show the user both amounts and their USD values before they sign. Do not pair this tool with a wallet that signs on its
own.

## In a chat

Pass the tools to `convertToModelMessages` as well as to `streamText`. When you pass the tools, the model gets a summary
of a built transaction. Without them, the whole transaction goes back into the prompt on every later turn.
`toolApproval` asks the user before anything is built.

```ts
import { convertToModelMessages, createUIMessageStreamResponse, isStepCount, streamText, toUIMessageStream, type UIMessage } from 'ai'
import { carbiumTools } from '@carbium/ai-sdk'

const tools = carbiumTools()

export async function POST(request: Request): Promise<Response> {
  const { messages }: { messages: UIMessage[] } = await request.json()
  const result = streamText({
    model: 'anthropic/claude-sonnet-5.6',
    tools,
    toolApproval: { buildTransaction: 'user-approval' },
    stopWhen: isStepCount(5),
    messages: await convertToModelMessages(messages, { tools }),
  })
  return createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream }) })
}
```

## What the model sees

Token names and other text from the chain can carry instructions. Hidden characters are stripped, long text is cut, and
every answer carries a note that this text is data. Keys are removed from every answer and error.

## Options

| Option | Default |
|---|---|
| `apiKey` | the `CARBIUM_KEY` environment variable |
| `endpoint` | `https://services.carbium.sh` |
| `tokensUrl` | `https://tokens.carbium.io` |
| `fetch` | the global `fetch` |

It needs Node 22.12 or later and is ESM only. For live streams, including Carbon Stream, use
[`@carbium/sdk`](https://www.npmjs.com/package/@carbium/sdk).

## Privacy and support

Privacy policy: https://carbium.sh/privacy. Support: support@carbium.sh.

MIT. Issues: https://github.com/carbium-sh/carbium-js/issues.
