// What the build made: the size of what every JSONC file opened loads, and the licences.
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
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

test('every picture of the page is pinned to a commit and is in the repository', () => {
  const page = ['README.md', 'CHANGELOG.md'].map((file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).join('\n')
  const pictures = [...page.matchAll(/<img [^>]*?src="([^"]+)"[^>]*?>/g)]
  assert.ok(pictures.length >= 5)
  assert.equal([...page.matchAll(/<img|!\[/g)].length, pictures.length, 'each one is an <img> with a src')
  for (const [tag, src] of pictures) {
    // a relative address would be rewritten to a folder that does not exist, and one on main changes under a version already out
    const file = src!.match(/^https:\/\/raw\.githubusercontent\.com\/carbium-sh\/carbium-js\/[0-9a-f]{40}\/packages\/vscode\/(images\/[\w.-]+\.(?:webp|png))$/)?.[1]
    assert.ok(file, src)
    assert.ok(statSync(new URL(`../${file}`, import.meta.url)).size < 3_000_000, src)
    assert.match(tag!, /alt="[^"]{40,}"/, src)
  }
})

test('the tour has its pictures in the package', () => {
  const { contributes, files } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[]; contributes: { walkthroughs: Array<{ steps: Array<{ media: { image: string; altText: string } }> }> } }
  const media = contributes.walkthroughs.flatMap((w) => w.steps.map((s) => s.media))
  assert.ok(media.length >= 5)
  for (const { image, altText } of media) {
    assert.ok(files.includes(image.split('/')[0]!), image)
    assert.ok(statSync(new URL(`../${image}`, import.meta.url)).size < 150_000, image)
    assert.ok(altText.length > 20, image)
  }
})
