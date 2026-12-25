// After the bundles: the request file schema and the licences of the bundled packages.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { BUNDLED } from './bundled.ts'
import { requestSchema, type OpenRpc } from './schema.ts'

const dist = new URL('../dist/', import.meta.url)
const spec = JSON.parse(readFileSync(new URL('./openrpc.json', import.meta.url), 'utf8')) as OpenRpc
writeFileSync(new URL('requests.schema.json', dist), JSON.stringify(requestSchema(spec)))

/** The folder of a package. pnpm hides what another package brings, so each is looked up from the one that brings it. Ours is in no node_modules. */
function folder(name: string, from: string): string {
  let dir = dirname(createRequire(from).resolve(name))
  while (!dir.endsWith(join('node_modules', name)) && name !== '@carbium/mcp') dir = dirname(dir)
  return dir
}
const licences: string[] = []
/** The licences of the packages a bundled one carries as copies in its own files. */
const carried = readFileSync(new URL('../../mcp/THIRD-PARTY.txt', import.meta.url), 'utf8')
function checkCopies(dir: string): void {
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.mjs') && !f.includes('cfWorker'))) { // cfWorker: for browsers and workers, not in our bundles
    for (const [, copy] of readFileSync(join(dir, file), 'utf8').matchAll(/^\/\/#region .*node_modules\/\.pnpm\/([^/_]+)/gm)) {
      const label = copy!.replace('+', '/').replace(/@([^@]+)$/, ' $1')
      if (!`\n${carried}`.includes(`\n${label}, in `)) throw new Error(`${dir} carries ${label}: add its licence to packages/mcp/THIRD-PARTY.txt`)
    }
  }
}
const add = (parent: string, from: string): void => {
  for (const name of BUNDLED[parent] ?? []) {
    const dir = folder(name, from)
    if (name !== '@carbium/mcp') {
      const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f))
      if (!file) throw new Error(`${name} ships no licence file`)
      licences.push(`${name}\n\n${readFileSync(join(dir, file), 'utf8').trim()}\n`)
      checkCopies(dir)
    }
    add(name, join(dir, 'package.json'))
  }
}
add('', import.meta.filename)
licences.push(carried)
licences.push(`yellowstone-grpc-proto (the Yellowstone gRPC messages)\nChanged: the calls SubscribeDeshred and SubscribeGossip are removed.\n\n${readFileSync(new URL('./proto/LICENSE', import.meta.url), 'utf8').trim()}\n`)
writeFileSync(new URL('THIRD-PARTY.txt', dist), licences.join('\n---\n\n'))
