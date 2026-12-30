import { parseArgs, type ParseArgsConfig } from 'node:util'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createCarbium, CarbiumAccount, CarbiumDca, CarbiumTokens, isCarbiumError, redactSecrets, type Carbium, type SessionOptions, type AccountApiKey } from '@carbium/sdk'
import { quotePlane, type NoQuotes, type QuotePlane } from '../../mcp/src/quotes.ts'
import { refusalLine, routerHint, spentHint } from '../../mcp/src/refusal.ts'
import { Store, usedServiceKey, type Profile } from './config.ts'
import { updateCheck } from './update.ts'
import { VERSION } from './version.ts'

export interface Io {
  stdout(s: string): void
  stderr(s: string): void
  env: Record<string, string | undefined>
  fetch?: typeof fetch
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown }
  stdoutIsTTY?: boolean
  stderrIsTTY?: boolean
  signal?: AbortSignal
}

export interface OptSpec {
  type: 'string' | 'boolean'
  short?: string
  multiple?: boolean
  help: string
  /** The placeholder shown in help for a string option. */
  value?: string
}

export type Access = 'local' | 'keyless' | 'public' | 'service' | 'account' | 'write' | 'destructive'

export interface Command {
  path: string[]
  summary: string
  /** Positionals as shown in help, for example "<id> [name]". */
  usage?: string
  options?: Record<string, OptSpec>
  access: Access
  /** This run changes the credentials file, so one that cannot be read stops it before anything else happens. */
  saves?(ctx: Ctx): boolean
  /** The account scope a write needs, for example keys:write. */
  scope?: string
  run(ctx: Ctx): Promise<unknown>
}

export interface GlobalFlags {
  json: boolean
  yes: boolean
  quiet: boolean
  noInput: boolean
  allowWrites: boolean
  profile: string
  endpoint?: string
  dashboard?: string
  dcaUrl?: string
  tokensUrl?: string
  streamUrl?: string
  keyFile?: string
  serviceKey?: string
}

export const EXIT = { ok: 0, service: 1, usage: 2, auth: 3, limits: 4, confirm: 5, interrupted: 130 } as const

