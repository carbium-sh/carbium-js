import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('T9: the built files import @carbium/sdk, ai and zod and nothing else', () => {
  const imports = (name: string): string[] => [...readFileSync(join(ROOT, 'dist', name), 'utf8').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? '').sort()
  assert.deepEqual(imports('index.mjs'), ['@carbium/sdk', 'ai', 'zod'])
  assert.deepEqual(imports('index.d.mts'), ['ai'])
})

test('T2: every ts block of the README type-checks on the ai versions it is for', (t) => {
  const dir = mkdtempSync(join(ROOT, 'test', '.readme-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const blocks = [...readme.matchAll(/^```tsx?\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? '')
  // each chat block is for the one version its approval works on; every other block is for both, as the README says
  const only7 = blocks.filter((b) => b.includes('toolApproval:'))
  const only6 = blocks.filter((b) => b.includes('needsApproval:'))
  assert.deepEqual([blocks.length, only7.length, only6.length], [6, 1, 1])
  // the ai 6 route is the ai 7 one with the differences the README names, its ending as the README writes it
  const ending = /end with\n`(return [^`]+)`/.exec(readme)?.[1] ?? ''
  const tools6 = only6[0]!.slice(only6[0]!.indexOf('const all'))
  const route6 = [[/^ +toolApproval:.*\n/m, ''], [/isStepCount/g, 'stepCountIs'], [/^const tools = .*\n/m, tools6], [/createUIMessageStreamResponse, |toUIMessageStream, /g, ''], [/return createUIMessageStreamResponse\(.*\)/, ending]].reduce((code, [from, to]) => {
    assert.match(code, from as RegExp)
    return code.replace(from as RegExp, () => to as string)
  }, only7[0]!)
  for (const [major, config, skip] of [[7, 'tsconfig.json', only6], [6, 'tsconfig.ai6.json', only7]] as const) {
    const at = join(dir, `ai${major}`)
    mkdirSync(at)
    blocks.forEach((code, i) => skip.includes(code) || writeFileSync(join(at, `block-${i}.tsx`), `${major === 6 ? code.replaceAll('isStepCount', 'stepCountIs') : code}export {}\n`))
    if (major === 6) writeFileSync(join(at, 'route.tsx'), route6)
    writeFileSync(join(at, 'tsconfig.json'), JSON.stringify({ extends: `../../${config}`, compilerOptions: { jsx: 'react-jsx' }, include: ['./*.tsx'] }))
    const tsc = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)), '-p', at], { encoding: 'utf8' })
    assert.equal(tsc.status, 0, `ai ${major}: ${tsc.stdout}${tsc.stderr}`)
  }
})
