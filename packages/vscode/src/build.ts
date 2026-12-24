// After the bundles: the request file schema and the licences of the bundled packages.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { requestSchema, type OpenRpc } from './schema.ts'

const dist = new URL('../dist/', import.meta.url)
const spec = JSON.parse(readFileSync(new URL('./openrpc.json', import.meta.url), 'utf8')) as OpenRpc
writeFileSync(new URL('requests.schema.json', dist), JSON.stringify(requestSchema(spec)))

const here = createRequire(import.meta.url)
const mcp = createRequire(new URL('../../mcp/package.json', import.meta.url))
const licences = ([['ws', here], ['jsonc-parser', here], ['zod', mcp], ['@modelcontextprotocol/server', mcp]] as const).map(([name, from]) => {
  let dir = dirname(from.resolve(name))
  while (!dir.endsWith(join('node_modules', name))) dir = dirname(dir)
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f))
  if (!file) throw new Error(`${name} ships no licence file`)
  return `${name}\n\n${readFileSync(join(dir, file), 'utf8').trim()}\n`
})
writeFileSync(new URL('THIRD-PARTY.txt', dist), licences.join('\n---\n\n'))
