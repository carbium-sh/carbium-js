import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { spawn } from 'node:child_process'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExtensionContext } from 'vscode'
import type { Keys } from '../src/keys.ts'
import { ACCOUNT, SERVICE } from './helpers/fake.ts'

type Listener = (e: unknown) => void
class EventEmitter {
  readonly all = new Set<Listener>()
  readonly event = (f: Listener): { dispose: () => void } => (this.all.add(f), { dispose: () => void this.all.delete(f) })
  fire(e?: unknown): void { for (const f of this.all) f(e) }
  dispose(): void { this.all.clear() }
}
interface Definition { env: Record<string, string>; version: string }
interface Provider { provideMcpServerDefinitions: () => Definition[] | Promise<Definition[]>; resolveMcpServerDefinition: (d: Definition) => Promise<Definition> }

/** The part of the editor mcp.ts uses. `cursor.mcp` is there only in an editor with its own MCP extension API. */
let setting = 'auto'
let provider: Provider | undefined
const events = { config: new EventEmitter(), trust: new EventEmitter(), secrets: new EventEmitter() }
const cursor: { mcp?: unknown } = {}
const editor = {
  EventEmitter, cursor,
  Uri: { joinPath: (_base: unknown, ...parts: string[]) => ({ fsPath: `/${parts.join('/')}` }) },
  McpStdioServerDefinition: class { constructor(_label: string, _command: string, _args: string[], readonly_: unknown, version: string) { Object.assign(this, { env: readonly_, version }) } },
  workspace: { isTrusted: true, getConfiguration: () => ({ get: () => setting, inspect: () => ({ defaultValue: 'auto', globalValue: setting }) }), onDidGrantWorkspaceTrust: events.trust.event, onDidChangeConfiguration: events.config.event },
  lm: { registerMcpServerDefinitionProvider: (_id: string, p: Provider) => ((provider = p), { dispose: () => undefined }) },
}
Object.assign(globalThis, { editorStub: editor })
registerHooks({
  resolve: (name, context, next) => (name === 'vscode' ? { url: 'stub:vscode', shortCircuit: true } : next(name, context)),
  load: (url, context, next) => (url === 'stub:vscode' ? { format: 'module', shortCircuit: true, source: `const e = globalThis.editorStub; export const { ${Object.keys(editor).join(', ')} } = e` } : next(url, context)),
})
const { registerMcp } = await import('../src/mcp.ts')

const keys = { get: async (kind: string) => (kind === 'service' ? SERVICE : ACCOUNT) } as unknown as Keys
const start = (): { dispose: () => void } => {
  const subscriptions: Array<{ dispose: () => void }> = []
  registerMcp({ subscriptions, secrets: { onDidChange: events.secrets.event }, extensionUri: {}, extension: { packageJSON: { version: '1' } } } as unknown as ExtensionContext, keys)
  return { dispose: () => subscriptions.forEach((s) => s.dispose()) }
}
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20))
const switchTo = async (value: string): Promise<void> => {
  setting = value
  events.config.fire({ affectsConfiguration: () => true })
  await settle()
}
const BLANK = ['CARBIUM_MCP_ALLOW_WRITES', 'CARBIUM_ENDPOINT', 'CARBIUM_DASHBOARD_URL', 'CARBIUM_DCA_URL', 'CARBIUM_TOKENS_URL', 'CARBIUM_DOCS_URLS', 'CARBIUM_KEY', 'CARBIUM_ACCOUNT_KEY']

beforeEach(() => {
  setting = 'auto'
  provider = undefined
  delete cursor.mcp
  for (const e of Object.values(events)) e.dispose()
})

test('an editor with its own MCP API gets the server on an explicit on, without keys, and loses it on off and at the end', async () => {
  const listed = new Map<string, { env: Record<string, string> }>()
  cursor.mcp = { registerServer: (c: { name: string; server: { env: Record<string, string> } }) => listed.set(c.name, c.server), unregisterServer: (name: string) => listed.delete(name) }
  const running = start()
  await settle()
  assert.equal(listed.size, 0, 'auto stays off there')
  await switchTo('on')
  assert.equal(listed.size, 1)
  assert.ok(!JSON.stringify([...listed.values()]).includes(SERVICE), 'no key in what that editor is given')
  assert.deepEqual(BLANK.map((k) => listed.get('carbium')!.env[k]), BLANK.map(() => ''))
  setting = 'on'
  events.config.fire({ affectsConfiguration: () => true })
  await switchTo('off')
  assert.equal(listed.size, 0)
  await switchTo('on')
  running.dispose()
  assert.equal(listed.size, 0, 'gone with the extension')
  assert.equal(provider, undefined)
})

test('elsewhere the server is on unless off, holds no key as listed, and gets the stored ones at its start', async () => {
  start()
  const [listed] = await provider!.provideMcpServerDefinitions()
  assert.deepEqual(BLANK.map((k) => listed!.env[k]), BLANK.map(() => ''))
  const started = await provider!.resolveMcpServerDefinition({ ...listed! })
  assert.equal(started.env['CARBIUM_KEY'], SERVICE)
  assert.equal(started.env['CARBIUM_MCP_ALLOW_WRITES'], '')
  await switchTo('off')
  assert.deepEqual(await provider!.provideMcpServerDefinitions(), [])
})

test('after a replaced key the server leaves the list, then is back as a new definition', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  start()
  const before = (await provider!.provideMcpServerDefinitions())[0]!.version
  events.secrets.fire({ key: 'carbium.service' })
  assert.deepEqual(await provider!.provideMcpServerDefinitions(), [])
  t.mock.timers.tick(2000)
  assert.notEqual((await provider!.provideMcpServerDefinitions())[0]!.version, before)
})

test('the bundled server lists its tools with schemas an older editor takes', async () => {
  const server = spawn(process.execPath, [fileURLToPath(new URL('../dist/mcp.mjs', import.meta.url)), '--carbium-sh-only'], { stdio: ['pipe', 'pipe', 'ignore'], env: { CARBIUM_KEY: SERVICE, CARBIUM_ACCOUNT_KEY: ACCOUNT } })
  const send = (message: object): boolean => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  send({ method: 'notifications/initialized' })
  send({ id: 2, method: 'tools/list' })
  let out = ''
  for await (const chunk of server.stdout) if ((out += chunk).includes('"id":2') && out.endsWith('\n')) break
  server.kill()
  const { tools } = (JSON.parse(out.trim().split('\n').at(-1)!) as { result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> } }).result
  assert.deepEqual(tools.map((x) => x.name).sort(), ['carbium_account', 'carbium_das', 'carbium_docs_search', 'carbium_partner', 'carbium_rpc', 'carbium_swap'])
  assert.deepEqual(tools.map((x) => x.inputSchema['$schema'] ?? 'http://json-schema.org/draft-07/schema#').filter((s) => s !== 'http://json-schema.org/draft-07/schema#'), [])
  assert.doesNotMatch(JSON.stringify(tools), /prefixItems|\$dynamicRef|unevaluated/)
})
