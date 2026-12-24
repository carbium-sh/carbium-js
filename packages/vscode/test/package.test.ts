// What the build made: the size of what every JSONC file opened loads, and the licences.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BUNDLED } from '../src/bundled.ts'

const read = (file: string): string => readFileSync(new URL(`../dist/${file}`, import.meta.url), 'utf8')

test('the editor loads the stream client on its first use, not with every file', () => {
  const start = new Set(['extension.cjs'])
  // a file loaded later is required inside a function: () => require("./stream.cjs")
  for (const file of start) for (const [, name] of read(file).matchAll(/(?<!=>\s*)require\(["'`]\.\/([^"'`]+)["'`]\)/g)) start.add(name!)
  const bytes = [...start].reduce((sum, file) => sum + Buffer.byteLength(read(file)), 0)
  assert.ok(start.size > 1, 'the part both share is counted')
  assert.ok(bytes <= 430_000, `${bytes} bytes in ${[...start].join(', ')}`)
  assert.deepEqual([...start].filter((file) => read(file).includes('GRPC_VERBOSITY')), [])
  assert.match(read('stream.cjs'), /GRPC_VERBOSITY/)
  assert.match(read('extension.cjs'), /=>\s*require\(["'`]\.\/stream\.cjs/)
})

test('the licence of every bundled package is in the package', () => {
  const text = read('THIRD-PARTY.txt')
  const names = Object.values(BUNDLED).flat().filter((name) => name !== '@carbium/mcp')
  assert.ok(names.length >= 20)
  for (const name of names) assert.ok(`\n${text}`.includes(`\n${name}\n\n`), name)
  // @modelcontextprotocol/server carries copies of these in its own files
  for (const name of ['ajv', 'ajv-formats', 'content-type', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse']) assert.match(text, new RegExp(`\n${name} [\\d.]+, in @modelcontextprotocol/server\n\n[^]{0,200}Copyright`), name)
  assert.match(text, /yellowstone-grpc-proto[^\n]*\nChanged: the calls SubscribeDeshred and SubscribeGossip are removed/)
})
