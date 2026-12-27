import { defineConfig } from 'tsdown'
import { BUNDLED } from './src/bundled.ts'

const common = { target: 'node22', platform: 'node', dts: false, clean: false, fixedExtension: true, minify: true, outputOptions: { comments: { annotation: false } }, deps: { alwaysBundle: [/.*/], neverBundle: ['vscode', '@triton-one/yellowstone-grpc'], onlyBundle: Object.values(BUNDLED).flat() }, inputOptions: { resolve: { mainFields: ['module', 'main'] } } } as const

// Editors before draft 2020-12 support drop every tool whose schema names that draft; these schemas are the same in draft-07.
const draft07 = { name: 'draft-07', transform: (code: string) => (code.includes('$schema') ? code.replace(/(\.\$schema = )"https:\/\/json-schema\.org\/draft\/2020-12\/schema"/g, '$1"http://json-schema.org/draft-07/schema#"') : undefined) }

// The extension, Carbon Stream as a file it loads on the first use, and the MCP server as one file the editor's own runtime starts.
export default defineConfig([
  { ...common, entry: { extension: 'src/extension.ts', stream: 'src/stream.ts' }, format: ['cjs'] },
  { ...common, plugins: [draft07], entry: { mcp: '../mcp/src/bin.ts' }, format: ['esm'] },
])
