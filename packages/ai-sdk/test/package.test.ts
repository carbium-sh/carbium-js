import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('T9: the built files import @carbium/sdk, ai and zod and nothing else', () => {
  const imports = (name: string): string[] => [...readFileSync(join(ROOT, 'dist', name), 'utf8').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? '').sort()
  assert.deepEqual(imports('index.mjs'), ['@carbium/sdk', 'ai', 'zod'])
  assert.deepEqual(imports('index.d.mts'), ['ai'])
})

test('T2: every ts block of the README type-checks as written', (t) => {
  const dir = mkdtempSync(join(ROOT, 'test', '.readme-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const blocks = [...readFileSync(join(ROOT, 'README.md'), 'utf8').matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? '')
  assert.ok(blocks.length >= 3)
  blocks.forEach((code, i) => writeFileSync(join(dir, `block-${i}.ts`), `${code}export {}\n`))
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ extends: '../tsconfig.json', include: ['./*.ts'] }))
  const tsc = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)), '-p', dir], { encoding: 'utf8' })
  assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr)
})
