# @carbium/ai-sdk

The guide in your language: [Español](https://carbium.sh/es/sdk/ai-sdk) · [日本語](https://carbium.sh/ja/sdk/ai-sdk) · [Português](https://carbium.sh/pt/sdk/ai-sdk) · [한국어](https://carbium.sh/ko/sdk/ai-sdk) · [简体中文](https://carbium.sh/zh/sdk/ai-sdk) · [Bahasa Indonesia](https://carbium.sh/id/sdk/ai-sdk) · [Deutsch](https://carbium.sh/de/sdk/ai-sdk) · [Français](https://carbium.sh/fr/sdk/ai-sdk) · [Italiano](https://carbium.sh/it/sdk/ai-sdk)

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
key again every five minutes. From 1 January 2027 every quote plan has a [number of quotes a
month](https://carbium.sh/pricing.md). Past it the free plan stops until the 1st and a paid plan slows to 10 a second; the
tool's error says which. Set the key on your server:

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

Two files in a Next.js app: a route that runs the model, and a page that asks the user before anything is built.

```sh
npm install @ai-sdk/react
```

`app/api/chat/route.ts` passes the tools to `convertToModelMessages` as well as to `streamText`. The model then gets a
summary of a built transaction. Without them, the whole transaction goes back into the prompt on every later turn.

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

`toolApproval` holds `buildTransaction` until the user answers. `app/page.tsx` shows the question, and
`sendAutomaticallyWhen` sends the answer on: without it nothing is built.

```tsx
'use client'

import { useChat } from '@ai-sdk/react'
import { lastAssistantMessageIsCompleteWithApprovalResponses, type InferUITools, type UIDataTypes, type UIMessage } from 'ai'
import type { CarbiumTools } from '@carbium/ai-sdk'

type Message = UIMessage<unknown, UIDataTypes, InferUITools<CarbiumTools>>

export default function Chat() {
  const { messages, sendMessage, addToolApprovalResponse, status, error } = useChat<Message>({
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
  })
  const asking = messages.at(-1)?.parts.some((part) => part.type === 'tool-buildTransaction' && part.state === 'approval-requested')
  return (
    <main style={{ overflowWrap: 'anywhere' }}>
      {messages.flatMap(({ id, role, parts }) => parts.map((part, i) => {
        const key = `${id}-${i}`
        if (part.type === 'text') return <p key={key}>{role}: {part.text}</p>
        if (part.type !== 'tool-buildTransaction') return null
        if (part.state === 'approval-requested') {
          const { amount, inputToken, outputToken, wallet } = part.input
          const answer = (approved: boolean) => addToolApprovalResponse({ id: part.approval.id, approved })
          return (
            <p key={key}>
              Build a transaction from {amount} {inputToken} to {outputToken} for {wallet}?
              <button onClick={() => answer(true)}>Approve</button>
              <button onClick={() => answer(false)}>Refuse</button>
            </p>
          )
        }
        if (part.state !== 'output-available') return null
        // The unsigned transaction, in base64. Simulate it, then pass it to the user's wallet to sign.
        const { transaction } = part.output
        return <p key={key}>Unsigned transaction: {transaction}</p>
      }))}
      {error && <p>{error.message}</p>}
      <form onSubmit={(event) => {
        event.preventDefault()
        sendMessage({ text: String(new FormData(event.currentTarget).get('text')) })
        event.currentTarget.reset()
      }}>
        <input name="text" required />
        <button disabled={asking || status === 'submitted' || status === 'streaming'}>Send</button>
      </form>
    </main>
  )
}
```

On ai 6 the page is the same: install `@ai-sdk/react@3`. ai 6 ignores `toolApproval`, so in the route leave it out and
set `needsApproval` on the tool. Import `stepCountIs` in place of `isStepCount`, and end with
`return result.toUIMessageStreamResponse()`.

```ts
import { carbiumTools } from '@carbium/ai-sdk'

const all = carbiumTools()
const tools = { ...all, buildTransaction: { ...all.buildTransaction, needsApproval: true } }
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
