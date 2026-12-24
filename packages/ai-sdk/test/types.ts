// Compiled against ai 7 and ai 6 (tsconfig.json and tsconfig.ai6.json), never run.
import { generateText, type LanguageModel, type ToolSet } from 'ai'
import { carbiumTools } from '@carbium/ai-sdk'

export const tools: ToolSet = carbiumTools()

export async function typed(model: LanguageModel): Promise<string | undefined> {
  const { toolResults } = await generateText({ model, tools: carbiumTools({ apiKey: '' }), prompt: '' })
  for (const r of toolResults) {
    if (!r.dynamic && r.toolName === 'buildTransaction') return r.output.transaction
    if (!r.dynamic && r.toolName === 'getQuote') return r.output.output.amount
    // @ts-expect-error a tool that does not exist
    if (!r.dynamic && r.toolName === 'sendTransaction') return undefined
  }
  return undefined
}
