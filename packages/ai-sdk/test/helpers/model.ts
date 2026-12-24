import * as ai7 from 'ai'
import * as ai6 from 'ai6'
import { MockLanguageModelV4 } from 'ai/test'
import { MockLanguageModelV3 } from 'ai6/test'
import type { CarbiumTools } from '@carbium/ai-sdk'

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }
const call = (toolName: string, input: object) => ({
  content: [{ type: 'tool-call' as const, toolCallId: 'c1', toolName, input: JSON.stringify(input) }],
  finishReason: { unified: 'tool-calls' as const, raw: undefined }, usage, warnings: [],
})
const done = { content: [{ type: 'text' as const, text: 'done' }], finishReason: { unified: 'stop' as const, raw: undefined }, usage, warnings: [] }

export interface Run {
  /** The tool's result as the app gets it, or the message of its error. */
  output: any
  error: string | undefined
  /** What the model was sent after the tool ran. */
  prompt: string
  /** Every byte of the run: steps, results and all model calls. */
  all: string
}

/** A scripted model calls one tool, then answers. */
export async function run(major: 6 | 7, tools: CarbiumTools, toolName: string, input: object, { abortSignal, approval }: { abortSignal?: AbortSignal; approval?: boolean } = {}): Promise<Run> {
  const signal = abortSignal ? { abortSignal } : {}
  const held = approval ? { ...tools, buildTransaction: { ...tools.buildTransaction, needsApproval: true } } : tools
  const script = [call(toolName, input), done]
  const model = major === 7 ? new MockLanguageModelV4({ doGenerate: script }) : new MockLanguageModelV3({ doGenerate: script })
  const result =
    major === 7
      ? await ai7.generateText({ model: model as MockLanguageModelV4, tools, prompt: 'go', stopWhen: ai7.isStepCount(5), ...signal, ...(approval ? { toolApproval: { buildTransaction: 'user-approval' as const } } : {}) })
      : await ai6.generateText({ model: model as MockLanguageModelV3, tools: held as unknown as ai6.ToolSet, prompt: 'go', stopWhen: ai6.stepCountIs(5), ...signal })
  const parts = result.steps.flatMap((s) => s.content as Array<{ type: string; output?: unknown; error?: unknown }>)
  const error = parts.find((p) => p.type === 'tool-error')?.error
  return {
    output: parts.find((p) => p.type === 'tool-result')?.output,
    error: error === undefined ? undefined : error instanceof Error ? error.message : String(error),
    prompt: JSON.stringify(model.doGenerateCalls[1]?.prompt),
    all: JSON.stringify([result.steps, model.doGenerateCalls.map((c) => c.prompt)], (_k, v: unknown) => (v instanceof Error ? { message: v.message, stack: v.stack, cause: v.cause } : v)),
  }
}

/** A scripted model that never stops calling: how many times it is asked before the loop ends, and how many calls failed. */
export async function runaway(tools: CarbiumTools): Promise<{ calls: number; errors: number }> {
  const model = new MockLanguageModelV4({ doGenerate: async () => call('readSolana', { method: 'getSlot' }) })
  const { steps } = await ai7.generateText({ model, tools, prompt: 'go', stopWhen: ai7.isStepCount(5) })
  return { calls: model.doGenerateCalls.length, errors: steps.flatMap((s) => s.content).filter((p) => p.type === 'tool-error').length }
}
