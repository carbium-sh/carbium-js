// THIRD-PARTY.txt goes into the npm package and so into the container image: the licence of everything that
// @modelcontextprotocol/server carries as a copy in its own files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('every package that @modelcontextprotocol/server carries as a copy has its licence in THIRD-PARTY.txt, which npm packs', () => {
  const dist = dirname(fileURLToPath(import.meta.resolve('@modelcontextprotocol/server')))
  const carried = new Set<string>()
  for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter((f) => /\.[cm]?[jt]s$/.test(f))) {
    for (const [, name] of readFileSync(join(dist, file), 'utf8').matchAll(/^\s*\/\/#region .*node_modules\/\.pnpm\/([^/_]+)/gm)) carried.add(name!.replace('+', '/').replace(/@([^@]+)$/, ' $1'))
  }
  assert.ok(carried.has('ajv 8.18.0'), 'the copies are found at all')
  const text = readFileSync(new URL('../THIRD-PARTY.txt', import.meta.url), 'utf8')
  const held = text.split('\n---\n').slice(1).map((part) => {
    const [head, ...body] = part.trim().split('\n')
    assert.match(body.join('\n'), /copyright \(c\)/i, head)
    return head!.replace(/, in @modelcontextprotocol\/server$/, '')
  })
  assert.deepEqual(held.sort(), [...carried].sort())
  assert.ok((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] }).files.includes('THIRD-PARTY.txt'))
})