export class CliError extends Error {
  readonly code: number
  readonly hint: string | undefined
  constructor(code: number, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

export type Args = Record<string, string | boolean | string[] | undefined>

export interface Ctx {
  io: Io
  flags: GlobalFlags
  args: Args
  positionals: string[]
  store: Store
  profile: Profile
  str(name: string): string | undefined
  bool(name: string): boolean
  list(name: string): string[]
  redact(s: string): string
  out(line: string): void
  err(line: string): void
  print(data: unknown): void
  prompt(question: string, hidden?: boolean): Promise<string>
  confirm(question: string): Promise<void>
  rememberSecret(secret: string | undefined): void
  serviceKey(): string
  accountKey(): string
  endpoint(): string
  streamUrl(): string
  dashboard(): string
  carbium(): Carbium
  /** quote, swap, prices and health: with the key or, when the key gets no quotes, without it, and a note on stderr says so. */
  quotes: QuotePlane
  /** Says on stderr that the key was left out and what to add; nothing when it was not. */
  noteNoQuotes(): void
  account(): CarbiumAccount
  dca(): CarbiumDca
  tokens(): CarbiumTokens
  sessionOptions(): SessionOptions
  self(): Promise<AccountApiKey>
  requireWrite(scope: string | undefined): Promise<void>
}

const GLOBAL: Record<string, OptSpec> = {
  json: { type: 'boolean', help: 'print the service answer as JSON' },
  yes: { type: 'boolean', short: 'y', help: 'answer yes to confirmations (needed when not on a terminal)' },
  quiet: { type: 'boolean', short: 'q', help: 'no status lines on stderr' },
  'no-input': { type: 'boolean', help: 'never prompt' },
  'allow-writes': { type: 'boolean', help: 'allow write commands for this run (a profile set by login --full allows them already)' },
  profile: { type: 'string', value: '<name>', help: 'the stored profile for this run (default: the one carbium config use set, else "default")' },
  endpoint: { type: 'string', value: '<url>', help: 'services host (default https://services.carbium.sh)' },
  dashboard: { type: 'string', value: '<url>', help: 'account API host (default https://carbium.sh)' },
  'dca-url': { type: 'string', value: '<url>', help: 'DCA API base (default https://dex.carbium.io/api/dca)' },
  'tokens-url': { type: 'string', value: '<url>', help: 'token API host (default https://tokens.carbium.io)' },
  'stream-url': { type: 'string', value: '<url>', help: 'Carbon Stream host (default: the services host name on port 9443)' },
  'key-file': { type: 'string', value: '<path>', help: 'read the key from this file (a service or account key by its prefix); never pass a key on the command line' },
  'service-key': { type: 'string', value: '<name>', help: 'use this stored service key' },
  help: { type: 'boolean', short: 'h', help: 'show help' },
  version: { type: 'boolean', short: 'v', help: 'print the version' },
}

const SECRET_ARG = /(?:^|[^A-Za-z0-9])(c_serv_|c_acct_|whsec_)[A-Za-z0-9]/

export const ACCESS_HELP: Record<Access, string> = {
  local: 'local',
  keyless: 'no key',
  public: 'no key (30 calls a minute per IP address in all), or a service key',
  service: 'service key',
  account: 'account key',
  write: 'account key, writes on',
  destructive: 'account key, writes on, confirmation',
}

/** Parses a positional as JSON when it looks like JSON, else as a string; digits past 15 (an address of only digits) stay a string. */
export function value(s: string): unknown {
  if (/^\d{16,}$/.test(s)) return s
  if (/^(-?\d+(\.\d+)?|true|false|null|[[{"].*)$/s.test(s)) {
    try {
      return JSON.parse(s)
    } catch {
      return s
    }
  }
  return s
}

/** key=value pairs into an object; values parse as JSON when they look like it. */
export function pairs(items: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const item of items) {
    const i = item.indexOf('=')
    if (i <= 0) throw new CliError(EXIT.usage, `expected key=value, got ${item}`)
    out[item.slice(0, i)] = value(item.slice(i + 1))
  }
  return out
}

function human(data: unknown, indent = ''): string[] {
  if (data === undefined) return []
  if (data === null || typeof data !== 'object') return [`${indent}${String(data)}`]
  if (Array.isArray(data)) {
    if (data.length === 0) return [`${indent}(none)`]
    if (data.every((r) => typeof r === 'object' && r !== null && !Array.isArray(r))) {
      const rows = data as Array<Record<string, unknown>>
      const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => rows.some((r) => r[c] !== null && r[c] !== undefined))
      const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
      // a column pads to at most 100: a longer cell is printed whole and only its own row runs past the column
      const widths = cols.map((c) => Math.min(100, Math.max(c.length, ...rows.map((r) => cell(r[c]).length))))
      const line = (vals: string[]): string => indent + vals.map((v, i) => v.padEnd(widths[i] as number)).join('  ').trimEnd()
      return [line(cols), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))]
    }
    return data.flatMap((v) => human(v, indent + '- ').map((l, i) => (i === 0 ? l : indent + '  ' + l.slice(indent.length + 2))))
  }
  const lines: string[] = []
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
      lines.push(`${indent}${k}:`)
      lines.push(...human(v, indent + '  '))
    } else lines.push(`${indent}${k}: ${v === null || typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
  }
  return lines
}

export function helpFor(commands: Command[], path: string[]): string {
  const prefix = path.join(' ')
  const exact = commands.find((c) => c.path.join(' ') === prefix)
  const children = commands.filter((c) => c.path.length > path.length && c.path.slice(0, path.length).join(' ') === prefix)
  const lines: string[] = []
  if (exact) {
    lines.push(`usage: carbium ${prefix}${exact.usage ? ' ' + exact.usage : ''} [options]`, '', exact.summary, `access: ${ACCESS_HELP[exact.access]}${exact.scope ? ` (${exact.scope})` : ''}`)
    if (exact.options && Object.keys(exact.options).length) {
      lines.push('', 'options:')
      for (const [name, o] of Object.entries(exact.options)) lines.push(`  --${name}${o.value ? ' ' + o.value : ''}${o.short ? `, -${o.short}` : ''}  ${o.help}`)
    }
  } else {
    lines.push(path.length ? `usage: carbium ${prefix} <command>` : 'usage: carbium <command> [options]', '')
    if (!path.length) lines.push('Carbium command line: Solana RPC and DAS by method name, quotes and unsigned swaps, WebSocket and Carbon Stream tails, keys, webhooks, usage, DCA and tokens. Nothing here signs or sends; keys never appear in output.', '')
  }
  if (children.length) {
    lines.push('commands:')
    const next = [...new Set(children.map((c) => c.path[path.length] as string))]
    for (const n of next) {
      const direct = commands.find((c) => c.path.join(' ') === [...path, n].join(' '))
      const count = children.filter((c) => c.path[path.length] === n && c.path.length > path.length + 1).length
      lines.push(`  ${n.padEnd(14)} ${direct ? direct.summary : `${count} commands`}`)
    }
  }
  if (!path.length) {
    lines.push('', 'global options:')
    for (const [name, o] of Object.entries(GLOBAL)) lines.push(`  --${name}${o.value ? ' ' + o.value : ''}${o.short ? `, -${o.short}` : ''}  ${o.help}`)
    lines.push('', 'exit codes: 0 ok, 1 service error, 2 usage, 3 no key or refused, 4 credits, quotes or rate limit, 5 confirmation needed, 130 interrupted')
  }
  return lines.join('\n')
}

function parseConfig(options: Record<string, OptSpec>): ParseArgsConfig['options'] {
  const out: NonNullable<ParseArgsConfig['options']> = {}
  for (const [name, o] of Object.entries(options)) out[name] = { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) }
  return out
}

let registry: Command[] = []
/** The command table, filled by the command modules at import. */
export function register(cmds: Command[]): void {
  registry = [...registry, ...cmds]
}
export function allCommands(): Command[] {
  return registry
}

export async function main(argv: string[], ioIn: Partial<Io> = {}): Promise<number> {
  const io: Io = {
    stdout: ioIn.stdout ?? ((s) => void process.stdout.write(s)),
    stderr: ioIn.stderr ?? ((s) => void process.stderr.write(s)),
    env: ioIn.env ?? process.env,
    ...(ioIn.fetch ? { fetch: ioIn.fetch } : {}),
    stdin: ioIn.stdin ?? process.stdin,
    stdoutIsTTY: ioIn.stdoutIsTTY ?? Boolean(process.stdout.isTTY),
    stderrIsTTY: ioIn.stderrIsTTY ?? Boolean(process.stderr.isTTY),
    ...(ioIn.signal ? { signal: ioIn.signal } : {}),
  }
  await import('./commands/index.ts')
  const commands = allCommands()
  const secrets = new Set<string>()
  const redact = (s: string): string => {
    let out = s
    for (const k of secrets) if (k) out = out.split(k).join('[redacted]')
    return redactSecrets(out)
  }
  const err = (line: string): void => io.stderr(redact(line) + '\n')
  const out = (line: string): void => io.stdout(redact(line) + '\n')

  for (const a of argv) if (SECRET_ARG.test(a)) {
    err('carbium: a key or secret on the command line is refused (it would land in shell history and process lists); use --key-file, the environment or a stored profile')
    return EXIT.usage
  }

  let words: string[] = []
  let cmd: Command | undefined
  let parsed: ReturnType<typeof parseArgs>
  try {
    // the command: the longest path among the leading positionals, read past the global options; then the strict parse
    words = parseArgs({ args: argv, options: parseConfig(GLOBAL), allowPositionals: true, strict: false }).positionals
    for (let n = Math.min(words.length, 3); n > 0 && !cmd; n--) cmd = commands.find((c) => c.path.join(' ') === words.slice(0, n).join(' '))
    parsed = parseArgs({ args: argv, options: parseConfig({ ...GLOBAL, ...(cmd?.options ?? {}) }), allowPositionals: true, strict: true })
    if (cmd && parsed.positionals.slice(0, cmd.path.length).join(' ') !== cmd.path.join(' ')) throw new Error(`an option of carbium ${cmd.path.join(' ')} goes after the command name`)
  } catch (e) {
    err(`carbium: ${(e as Error).message}`)
    return EXIT.usage
  }
  const v = parsed.values as Args
  if (v['version']) {
    out(VERSION)
    return EXIT.ok
  }
  const positionals = parsed.positionals.slice(cmd ? cmd.path.length : 0)
  if (v['help'] || !cmd) {
    // the words that are a prefix of some command path; the first word past them is not a command there
    let n = 0
    while (n < words.length && commands.some((c) => c.path.length > n && c.path.slice(0, n + 1).join(' ') === words.slice(0, n + 1).join(' '))) n++
    const path = cmd ? cmd.path : words.slice(0, n)
    const text = helpFor(commands, path)
    if (!cmd && words.length > n) {
      err(n ? `carbium: "${words[n]}" is not a command of carbium ${path.join(' ')}\n` : `carbium: unknown command "${words.join(' ')}"\n`)
      io.stderr(text + '\n')
      return EXIT.usage
    }
    out(text)
    // help asked for is a success; a group named with no command is a usage error
    return v['help'] || cmd || !words.length ? EXIT.ok : EXIT.usage
  }

  const flags: GlobalFlags = {
    json: Boolean(v['json']),
    yes: Boolean(v['yes']),
    quiet: Boolean(v['quiet']),
    noInput: Boolean(v['no-input']),
    allowWrites: Boolean(v['allow-writes']),
    profile: typeof v['profile'] === 'string' ? v['profile'] : '',
    ...(typeof v['endpoint'] === 'string' ? { endpoint: v['endpoint'] } : {}),
    ...(typeof v['dashboard'] === 'string' ? { dashboard: v['dashboard'] } : {}),
    ...(typeof v['dca-url'] === 'string' ? { dcaUrl: v['dca-url'] } : {}),
    ...(typeof v['tokens-url'] === 'string' ? { tokensUrl: v['tokens-url'] } : {}),
    ...(typeof v['stream-url'] === 'string' ? { streamUrl: v['stream-url'] } : {}),
    ...(typeof v['key-file'] === 'string' ? { keyFile: v['key-file'] } : {}),
    ...(typeof v['service-key'] === 'string' ? { serviceKey: v['service-key'] } : {}),
  }
  const store = new Store(io.env, (l) => err(`carbium: ${l}`))
  flags.profile = store.use(flags.profile) // --profile is for this run; only carbium config use changes the stored default
  for (const s of store.secrets()) secrets.add(s)
  for (const name of ['CARBIUM_KEY', 'CARBIUM_ACCOUNT_KEY']) if (io.env[name]) secrets.add(io.env[name] as string)
  let fileKey: string | undefined
  if (flags.keyFile) {
    try {
      fileKey = readFileSync(flags.keyFile, 'utf8').trim()
    } catch (e) {
      err(`carbium: cannot read --key-file: ${(e as Error).message}`)
      return EXIT.usage
    }
    secrets.add(fileKey)
  }
  // The version check starts with a command's first HTTP call, so a command that never reaches the network never starts
  // it; doctor (local) reads the latest version itself.
  let notice: (() => Promise<void>) | undefined
  const send = io.fetch ?? fetch
  const fetchOpt = {
    fetch: ((...args: Parameters<typeof fetch>) => {
      if (cmd.access !== 'local') notice ??= updateCheck(io, flags, store.dir)
      return send(...args)
    }) as typeof fetch,
  }
  let selfCache: Promise<AccountApiKey> | undefined
  const heldServiceKey = (): string | undefined => {
    if (fileKey?.startsWith('c_serv_')) return fileKey
    if (io.env['CARBIUM_KEY']) return io.env['CARBIUM_KEY']
    const keys = ctx.profile.serviceKeys ?? {}
    if (flags.serviceKey !== undefined && !Object.hasOwn(keys, flags.serviceKey)) {
      const names = Object.keys(keys)
      throw new CliError(EXIT.usage, `no stored service key named ${flags.serviceKey || '""'} in profile ${flags.profile}`, names.length ? `what to do: use one that is saved: ${names.join(', ')}` : `what to do: none is saved there; ${KEY_HINT}`)
    }
    const name = flags.serviceKey ?? usedServiceKey(ctx.profile)
    return name ? keys[name]?.value : undefined
  }

  const client = (apiKey: string): Carbium => createCarbium({ apiKey, endpoint: ctx.endpoint(), ...fetchOpt })
  let plane: QuotePlane | undefined
  const ctx: Ctx = {
    io,
    flags,
    args: v,
    positionals,
    store,
    get profile() {
      return store.profile(flags.profile) // the one the store holds now: every save reads the file again
    },
    str: (n) => (typeof v[n] === 'string' ? (v[n] as string) : undefined),
    bool: (n) => Boolean(v[n]),
    list: (n) => (Array.isArray(v[n]) ? (v[n] as string[]) : typeof v[n] === 'string' ? [v[n] as string] : []),
    redact,
    out,
    err: (line) => (flags.quiet ? undefined : err(line)),
    print: (data) => {
      if (data === undefined) return
      if (flags.json) out(JSON.stringify(data, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2))
      else for (const line of human(data)) out(line)
    },
    prompt: (question, hidden = false) => prompt(io, question, hidden, flags.noInput),
    confirm: async (question) => {
      if (flags.yes) return
      if (flags.noInput || !io.stdin?.isTTY) throw new CliError(EXIT.confirm, `${question}: confirmation needed; pass -y when not on a terminal`)
      const a = await prompt(io, `${question} [y/N] `, false, false)
      if (!/^y(es)?$/i.test(a.trim())) throw new CliError(EXIT.confirm, 'not confirmed')
    },
    rememberSecret: (s) => {
      if (s) secrets.add(s)
    },
    serviceKey: () => {
      const k = heldServiceKey()
      if (!k) throw new CliError(EXIT.auth, 'no service key', KEY_HINT)
      return k
    },
    accountKey: () => {
      if (fileKey?.startsWith('c_acct_')) return fileKey
      const env = io.env['CARBIUM_ACCOUNT_KEY']
      if (env) return env
      if (ctx.profile.accountKey) return ctx.profile.accountKey.value
      throw new CliError(EXIT.auth, 'no account key', ACCOUNT_HINT)
    },
    endpoint: () => flags.endpoint ?? ctx.profile.endpoint ?? 'https://services.carbium.sh',
    streamUrl: () => flags.streamUrl ?? ctx.profile.streamUrl ?? `https://${new URL(ctx.endpoint()).hostname}:9443`,
    dashboard: () => flags.dashboard ?? ctx.profile.dashboard ?? 'https://carbium.sh',
    // with no key the call still goes out: the services answer their public methods and refuse the rest (KEY_REQUIRED)
    carbium: () => client(heldServiceKey() ?? ''),
    quotes: {
      get without() {
        return plane?.without
      },
      ask: async (call) => {
        plane ??= quotePlane(ctx.carbium(), heldServiceKey() ? client('') : undefined)
        const answer = await plane.ask(call)
        ctx.noteNoQuotes()
        return answer
      },
    },
    noteNoQuotes: () => {
      if (plane?.without) ctx.err(`note: the key has no ${plane.without.lacks}, so this was asked without it, at 30 calls a minute per IP address\n  what to do: ${toAdd(plane.without)}`)
    },
    account: () => new CarbiumAccount({ apiKey: ctx.accountKey(), baseUrl: ctx.dashboard(), ...fetchOpt }),
    dca: () => new CarbiumDca({ baseUrl: flags.dcaUrl ?? ctx.profile.dcaUrl ?? 'https://dex.carbium.io/api/dca', ...fetchOpt }),
    tokens: () => new CarbiumTokens({ baseUrl: flags.tokensUrl ?? ctx.profile.tokensUrl ?? 'https://tokens.carbium.io', ...fetchOpt }),
    sessionOptions: () => ({ baseUrl: ctx.dashboard(), ...fetchOpt }),
    self: () => (selfCache ??= ctx.account().self()),
    requireWrite: async (scope) => {
      if (!(ctx.profile.writes || flags.allowWrites)) throw new CliError(EXIT.auth, 'writes are off for this profile', 'sign in with carbium login --email <address> --full (or --wallet <pubkey> --full); with a full-access key already stored, run carbium config set writes true, or pass --allow-writes')
      const me = await ctx.self()
      if (me.access !== 'full') throw new CliError(EXIT.auth, `this account key is read-only (access: ${me.access})`, 'account changes need a key with full access: carbium login --email <address> --full (or --wallet <pubkey> --full), or a full key from the carbium.sh ACCOUNT page')
      if (scope && !me.scopes.includes(scope)) throw new CliError(EXIT.auth, `this account key lacks the ${scope} scope`)
    },
  }

  try {
    if (store.problem) {
      if (cmd.saves?.(ctx) && store.problem.error instanceof CliError) throw store.problem.error
      err(`carbium: ${store.file} ${store.problem.why}; ${store.problem.rest ? 'the rest is used' : 'starting empty'}`)
      if (!store.problem.rest && (cmd.access === 'write' || cmd.access === 'destructive')) {
        // the account key, the permission to write and the dashboard are in the file that cannot be read
        const missing = [...(fileKey?.startsWith('c_acct_') || io.env['CARBIUM_ACCOUNT_KEY'] ? [] : ['the account key in CARBIUM_ACCOUNT_KEY or --key-file']), ...(flags.allowWrites ? [] : ['--allow-writes'])]
        if (missing.length) throw new CliError(EXIT.auth, `with that file unread, this command needs ${missing.join(' and ')}`, `what to do: give ${missing.length > 1 ? 'both' : 'it'}, and --dashboard <url> when the profile names one of its own`)
        if (!flags.dashboard) err(`carbium: asking ${ctx.dashboard()}; if the profile names another dashboard, give it with --dashboard <url>`)
      }
    }
    if (cmd.access === 'write' || cmd.access === 'destructive') await ctx.requireWrite(cmd.scope)
    const data = await cmd.run(ctx)
    ctx.print(data)
    return EXIT.ok
  } catch (e) {
    return report(e, ctx)
  } finally {
    await notice?.()
  }
}

function report(e: unknown, ctx: Ctx): number {
  if (e instanceof CliError) {
    ctx.io.stderr(ctx.redact(`carbium: ${e.message}${e.hint ? `\n  ${e.hint}` : ''}`) + '\n')
    return e.code
  }
  if (isCarbiumError(e)) {
    // The account API answers 401 to a revoked, expired or unknown account key or session; at a sign-in step the same 401 is a failed attempt.
    const refused = e.kind === 'account' && e.httpStatus === 401 && !SIGN_IN.has(e.method ?? '')
    if (ctx.flags.json) ctx.io.stderr(ctx.redact(JSON.stringify({ error: e.toJSON() })) + '\n')
    else {
      const lines = [`carbium: ${e.kind} error${e.reason ? ` ${e.reason}` : e.code !== null ? ` ${e.code}` : ''}: ${e.message}`, `  retryable: ${e.retryable ? 'yes' : 'no'}${e.retryAfterMs ? `, after ${e.retryAfterMs} ms` : ''}${e.httpStatus ? `  http: ${e.httpStatus}` : ''}${e.requestId ? `  request id: ${e.requestId}` : ''}`]
      const min = e.kind === 'request' ? (e.data as { min_amount_in?: unknown } | null | undefined)?.min_amount_in : undefined
      const hint = (typeof min === 'string' && /^\d+$/.test(min)) || (Number.isSafeInteger(min) && (min as number) >= 0) ? `send at least ${min} base units of the source mint, or clearly more` : refused ? `the service refused the account key or session (revoked, expired or unknown): ${ACCOUNT_HINT}` : (spentHint(e) ?? routerHint(e) ?? (ctx.quotes.without && e.reason === 'PUBLIC_LIMITED' ? `wait the time shown, or ${toAdd(ctx.quotes.without)}` : hintFor(e.message)))
      const named = refusalLine(e)
      if (named) lines.push(`  details: ${named}`)
      if (hint) lines.push(`  what to do: ${hint}`)
      ctx.io.stderr(ctx.redact(lines.join('\n')) + '\n')
    }
    const stream = e.kind === 'stream' ? e.reason : undefined
    if (e.kind === 'auth' || refused || stream === 'UNAUTHENTICATED' || stream === 'PERMISSION_DENIED') return EXIT.auth
    if (e.kind === 'credits' || e.kind === 'rate_limit' || e.httpStatus === 429 || stream === 'RESOURCE_EXHAUSTED') return EXIT.limits
    if (stream === 'TLS_ROOTS' || BAD_URL.test(e.message)) return EXIT.usage // a setup problem on this machine, like a missing stream client, a clear-text URL or a key in a URL
    return EXIT.service
  }
  if ((e as { name?: string }).name === 'AbortError') return EXIT.interrupted
  ctx.io.stderr(ctx.redact(`carbium: ${e instanceof Error ? e.message : String(e)}`) + '\n')
  return EXIT.service
}

const KEY_HINT = 'run carbium login (email or wallet), carbium keys create, or carbium keys save <name>; or set CARBIUM_KEY'
const ACCOUNT_HINT = 'run carbium login --key, --email or --wallet; or set CARBIUM_ACCOUNT_KEY'
/** The sign-in steps: their 401 is a wrong code, signature or nonce, not a refused key. */
const SIGN_IN = new Set(['pinStart', 'pinVerify', 'walletChallenge', 'walletVerify', 'linkWallet'])

/** The SDK's refusal of a clear-text URL or a key in a URL (checkEndpoint): the value came from a flag or from the profile. */
const BAD_URL = /is taken only for localhost|must not carry a key or a token/
const HINTS: ReadonlyArray<[RegExp, string]> = [
  [BAD_URL, 'fix the --endpoint, --dashboard, --dca-url, --tokens-url or --stream-url value, or the stored one: carbium config set <key> <https url>'],
  [/needs an api key/i, KEY_HINT],
  [/no-key limit/i, `wait the time shown, or ${KEY_HINT}`],
  [/unknown api key/i, 'send the full key: carbium login, or carbium keys save <name>'],
  [/not enabled for (grpc|websocket|rpc|quote|das)/i, 'add the scope to the key: carbium keys scope <id> rpc,ws,grpc,quote,das (needs writes on)'],
  [/not included in this tier/i, 'Carbon Stream needs DEV, BUSINESS or PRO; on FREE use carbium ws tail'],
  [/heavy streams are not included/i, 'use --accounts instead of --owners, or upgrade to BUSINESS'],
  [/credits exhausted/i, 'buy a plan or upgrade on carbium.sh; do not loop'],
  [/module not enabled/i, 'carbium modules enable quote --plan free (needs writes on), or the dashboard MODULES page'],
  [/read only/i, 'carbium login --email <address> --full (or --wallet <pubkey> --full), or a full account key'],
  [/rate limit/i, 'wait the time shown, then try again with fewer calls'],
  [/this account was deleted|signup refused|registration cap/i, 'the sign-up was refused by the service; see the message'],
]
const hintFor = (message: string): string | undefined => HINTS.find(([re]) => re.test(message))?.[1]
/** What gives a key quotes of its own: our command for it, whatever words the service refused it with. */
const toAdd = (without: NoQuotes): string => hintFor(without.refusal.message) ?? without.add

async function prompt(io: Io, question: string, hidden: boolean, noInput: boolean): Promise<string> {
  if (noInput) throw new CliError(EXIT.confirm, `${question}: input needed; prompts are off (--no-input)`)
  const stdin = io.stdin
  if (!stdin) throw new CliError(EXIT.confirm, 'no stdin')
  io.stderr(question)
  if (hidden && stdin.isTTY && stdin.setRawMode) {
    return new Promise((resolve, reject) => {
      let buf = ''
      stdin.setRawMode?.(true)
      stdin.resume()
      const onData = (chunk: Buffer | string): void => {
        for (const ch of String(chunk)) {
          if (ch === '\u0003') {
            stdin.setRawMode?.(false)
            stdin.off('data', onData)
            stdin.pause()
            reject(new CliError(EXIT.interrupted, 'interrupted'))
            return
          }
          if (ch === '\r' || ch === '\n') {
            stdin.setRawMode?.(false)
            stdin.off('data', onData)
            stdin.pause()
            io.stderr('\n')
            resolve(buf)
            return
          }
          if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1)
          else buf += ch
        }
      }
      stdin.on('data', onData)
    })
  }
  const rl = createInterface({ input: stdin, terminal: false })
  try {
    for await (const line of rl) return line
    return ''
  } finally {
    rl.close()
  }
}
