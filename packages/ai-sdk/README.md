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

The model calls `getQuote` and answers from the live router. Any model the AI SDK supports will do. A model named as
text, as here, goes through Vercel's AI Gateway and needs `AI_GATEWAY_API_KEY`. A provider's own model object takes that
provider's key instead. This runs on ai 7. On ai 6, import `stepCountIs` in place of `isStepCount`.

## Tools

| Tool | What it does | Carbium key |
|---|---|---|
| `getQuote` | A router quote in plain token amounts: what you get, the least you get, USD values and the route | none |
| `getToken` | Finds a token by mint, symbol or name, with its decimals, USD price and daily volume | none |
| `buildTransaction` | One unsigned transaction at a fresh quote, for the user's own wallet | none |
| `getWallet` | What a wallet holds: SOL, tokens with USD values, NFTs. At most 20 tokens and 20 NFTs for each page of 100 assets | needed |
| `readSolana` | `getSlot` and `getEpochInfo` | none |
| | `getBalance`, `getAccountInfo`, `getTokenSupply`, `getTokenLargestAccounts`, `getSignaturesForAddress`, `getTransaction` | needed |

Quote amounts go in and out in the token's own units, such as `"1.5"`. `readSolana` returns raw values, such as lamports.
A token is a mint address, or `SOL`, `USDC` or `USDT`.
New coins are quoted too. When you buy one whose decimals are not known yet, the answer gives base units and the USD
value and says so. Selling one needs a key, so its decimals can be read from the chain.

To use fewer tools, pick them: `const { getQuote, getToken } = carbiumTools()`.

## Add a key

Without a key you get 30 calls a minute per IP address, and one tool call can use two of them. A free key from
[carbium.sh](https://carbium.sh) adds the wallet and account reads. For limits of your own on quotes, prices and
transactions, also add the free Quote module on the [MODULES page](https://carbium.sh/modules): a new key does not have
it. Until you do, the tools ask for quotes and prices without the key, and the `note` of each answer says so. They try the
key again every five minutes. Set the key on your server:

```sh
CARBIUM_KEY=your_service_key
```

Or pass `carbiumTools({ apiKey })`. Never put the key in a browser: anyone who opens the page can read it.

## Build a transaction

No tool holds a private key, signs or sends. Your app takes the base64 transaction from the tool result:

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

`buildTransaction` checks the bytes against the quote and the wallet you named: the signer, the router program, the input
amount, the least output at your slippage, and the fees. It throws when one differs. The bytes do not show which accounts
are paid or which tokens they hold. Simulate for that before you sign, on an RPC other than Carbium's
(`npm install @carbium/sdk`):

```ts
import { createCarbium, swapBalanceRefusals } from '@carbium/sdk'
import type { BuildAnswer } from '@carbium/ai-sdk'

const { rpc } = createCarbium({ endpoint: 'https://your-own-rpc.example' })

export const reasonsNotToSign = ({ transaction, check }: BuildAnswer): Promise<string[]> => swapBalanceRefusals(rpc, transaction, check)
```

Sign only when it returns an empty list. Before that, show the user both mint addresses, both amounts, the least they get
and the USD values: anyone can copy a symbol. Do not pair this tool with a wallet that signs on its own.

## In a chat

Pass the tools to `convertToModelMessages` as well as to `streamText`. When you pass the tools, the model gets a summary
of a built transaction. Without them, the whole transaction goes back into the prompt on every later turn.
Ask the user before anything is built. On ai 7, `toolApproval` holds `buildTransaction` until the user agrees. It does not
ask by itself: your chat page shows the request (a tool part in the state `approval-requested`) and answers it with
`addToolApprovalResponse` from `useChat`. Give `useChat` the option
`sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses`, from `ai`: without it the answer stays in the
page and nothing is built.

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

ai 6 ignores `toolApproval`. There it is `needsApproval` on the tool:

```ts
import { convertToModelMessages, stepCountIs, streamText, type UIMessage } from 'ai'
import { carbiumTools } from '@carbium/ai-sdk'

const all = carbiumTools()
const tools = { ...all, buildTransaction: { ...all.buildTransaction, needsApproval: true } }

export async function POST(request: Request): Promise<Response> {
  const { messages }: { messages: UIMessage[] } = await request.json()
  const result = streamText({
    model: 'anthropic/claude-sonnet-5.6',
    tools,
    stopWhen: stepCountIs(5),
    messages: await convertToModelMessages(messages, { tools }),
  })
  return result.toUIMessageStreamResponse()
}
```

## What the model sees

Token names and other text from the chain can carry instructions. Characters that do not show are stripped, long text is
cut, and every answer carries a note that this text is data. Keys are removed from every answer and error.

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
