import { defineConfig } from 'tsdown'

const common = { target: 'node22', platform: 'node', dts: false, clean: false, fixedExtension: true, minify: true, deps: { alwaysBundle: [/.*/], neverBundle: ['vscode'], onlyBundle: false }, inputOptions: { resolve: { mainFields: ['module', 'main'] } } } as const

// Editors before draft 2020-12 support drop every tool whose schema names that draft; these schemas are the same in draft-07.
const draft07 = { name: 'draft-07', transform: (code: string) => (code.includes('$schema') ? code.replace(/(\.\$schema = )"https:\/\/json-schema\.org\/draft\/2020-12\/schema"/g, '$1"http://json-schema.org/draft-07/schema#"') : undefined) }

// The extension, and the MCP server as one file the editor's own runtime starts.
export default defineConfig([
  { ...common, entry: { extension: 'src/extension.ts' }, format: ['cjs'] },
  { ...common, plugins: [draft07], entry: { mcp: '../mcp/src/bin.ts' }, format: ['esm'] },
])
