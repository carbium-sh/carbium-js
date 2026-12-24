// The keyless calls against services.carbium.sh, one of each: node test/live.ts (not part of `test`: it uses the network).
import { DEFAULT_DOCS_URLS, DocsIndex } from '@carbium/mcp'
import { pretty } from '../src/exact.ts'
import { answer, summary } from '../src/render.ts'
import { parseRequests, SAMPLE } from '../src/requests.ts'
import { call } from '../src/service.ts'

const sample = parseRequests(SAMPLE).requests.filter((r) => !r.method.endsWith('Subscribe'))
let ok = 0
for (const { method, params } of [{ method: 'getHealth', params: undefined }, ...sample]) {
  const result = await call(method, params, undefined)
  if (result === null || result === undefined) throw new Error(`${method} answered nothing`)
  ok++
  console.log(`${method}: ${method === 'quote' ? `\n${answer(summary(method, result, params), {})}` : pretty(result).replace(/\s+/g, ' ').slice(0, 100)}`)
}
const { sections } = await new DocsIndex({ urls: DEFAULT_DOCS_URLS.filter((u) => u.startsWith('https://carbium.sh/')) }).search('rate limits', 3)
if (sections.length) ok++
console.log(`docs search: ${sections.map((s) => s.trail).join(' | ')}\n${ok} of 6 keyless calls answered`)
process.exitCode = ok === 6 ? 0 : 1
