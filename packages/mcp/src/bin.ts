#!/usr/bin/env node
// carbium-mcp: the Carbium MCP server over stdio. Keys come from the environment the MCP client sets; logs go to stderr only.
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { redactingTransport, Redactor } from './guard.ts'
import { createServer } from './tools.ts'
import { VERSION } from './version.ts'

const env = process.env
// A client that cannot fill in a variable hands over its text (${NAME}, ${env:NAME}, $NAME): that is no value, so it
// counts as not set. A text that holds a key, however it is wrapped, is not one of these and is refused below.
const UNFILLED = /^(?!.*c_(serv|acct)_)(\$\{((env|input):)?[A-Za-z_][\w.-]*(:-)?\}|\$[A-Z_][A-Z0-9_]*)$/
const unfilled = Object.keys(env).filter((name) => name.startsWith('CARBIUM_') && UNFILLED.test(env[name] ?? ''))
for (const name of unfilled) delete env[name]
const apiKey = env['CARBIUM_KEY'] || undefined
const accountKey = env['CARBIUM_ACCOUNT_KEY'] || undefined
const allowWrites = env['CARBIUM_MCP_ALLOW_WRITES'] === '1'
const carbiumShOnly = process.argv.includes('--carbium-sh-only')
const redactor = new Redactor()
redactor.add(apiKey)
redactor.add(accountKey)
const log = (line: string): void => void process.stderr.write(`carbium-mcp: ${redactor.text(line)}\n`)
for (const name of unfilled) log(`${name} holds a variable your MCP client did not fill in, so it counts as not set`)

if (apiKey && !/^c_serv_[A-Za-z0-9]+$/.test(apiKey)) {
  log('CARBIUM_KEY must be a full service key (c_serv_…); an account key (c_acct_…) goes in CARBIUM_ACCOUNT_KEY')
  process.exit(2)
}
if (accountKey && !/^c_acct_[A-Za-z0-9]+$/.test(accountKey)) {
  log('CARBIUM_ACCOUNT_KEY must be an account API key (c_acct_…)')
  process.exit(2)
}
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write(`${VERSION}\n`)
  process.exit(0)
}

log(`v${VERSION}; service key ${apiKey ? 'set' : 'none (public methods only, 30 calls a minute per IP address)'}; account key ${accountKey ? 'set' : 'none'}; writes ${allowWrites ? 'on' : 'off'}${carbiumShOnly ? '; carbium.sh tools only' : ''}`)

const options = {
  ...(apiKey ? { apiKey } : {}),
  ...(accountKey ? { accountKey } : {}),
  allowWrites,
  carbiumShOnly,
  ...(env['CARBIUM_ENDPOINT'] ? { endpoint: env['CARBIUM_ENDPOINT'] } : {}),
  ...(env['CARBIUM_DASHBOARD_URL'] ? { dashboardUrl: env['CARBIUM_DASHBOARD_URL'] } : {}),
  ...(env['CARBIUM_DCA_URL'] ? { dcaUrl: env['CARBIUM_DCA_URL'] } : {}),
  ...(env['CARBIUM_TOKENS_URL'] ? { tokensUrl: env['CARBIUM_TOKENS_URL'] } : {}),
  ...(env['CARBIUM_DOCS_URLS'] ? { docsUrls: env['CARBIUM_DOCS_URLS'].split(',') } : {}),
}
// A container's PID 1 ignores SIGTERM unless it handles it: a client that quits would leave the container running.
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => process.exit(0))
serveStdio(() => createServer(options), { transport: redactingTransport(new StdioServerTransport(), redactor), onerror: (e) => log(`error: ${e.message}`) })
