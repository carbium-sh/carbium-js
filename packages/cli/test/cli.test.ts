// The carbium CLI against the planted door: a planted key never prints; writes are off by default and refuse a read-only
// key; no command signs or sends (walked over every command path); exit codes; sign-in by pasted key, email and wallet;
// the credentials file. CARBIUM_TEST_RUNTIME=<path to bun> runs the same bin under Bun.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PARTNER_QUESTIONS } from '../../mcp/test/helpers/door.ts'
import { CliDoor, FakeSocket, FakeStream, WALLET_MESSAGE, closedUrl, type CliDoorOptions } from './helpers/door.ts'
import { main, allCommands } from '../dist/main.mjs'

const SERVICE = 'c_serv_' + 'PLANTEDcliservice000000'
const ACCOUNT = 'c_acct_' + 'PLANTEDcliaccount000000'
const ENV = { CARBIUM_KEY: SERVICE, CARBIUM_ACCOUNT_KEY: ACCOUNT }
const BIN = fileURLToPath(new URL('../dist/bin.mjs', import.meta.url))
const RUNTIME = process.env['CARBIUM_TEST_RUNTIME'] || process.execPath
/** Every run gets --stream-url here unless it names one: no test reaches a real Carbon Stream host. */
const CLOSED = await closedUrl()
const ROOT = mkdtempSync(join(tmpdir(), 'carbium-cli-'))
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }))
const home = (): string => mkdtempSync(join(ROOT, 'h-'))

interface Run { status: number | null; stdout: string; stderr: string; killed: boolean; ms: number }
type Runner = (args: string[], env?: Record<string, string>, input?: string, timeoutMs?: number) => Promise<Run>

/** Spawns the built bin (async, so the servers in this process can answer) with a clean env and its own home. */
function runner(base: string, dir: string): Runner {
  const defaults: Array<[string, string]> = [['--endpoint', `${base}/rpc`], ['--dashboard', base], ['--dca-url', `${base}/dca`], ['--tokens-url', `${base}/tk`], ['--stream-url', CLOSED]]
  return (args, env = {}, input, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const flags = defaults.filter(([f]) => !args.some((a) => a === f || a.startsWith(`${f}=`))).flat()
      const t0 = Date.now()
      const child = spawn(RUNTIME, [BIN, ...args, ...flags], { env: { PATH: process.env['PATH'] ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'cfg'), CARBIUM_NO_UPDATE_NOTIFIER: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let killed = false
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
      const timer = setTimeout(() => {
        killed = true
        child.kill('SIGKILL')
      }, timeoutMs)
      child.on('error', reject)
      child.on('close', (status) => {
        clearTimeout(timer)
        resolve({ status, stdout, stderr, killed, ms: Date.now() - t0 })
      })
      child.stdin.end(input ?? '')
    })
}

async function door(t: { after(fn: () => Promise<void>): void }, o: Partial<CliDoorOptions> = {}): Promise<{ door: CliDoor; run: Runner; dir: string }> {
  const d = new CliDoor({ serviceKey: SERVICE, accountKey: ACCOUNT, ...o })
  const base = await d.start()
  t.after(() => d.stop())
  const dir = home()
  return { door: d, run: runner(base, dir), dir }
}

const noKey = (r: Pick<Run, 'stdout' | 'stderr'>, label: string): void => {
  const all = r.stdout + r.stderr
  assert.doesNotMatch(all, new RegExp(SERVICE.slice(7)), `${label}: service key printed`)
  assert.doesNotMatch(all, new RegExp(ACCOUNT.slice(7)), `${label}: account key printed`)
  assert.doesNotMatch(all, /c_(serv|acct)_[A-Za-z0-9]{5}/, `${label}: key-shaped value printed`)
  assert.doesNotMatch(all, /whsec_[A-Za-z0-9]{5}/, `${label}: secret printed`)
  assert.doesNotMatch(all, /api-key=[^…\s]/, `${label}: key in a URL printed`)
}

/** No JSON-RPC body (single or batch) names sendTransaction, and no path ends in /send. */
const noSend = (seen: ReadonlyArray<{ url: string; body: string }>): void => {
  for (const s of seen) {
    assert.equal(new URL(s.url, 'http://x').pathname.endsWith('/send'), false, `a request to ${s.url}`)
    if (!s.body.startsWith('{') && !s.body.startsWith('[')) continue
    const parsed = JSON.parse(s.body) as unknown
    for (const call of Array.isArray(parsed) ? parsed : [parsed]) assert.notEqual((call as { method?: unknown }).method, 'sendTransaction', `sendTransaction sent to ${s.url}`)
  }
}

const bodies = (d: CliDoor, method: string, path: string): Array<Record<string, unknown>> => d.seen.filter((s) => s.method === method && new URL(s.url, 'http://x').pathname === path).map((s) => JSON.parse(s.body) as Record<string, unknown>)
const rpcCalls = (d: CliDoor): Array<{ method: string; params: unknown[] }> => d.seen.filter((s) => s.url === '/rpc').map((s) => JSON.parse(s.body) as { method: string; params: unknown[] })

// A base58 encoder of the test's own (BigInt), independent of the CLI's decoder.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function b58(bytes: Uint8Array): string {
  let n = BigInt('0x0' + Buffer.from(bytes).toString('hex'))
  let s = ''
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s
    n /= 58n
  }
  for (const b of bytes) {
    if (b !== 0) break
    s = '1' + s
  }
  return s
}
/** An ed25519 wallet whose signature of the sign-in message is 88 characters in base58 (about 81 in 100 are). */
function wallet88(): { pubkey: string; signature: string; raw: Buffer; tries: number } {
  for (let tries = 1; ; tries++) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = sign(null, Buffer.from(WALLET_MESSAGE, 'utf8'), privateKey)
    const signature = b58(raw)
    if (signature.length === 88) return { pubkey: b58(Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')), signature, raw, tries }
  }
}

test('the command table: no command signs or sends; every command has a summary and an access class', async () => {
  await main(['--help'], { stdout: () => undefined, stderr: () => undefined, env: {} })
  const cmds = allCommands()
  assert.ok(cmds.length >= 60, `${cmds.length} commands`)
  for (const c of cmds) {
    assert.doesNotMatch(c.path.join(' '), /\b(send|sign|submit|transfer|broadcast)\b/i, c.path.join(' '))
    for (const o of Object.keys(c.options ?? {})) assert.doesNotMatch(o, /private|keypair|mnemonic|seed|signer|secret-key|api-key/i, `${c.path.join(' ')} --${o}`)
    assert.ok(c.summary.length > 10 && c.access)
  }
  const groups = [...new Set(cmds.map((c) => c.path[0]))]
  assert.deepEqual(groups.slice(groups.indexOf('login'), groups.indexOf('login') + 4), ['login', 'logout', 'whoami', 'keys'], 'help shows signing in before the keys')
  assert.ok(cmds.some((c) => c.path.join(' ') === 'rpc'))
  assert.ok(!cmds.some((c) => c.path.includes('sendTransaction')))
})

test('version, help, lists, and a key on the command line is refused', async (t) => {
  const { door: d, run } = await door(t)
  assert.equal((await run(['--help'])).status, 0)
  const groupHelp = await run(['tokens', '--help'])
  assert.equal(groupHelp.status, 0, 'a group with --help is a help request') // it exited 2
  assert.match(groupHelp.stdout, /usage: carbium tokens <command>/)
  const bareGroup = await run(['tokens'])
  assert.equal(bareGroup.status, 2, 'a group with no command is a usage error')
  assert.match(bareGroup.stdout, /usage: carbium tokens <command>/)
  const list = await run(['rpc', 'list', '--json'])
  assert.equal(list.status, 0)
  const methods = JSON.parse(list.stdout) as Array<{ method: string }>
  assert.equal(methods.length, 54)
  assert.ok(!methods.some((m) => m.method === 'sendTransaction'))
  assert.ok(methods.some((m) => m.method === 'getTokenLargestAccounts'), 'getTokenLargestAccounts is served (13 Dec)')
  assert.equal((await run(['das', 'list', '--json'])).status, 0)
  assert.equal((await run(['frobnicate'])).status, 2)
  const argvKey = await run(['login', '--key', SERVICE])
  assert.equal(argvKey.status, 2)
  assert.match(argvKey.stderr, /refused/)
  noKey(argvKey, 'argv key')
  assert.equal((await run(['rpc', 'sendTransaction', '"AQ=="'], ENV)).status, 2)
  assert.equal(d.seen.filter((s) => s.url === '/rpc').length, 0, 'sendTransaction never reached the door')
})

test('a key after = or inside a JSON or key=value argument is refused like a bare one', async (t) => {
  const { door: d, run } = await door(t)
  for (const args of [['rpc', 'getSlot', `--service-key=${SERVICE}`], ['rpc', 'getMultipleAccounts', `["${ACCOUNT}"]`], ['das', 'getAsset', `id=${SERVICE}`], ['webhooks', 'get', '3', `--name=${'whsec_' + 'PLANTED0000'}`]]) {
    const r = await run(args, ENV)
    assert.equal(r.status, 2, `${args[0]}: exit ${r.status} ${r.stderr}`)
    assert.match(r.stderr, /a key or secret on the command line is refused/)
    noKey(r, args.join(' '))
  }
  assert.equal(d.seen.length, 0, 'nothing reached the door')
})

test('global options before the command name still find the command (they printed help and exited 0)', async (t) => {
  const { door: d, run } = await door(t)
  const revoke = await run(['-y', '--allow-writes', 'keys', 'revoke', '42'], ENV)
  assert.equal(revoke.status, 0, revoke.stderr)
  assert.equal(d.seen.filter((s) => s.method === 'POST' && s.url === '/v1/keys/42/revoke').length, 1)
  const slot = await run(['--json', 'rpc', 'getSlot'], ENV)
  assert.equal(slot.status, 0, slot.stderr)
  assert.equal(slot.stdout.trim(), '1234')
  const unknown = await run(['--json', 'nope', 'thing'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown command "nope thing"/)
  assert.match((await run(['tokens', 'health'])).stderr, /"health" is not a command of carbium tokens/) // it printed a usage line for a group "tokens health"
  const split = await run(['keys', '--name', 'create', 'x', '--allow-writes'], ENV) // --name would take the command word as its value
  assert.equal(split.status, 2, split.stderr)
  assert.match(split.stderr, /an option of carbium keys create goes after the command name/)
  assert.equal(d.seen.filter((s) => s.method === 'POST' && s.url === '/v1/keys').length, 0)
})

test('--no-input and tokens search --no-token22 parse as themselves (they were read as negations)', async (t) => {
  const { door: d, run } = await door(t)
  const login = await run(['login', '--email', 'a@b.c', '--no-input'])
  assert.equal(login.status, 5, login.stderr)
  assert.match(login.stderr, /input needed; prompts are off \(--no-input\)/)
  const search = await run(['tokens', 'search', 'sol', '--no-token22', '--json'])
  assert.equal(search.status, 0, search.stderr)
  const q = d.seen.filter((s) => s.url.startsWith('/tk/tokens?')).map((s) => new URL(s.url, 'http://x').searchParams)
  assert.equal(q.length, 1)
  assert.equal(q[0]?.get('include_token22'), 'false')
})

test('an address made only of digits goes as a string, not a float; 15 digits or fewer stay a number', async (t) => {
  const { door: d, run } = await door(t)
  assert.equal((await run(['rpc', 'getAccountInfo', '11111111111111111111111111111111'], ENV)).status, 0)
  assert.equal((await run(['rpc', 'getBlockTime', '123456789012345'], ENV)).status, 0)
  const [acct, time] = rpcCalls(d)
  assert.equal(acct?.params[0], '11111111111111111111111111111111')
  assert.equal(time?.params[0], 123456789012345)
})

test('--profile picks the profile for one run and never becomes the stored default; config use does', async (t) => {
  const { run } = await door(t)
  assert.equal((await run(['config', 'set', 'dashboard', 'https://one.example.test', '--profile', 'other'])).status, 0)
  assert.equal((JSON.parse((await run(['config', 'list', '--json'])).stdout) as { profile: string }).profile, 'default')
  assert.deepEqual(JSON.parse((await run(['config', 'get', 'dashboard', '--profile', 'other', '--json'])).stdout), { dashboard: 'https://one.example.test' })
  assert.deepEqual(JSON.parse((await run(['config', 'profiles', '--json'])).stdout), [{ name: 'other', current: false }, { name: 'default', current: true }])
  assert.equal((await run(['config', 'use', 'other'])).status, 0)
  assert.equal((JSON.parse((await run(['config', 'list', '--json'])).stdout) as { profile: string }).profile, 'other')
})

test('a stale temp file of the same PID does not block a save, and a failed save leaves no temp file', async () => {
  const quiet = { stdout: () => undefined, stderr: () => undefined }
  const dir = home()
  writeFileSync(join(dir, `credentials.json.${process.pid}.tmp`), 'left by a crashed run\n')
  assert.equal(await main(['config', 'set', 'dashboard', 'https://one.example.test'], { ...quiet, env: { CARBIUM_CONFIG_DIR: dir } }), 0)
  assert.equal((JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8')) as { profiles: { default: { dashboard: string } } }).profiles.default.dashboard, 'https://one.example.test')
  const broken = home()
  mkdirSync(join(broken, 'credentials.json'), { mode: 0o700 }) // the rename onto it fails
  let err = ''
  assert.equal(await main(['config', 'set', 'dashboard', 'https://one.example.test'], { stdout: () => undefined, stderr: (s) => void (err += s), env: { CARBIUM_CONFIG_DIR: broken } }), 1)
  assert.match(err, /EISDIR|EEXIST|ENOTEMPTY|EPERM/)
  assert.deepEqual(readdirSync(broken), ['credentials.json'], 'no temp file left')
})

test('the stream host is the endpoint host name on port 9443, or the profile streamUrl, or --stream-url', async () => {
  const dir = home()
  const endpoints = async (args: string[]): Promise<{ stream: string }> => {
    let out = ''
    assert.equal(await main(['endpoints', '--json', ...args], { stdout: (s) => void (out += s), stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: dir } }), 0)
    return JSON.parse(out) as { stream: string }
  }
  assert.equal((await endpoints([])).stream, 'https://services.carbium.sh:9443')
  assert.equal((await endpoints(['--endpoint', 'https://rpc.example.test:8899/base/path'])).stream, 'https://rpc.example.test:9443')
  assert.equal(await main(['config', 'set', 'streamUrl', 'https://stream.example.test:10000'], { stdout: () => undefined, stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: dir } }), 0)
  assert.equal((await endpoints(['--endpoint', 'https://rpc.example.test:8899'])).stream, 'https://stream.example.test:10000')
  assert.equal((await endpoints(['--stream-url', 'http://127.0.0.1:1'])).stream, 'http://127.0.0.1:1')
})

test('webhooks create and rotate make --secret-file before the service acts; a refused create leaves no file', async (t) => {
  const { door: d, run, dir } = await door(t)
  const taken = join(dir, 'taken.secret')
  writeFileSync(taken, 'keep me\n')
  const create = (file: string, url = 'https://h.test/x'): Promise<Run> => run(['webhooks', 'create', '--key-id', '1', '--url', url, '--address', 'a', '--secret-file', file, '--allow-writes'], ENV)
  const posts = (): number => d.seen.filter((s) => s.method === 'POST' && s.url === '/v1/webhooks').length
  for (const [file, why] of [[taken, /EEXIST/], [join(dir, 'no', 'such', 'folder', 'wh.secret'), /ENOENT/]] as const) {
    const r = await create(file)
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /cannot make --secret-file/)
    assert.match(r.stderr, why)
  }
  assert.equal(posts(), 0, 'no webhook made')
  assert.equal(readFileSync(taken, 'utf8'), 'keep me\n')
  const refused = await create(join(dir, 'r.secret'), 'https://refused.test/x')
  assert.equal(refused.status, 1, refused.stderr)
  assert.equal(posts(), 1)
  assert.equal(existsSync(join(dir, 'r.secret')), false, 'the empty file made for the refused create is gone')
  const rotTaken = await run(['webhooks', 'rotate', '3', '--secret-file', taken, '--allow-writes', '-y'], ENV)
  assert.equal(rotTaken.status, 2, rotTaken.stderr)
  assert.equal(d.seen.filter((s) => s.url === '/v1/webhooks/3/rotate').length, 0, 'the secret was not rotated')
  const rot = await run(['webhooks', 'rotate', '3', '--secret-file', join(dir, 'rot.secret'), '--allow-writes', '-y'], ENV)
  assert.equal(rot.status, 0, rot.stderr)
  noKey(rot, 'webhooks rotate')
  assert.match(readFileSync(join(dir, 'rot.secret'), 'utf8'), new RegExp('^whsec_' + 'ROTATED'))
  assert.equal(statSync(join(dir, 'rot.secret')).mode & 0o777, 0o600)
})

test('keys create and rotate make --secret-file before the service acts, like webhooks: a bad path stops the run with no key made', async (t) => {
  const { door: d, run, dir } = await door(t)
  const taken = join(dir, 'taken.key')
  writeFileSync(taken, 'keep me\n')
  for (const [file, why] of [[taken, /EEXIST/], [join(dir, 'no', 'such', 'folder', 'k.key'), /ENOENT/]] as const) {
    const r = await run(['keys', 'create', '--name', 'x', '--secret-file', file, '--allow-writes'], ENV)
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /cannot make --secret-file/)
    assert.match(r.stderr, why)
  }
  assert.equal(d.seen.filter((s) => s.method === 'POST' && s.url === '/v1/keys').length, 0, 'no key made')
  const rot = await run(['keys', 'rotate', '42', '--secret-file', taken, '--allow-writes', '-y'], ENV)
  assert.equal(rot.status, 2, rot.stderr)
  assert.equal(d.seen.filter((s) => s.url === '/v1/keys/42/rotate').length, 0, 'the key was not rotated')
  assert.equal(readFileSync(taken, 'utf8'), 'keep me\n')
  const ok = await run(['keys', 'create', '--name', 'x', '--secret-file', join(dir, 'new.key'), '--allow-writes', '--json'], ENV)
  assert.equal(ok.status, 0, ok.stderr)
  noKey(ok, 'keys create --secret-file')
  assert.match(readFileSync(join(dir, 'new.key'), 'utf8'), new RegExp('^c_serv_' + 'NEWKEY'))
  assert.equal(statSync(join(dir, 'new.key')).mode & 0o777, 0o600)
})

test('keys limits refuses a value that is not a whole number from 0 to 10000 before any request', async (t) => {
  const { door: d, run } = await door(t)
  for (const bad of ['abc', '-1', '10001', '1.5']) {
    const r = await run(['keys', 'limits', '1', '--max-inflight', bad, '--allow-writes'], ENV)
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`)
  }
  assert.equal(d.seen.filter((s) => s.method === 'PATCH').length, 0)
  const ok = await run(['keys', 'limits', '1', '--max-inflight', '0', '--allow-writes'], ENV)
  assert.equal(ok.status, 0, ok.stderr)
})

test('webhooks update keeps the Authorization header: a new URL alone is refused when one is stored; the header and key flags are sent', async (t) => {
  const { door: d, run } = await door(t)
  const patches = (id: number): Array<Record<string, unknown>> => bodies(d, 'PATCH', `/v1/webhooks/${id}`)
  const refused = await run(['webhooks', 'update', '5', '--url', 'https://new.test/x', '--allow-writes'], ENV)
  assert.equal(refused.status, 2, refused.stderr)
  assert.match(refused.stderr, /webhook 5 sends an Authorization header, and a new URL without one clears it/)
  assert.equal(patches(5).length, 0)
  const token = 'Bearer planted-hook-token-77'
  const kept = await run(['webhooks', 'update', '5', '--url', 'https://new.test/x', '--auth-header-env', 'HOOK_AUTH', '--allow-writes'], { ...ENV, HOOK_AUTH: token })
  assert.equal(kept.status, 0, kept.stderr)
  assert.doesNotMatch(kept.stdout + kept.stderr, /planted-hook-token-77/, 'the header is a secret in the output')
  assert.match(kept.stdout, /stored header \[redacted\]/)
  const cleared = await run(['webhooks', 'update', '5', '--url', 'https://new.test/y', '--clear-auth-header', '--allow-writes'], ENV)
  assert.equal(cleared.status, 0, cleared.stderr)
  const keyed = await run(['webhooks', 'update', '5', '--key-id', '9', '--allow-writes'], ENV)
  assert.equal(keyed.status, 0, keyed.stderr)
  assert.deepEqual(patches(5), [{ url: 'https://new.test/x', auth_header: token }, { url: 'https://new.test/y', auth_header: '' }, { key_id: 9 }])
  assert.equal((await run(['webhooks', 'update', '5', '--auth-header-env', 'HOOK_AUTH', '--clear-auth-header', '--allow-writes'], { ...ENV, HOOK_AUTH: token })).status, 2)
  const none = await run(['webhooks', 'update', '3', '--url', 'https://new.test/z', '--allow-writes'], ENV)
  assert.equal(none.status, 0, `a webhook with no stored header takes a new URL: ${none.stderr}`)
  assert.deepEqual(patches(3), [{ url: 'https://new.test/z' }])
})

test('ws tail ends with exit 3 and the error when the server closes a live subscription for a revoked key (it hung under Bun and ended 13 with no word under Node)', async (t) => {
  const ws = new FakeSocket('revoke')
  const url = await ws.start()
  t.after(() => ws.stop())
  const run = runner(await closedUrl(), home())
  const r = await run(['ws', 'tail', 'slot', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(r.killed, false, `killed after ${r.ms} ms: the tail hung`)
  assert.equal(r.status, 3, r.stderr)
  assert.ok(r.ms < 5000, `${r.ms} ms`)
  assert.match(r.stderr, /key_revoked/)
  noKey(r, 'ws tail revoked')
  assert.deepEqual(ws.seen.map((s) => s.method), ['slotSubscribe'])
  assert.ok(ws.urls.length >= 1 && ws.urls.every((u) => !/api-key/i.test(u)), 'the key never goes in the URL')
})

test('stream tail maps UNAUTHENTICATED and PERMISSION_DENIED to exit 3 and an exhausted RESOURCE_EXHAUSTED to exit 4', async (t) => {
  const run = runner(await closedUrl(), home())
  for (const [status, message, exit] of [[16, 'invalid x-token', 3], [7, 'this key may not use Carbon Stream', 3], [8, 'credits exhausted', 4]] as const) {
    const g = new FakeStream(status, message)
    const url = await g.start()
    t.after(() => g.stop())
    const r = await run(['stream', 'tail', '--slots', '--stream-url', url], ENV, undefined, 20_000)
    assert.equal(r.killed, false, `grpc ${status}: killed after ${r.ms} ms`)
    assert.equal(r.status, exit, `grpc ${status}: ${r.stderr}`)
    noKey(r, `stream tail grpc ${status}`)
    assert.ok(g.seen.some((s) => s.path === '/geyser.Geyser/Subscribe' && s.token), `grpc ${status}: the stream went to --stream-url with its x-token`)
  }
})

test('stream tail prints an update as one JSON line whose createdAt is the ISO time (it was {})', async (t) => {
  const createdAt = new Date('2026-11-22T00:00:00.123Z')
  const g = new FakeStream(0, '', { slot: 381250119, createdAt })
  const url = await g.start()
  t.after(() => g.stop())
  const r = await runner(await closedUrl(), home())(['stream', 'tail', '--slots', '--count', '1', '--stream-url', url], ENV, undefined, 20_000)
  assert.equal(r.status, 0, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines.length, 1, r.stdout)
  const line = JSON.parse(lines[0] as string) as { createdAt: unknown }
  assert.equal(line.createdAt, createdAt.toISOString())
  assert.deepEqual(line, { filters: ['cli'], slot: { slot: '381250119', parent: '381250118', status: 0 }, createdAt: createdAt.toISOString() })
  noKey(r, 'stream tail one update')
})

test('stream tail --failed and --vote add transactions to the tail (--failed showed only failed ones, --vote none at all)', async (t) => {
  const g = new FakeStream(16, 'end of the test', 'transactions')
  const url = await g.start()
  t.after(() => g.stop())
  const run = runner(await closedUrl(), home())
  const slots = async (...args: string[]): Promise<number[]> => {
    const r = await run(['stream', 'tail', ...args, '--stream-url', url], ENV, undefined, 20_000)
    assert.match(r.stderr, /end of the test/, args.join(' '))
    return r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<'transaction' | 'transactionStatus', { slot: string } | undefined>).map((u) => Number((u.transaction ?? u.transactionStatus)?.slot))
  }
  const W = 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa'
  for (const by of [['--tx-include', W], ['--tx-required', W], ['--tx-exclude', W], ['--tx-include', W, '--tx-status'], ['--tx-required', W, '--tx-status']]) {
    assert.deepEqual(await slots(...by), [101], by.join(' '))
    assert.deepEqual(await slots(...by, '--failed'), [101, 102], `${by.join(' ')} --failed`)
    assert.deepEqual(await slots(...by, '--vote'), [101, 103], `${by.join(' ')} --vote`)
    // naming no account, the filter keeps vote false: the service refuses it with both left out
    assert.deepEqual(await slots(...by, '--failed', '--vote'), by[0] === '--tx-exclude' ? [101, 102] : [101, 102, 103], `${by.join(' ')} --failed --vote`)
  }
  const opened = g.seen.length
  const status = await run(['stream', 'tail', '--tx-exclude', W, '--tx-status', '--stream-url', url], ENV, undefined, 20_000)
  assert.equal(status.status, 2, status.stderr)
  assert.match(status.stderr, /--tx-status needs --tx-include or --tx-required/)
  assert.equal(g.seen.length, opened, 'refused before the call')
})

test('the stream unary calls map a refused key to exit 3 and credits to exit 4, like the tail', async (t) => {
  const run = runner(await closedUrl(), home())
  for (const [status, message, exit] of [[16, 'invalid x-token', 3], [8, 'credits exhausted', 4]] as const) {
    const g = new FakeStream(status, message)
    const url = await g.start()
    t.after(() => g.stop())
    for (const cmd of ['slot', 'version', 'replay-info']) {
      const r = await run(['stream', cmd, '--stream-url', url], ENV, undefined, 20_000)
      assert.equal(r.killed, false, `stream ${cmd} grpc ${status}: killed after ${r.ms} ms`)
      assert.equal(r.status, exit, `stream ${cmd} grpc ${status}: ${r.stderr}`)
      noKey(r, `stream ${cmd} grpc ${status}`)
    }
  }
})

test('stream calls on a machine with no CA certificates say how to fix it, exit 2, not retryable (it was UNKNOWN, retryable, exit 1)', async () => {
  const run = runner(await closedUrl(), home())
  const noRoots = { ...ENV, SSL_CERT_FILE: join(ROOT, 'no-such-ca.pem'), SSL_CERT_DIR: join(ROOT, 'no-such-dir') }
  for (const cmd of ['slot', 'version']) {
    const r = await run(['stream', cmd, '--stream-url', 'https://127.0.0.1:9'], noRoots, undefined, 20_000)
    assert.equal(r.status, 2, `stream ${cmd}: ${r.stderr}`)
    assert.match(r.stderr, /the stream client needs the system CA certificates: install the ca-certificates package, or set SSL_CERT_FILE to a CA bundle/)
    assert.match(r.stderr, /retryable: no/)
    noKey(r, `stream ${cmd} without CA certificates`)
  }
})

test('quote --usd asks the USD values: usd true goes in the params, and without it no usd is sent', async (t) => {
  const { door: d, run } = await door(t)
  for (const args of [['--usd'], []]) assert.equal((await run(['quote', 'a', 'b', '1000', ...args, '--json'], ENV)).status, 0, args.join(' '))
  assert.deepEqual(d.seen.filter((s) => s.url === '/rpc').map((s) => (JSON.parse(s.body) as { params: { usd?: boolean } }).params.usd), [true, undefined])
})

test('quote --user-pubkey and --xmm send the signing wallet and the xMM choice and print feeSkipped; a key that is not 32 base58 bytes or an xmm other than 0 or 1 ends 2 before any call; --vote says it delivers nothing', async (t) => {
  const { door: d, run } = await door(t)
  const W = 'HA7t8N44QvoyGyLMYH7NhgiNFeVeUsYQGhtGgMPoQmKa'
  const r = await run(['quote', 'a', 'b', '1000', '--user-pubkey', W, '--xmm', '0', '--json'], ENV)
  assert.equal(r.status, 0, r.stderr)
  assert.equal((JSON.parse(r.stdout) as { feeSkipped?: string }).feeSkipped, 'waived')
  const rpc = d.seen.filter((s) => s.url === '/rpc')
  assert.deepEqual((JSON.parse(rpc.at(-1)!.body) as { params: unknown }).params, { src_mint: 'a', dst_mint: 'b', amount_in: '1000', slippage_bps: 50, user_pubkey: W, xmm: 0 })
  for (const bad of ['abc', W + 'x', '0OIl']) {
    const e = await run(['quote', 'a', 'b', '1000', '--user-pubkey', bad], ENV)
    assert.equal(e.status, 2, bad)
    assert.match(e.stderr, /--user-pubkey must be a base58 32-byte public key/)
  }
  const x = await run(['quote', 'a', 'b', '1000', '--xmm', '2'], ENV)
  assert.equal(x.status, 2)
  assert.match(x.stderr, /--xmm must be 0 or 1/)
  assert.equal(d.seen.filter((s) => s.url === '/rpc').length, rpc.length, 'no call for a bad key or xmm')
  const help = await run(['stream', 'tail', '--help'])
  assert.match(help.stdout, /--vote\s+vote transactions: accepted, but since Alpenglow blocks carry none/)
})

test('stream tail --tx-exclude alone says it is a heavy stream; ws tail block refuses --commitment processed', async (t) => {
  const run = runner(await closedUrl(), home())
  const heavy = await run(['stream', 'tail', '--tx-exclude', 'Vote111111111111111111111111111111111111111'], ENV, undefined, 20_000)
  assert.notEqual(heavy.status, 0)
  assert.match(heavy.stderr, /note: --tx-exclude alone is every other transaction, a heavy stream/)
  const ws = new FakeSocket('notify')
  const url = await ws.start()
  t.after(() => ws.stop())
  const processed = await run(['ws', 'tail', 'block', '--commitment', 'processed', '--count', '1', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(processed.status, 2, processed.stderr)
  assert.match(processed.stderr, /blockSubscribe takes --commitment confirmed or finalized/)
  assert.equal(ws.seen.length, 0)
  const confirmed = await run(['ws', 'tail', 'block', '--commitment', 'confirmed', '--count', '1', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(confirmed.status, 0, confirmed.stderr)
  assert.deepEqual(ws.seen.map((s) => s.method), ['blockSubscribe'])
  assert.equal(((ws.seen[0]?.params as unknown[])[1] as { commitment?: string }).commitment, 'confirmed')
})

test('ws tail price sends the mints named as one object, none for the whole table, and prints the snapshot then the changed rows', async (t) => {
  const ws = new FakeSocket('notify')
  const url = await ws.start()
  t.after(() => ws.stop())
  const run = runner(url, home())
  const named = await run(['ws', 'tail', 'price', 'MintA', 'MintB', '--count', '2', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(named.status, 0, named.stderr)
  assert.deepEqual(named.stdout.trim().split('\n').map((l) => JSON.parse(l) as unknown), [
    { method: 'priceNotification', result: { snapshot: true, solUsd: 132.5, builtUnix: 1796900000, priced: 1, stale: 0, noroute: 0, total: 1, rows: [['MintA', 1.5, 900, 'So11111111111111111111111111111111111111112']] } },
    { method: 'priceNotification', result: { snapshot: false, rows: [['MintA', null, null, null]] } },
  ])
  const all = await run(['ws', 'tail', 'price', '--count', '1', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(all.status, 0, all.stderr)
  assert.deepEqual(ws.seen.filter((s) => s.method === 'priceSubscribe').map((s) => s.params), [[{ mints: ['MintA', 'MintB'] }], null])
})

test('ws tail --count prints exactly that many when more notifications arrive in the same read (the rest were printed too)', async (t) => {
  const ws = new FakeSocket('burst')
  const url = await ws.start()
  t.after(() => ws.stop())
  const r = await runner(url, home())(['ws', 'tail', 'slot', '--count', '1', '--endpoint', url], ENV, undefined, 15_000)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim().split('\n').length, 1, r.stdout)
  assert.match(r.stderr, /closed after 1 notification\n/)
  for (const tail of [['ws', 'tail', 'slot'], ['stream', 'tail', '--slots']]) for (const count of ['0', '-1', 'abc', '1.5']) {
    const bad = await runner(url, home())([...tail, `--count=${count}`, '--endpoint', url], ENV, undefined, 15_000)
    assert.equal(bad.status, 2, `${tail[0]} --count=${count}: ${bad.stderr}`)
    assert.match(bad.stderr, /--count must be a whole number above 0/)
  }
  assert.equal(ws.seen.length, 1, 'no connection for a bad count')
})

test('dca: a quote carries --cycles without --certified (they were dropped, and the SOL cost lacked the deposit), the signer of an opening comes back, --certified goes out only when it is given, and a quote with it but without --cycles or --owner is refused before any call', async (t) => {
  const { door: d, run } = await door(t)
  const open = ['dca', 'build', 'open', '--owner', 'o', '--in', 'a', '--out', 'b', '--cycles', '2', '--total', '10', '--frequency', 'daily', '--json']
  const own = await run(open, ENV)
  assert.equal(own.status, 0, own.stderr)
  assert.deepEqual((JSON.parse(own.stdout) as { signer?: unknown }).signer, { address: 's', certificate: 'Y2VydA==' })
  assert.equal((await run([...open, '--certified'], ENV)).status, 0)
  assert.deepEqual(bodies(d, 'POST', '/dca/open').map((b) => b['certified']), [undefined, true])
  const quote = ['dca', 'quote', 'a', 'b', '1']
  for (const more of [['--cycles', '2'], ['--cycles', '2', '--certified'], []]) assert.equal((await run([...quote, '--owner', 'o', ...more], ENV)).status, 0)
  for (const short of [['--certified'], ['--certified', '--cycles', '2'], ['--certified', '--owner', 'o']]) {
    const r = await run([...quote, ...short], ENV)
    assert.equal(r.status, 2, short.join(' '))
    assert.match(r.stderr, /--certified needs --cycles and --owner/)
  }
  assert.deepEqual(d.seen.filter((s) => s.url.startsWith('/dca/quote')).map((s) => s.url), ['&cycles=2', '&certified=true&cycles=2', ''].map((q) => '/dca/quote?inputMint=a&outputMint=b&amount=1&owner=o' + q))
})

test('quote ends 1 when the answer gives a minimum under the slippage asked (it was printed as a good quote)', async (t) => {
  const { run } = await door(t, { quoteLoose: true })
  const r = await run(['quote', 'a', 'b', '1000'], ENV)
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, /not used: the service answered a minimum of 1, under the 50 bps of slippage you asked/)
  assert.equal(r.stdout, '')
})

test('plain output cuts no table cell, pads no column past 100, keeps a column that holds objects (err), and gives each list item under a key one bullet', async () => {
  const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYVCJjBRah7iCGHG3mjmpCCBzJ7eChxbtESf9UcJiKcLyH7rJg3wHq'
  assert.equal(SIG.length, 88)
  const owner = '11111111111111111111111111111111'
  const answers: Record<string, unknown> = {
    getHealth: 'ok',
    getLatestBlockhash: { context: { slot: 381250119 }, value: { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 450473151 } },
    getSignaturesForAddress: [
      { signature: SIG.slice(0, 87) + 'a', slot: 381250119, err: null, memo: null, blockTime: 1795000000, confirmationStatus: 'finalized' },
      { signature: SIG, slot: 381250101, err: { InstructionError: [0, { Custom: 6001 }] }, memo: null, blockTime: 1794999990, confirmationStatus: 'finalized' },
      { signature: SIG.slice(0, 87) + 'b', slot: 381250099, err: { InstructionError: [1, { BorshIoError: 'Unexpected length of input '.repeat(12) }] }, memo: null, blockTime: 1794999989, confirmationStatus: 'finalized' },
    ],
    getMultipleAccounts: { context: { slot: 381250119 }, value: [{ lamports: 1, owner, space: 0 }, null, { lamports: 2, owner, space: 0 }] },
  }
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const b = JSON.parse(String(init?.body)) as { id: number; method: string }
    return Response.json({ jsonrpc: '2.0', id: b.id, result: answers[b.method] })
  }
  const plain = async (args: string[]): Promise<string> => {
    let out = ''
    assert.equal(await main(args, { stdout: (s) => void (out += s), stderr: () => undefined, env: { CARBIUM_KEY: SERVICE, CARBIUM_CONFIG_DIR: home() }, fetch }), 0)
    return out
  }
  const checks = await plain(['test'])
  assert.match(checks, /^getLatestBlockhash +slot 381250119, valid until block height 450473151 +\d+$/m, checks)
  const sigs = await plain(['rpc', 'getSignaturesForAddress', 'Addr'])
  assert.match(sigs, /^signature +slot +err +blockTime +confirmationStatus$/m, sigs)
  assert.match(sigs, new RegExp(`^${SIG} +381250101 +\\{"InstructionError":\\[0,\\{"Custom":6001\\}\\]\\} +1794999990 +finalized$`, 'm'), sigs)
  assert.deepEqual(sigs.split('\n').filter((l) => l.length > 250).map((l) => l.slice(0, 88)), [SIG.slice(0, 87) + 'b'], `only the row with the long cell runs past its column:\n${sigs}`)
  const accounts = await plain(['rpc', 'getMultipleAccounts', '["A","B","C"]'])
  assert.deepEqual(accounts.split('\n').filter((l) => /^ *- /.test(l)), ['  - lamports: 1', '  - null', '  - lamports: 2'], accounts)
  assert.equal(accounts.split('\n').filter((l) => l === `    owner: ${owner}`).length, 2, accounts)
})

test('the cost gate on the credit figures served now: a token scan by programId and a walk over 1,000 credits need --confirm-cost, cheaper shapes go as written', async (t) => {
  const { door: d, run } = await door(t)
  assert.equal((await run(['rpc', 'getProgramAccounts', 'p', '{"filters":[{"dataSize":165}]}'], ENV)).status, 0)
  assert.deepEqual(rpcCalls(d).at(-1)?.params, ['p', { filters: [{ dataSize: 165 }] }])
  assert.equal((await run(['rpc', 'getProgramAccounts', 'p'], ENV)).status, 0)
  const keys = JSON.stringify([Array.from({ length: 300 }, (_, i) => `Acc${i}`)])
  assert.equal((await run(['rpc', 'getMultipleAccounts', '--params-json', keys], ENV)).status, 0)
  const scan = await run(['rpc', 'getTokenAccountsByOwner', '--params-json', '["o",{"programId":"x"}]'], ENV)
  assert.equal(scan.status, 2, scan.stderr)
  assert.match(scan.stderr, /up to 9,981 credits \(1 for 20 accounts, then 1 per extra account\)/)
  const walk = await run(['rpc', 'getTransactionsForAddress', '--params-json', '["a",{"transactionDetails":"full"}]'], ENV)
  assert.equal(walk.status, 2, walk.stderr)
  assert.match(walk.stderr, /walk can cost up to 1001 credits/)
  assert.equal((await run(['rpc', 'getTransactionsForAddress', '--params-json', '["a",{"transactionDetails":"full","limit":100}]'], ENV)).status, 0)
  assert.equal((await run(['rpc', 'getTransactionsForAddress', '--params-json', '["a",{"sortOrder":"asc","filters":{"slot":{"gte":1}}}]'], ENV)).status, 0)
  assert.equal((await run(['rpc', 'getTokenAccountsByOwner', '--params-json', '["o",{"programId":"x"}]', '--confirm-cost'], ENV)).status, 0)
  assert.deepEqual(rpcCalls(d).map((c) => c.method), ['getProgramAccounts', 'getProgramAccounts', 'getMultipleAccounts', 'getTransactionsForAddress', 'getTransactionsForAddress', 'getTokenAccountsByOwner'])
  assert.equal((await run(['rpc', 'getTokenLargestAccounts', 'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1'], ENV)).status, 0)
  const last = rpcCalls(d).at(-1)
  assert.deepEqual([last?.method, last?.params], ['getTokenLargestAccounts', ['bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1']])
})

test("a wallet's token payments are asked for as the guide says: tokenAccounts fetches no transaction, so its walk is not held back; tokenTransfer and full are", async (t) => {
  const { door: d, run } = await door(t)
  const walk = (cfg: Record<string, unknown>) => run(['rpc', 'getTransactionsForAddress', '--params-json', JSON.stringify(['a', cfg])], ENV)
  const free = [{ filters: { tokenAccounts: 'balanceChanged' } }, { limit: 1000, filters: { tokenAccounts: 'all' } }, { filters: { tokenAccounts: 'balanceChanged', slot: { gte: 1 } } }, { transactionDetails: 'full', limit: 0 }]
  for (const cfg of free) {
    const r = await walk(cfg)
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(rpcCalls(d).at(-1)?.params, ['a', cfg])
  }
  for (const [cfg, most] of [
    [{ filters: { tokenTransfer: { direction: 'in' } } }, 1001], [{ transactionDetails: 'full', filters: { tokenAccounts: 'balanceChanged' } }, 1001],
    [{ transactionDetails: 'full', filters: { slot: { gte: 1 } } }, 1025], [{ transactionDetails: 'full', limit: 5000 }, 1001], [{ transactionDetails: 'full', limit: -5 }, 1001],
    [{ transactionDetails: 'full', limit: '10' }, 1001], [{ filters: { tokenTransfer: {} }, limit: '100' }, 1001], // the service reads a limit that is no number as 1000
  ] as const) {
    const r = await walk(cfg)
    assert.equal(r.status, 2, JSON.stringify(cfg))
    assert.ok(r.stderr.includes(`walk can cost up to ${most} credits; lower limit, or leave out full and tokenTransfer`), r.stderr)
  }
  assert.equal(rpcCalls(d).length, free.length, 'a walk that was held back reached the service')
})

test('account API alignment: the das scope and cap class, one limit at a time, and no Terms prompt when no Terms are asked', async (t) => {
  const { door: d, run } = await door(t)
  const made = await run(['keys', 'create', '--scope', 'rpc,das', '--allow-writes', '--json'], ENV)
  assert.equal(made.status, 0, made.stderr)
  assert.deepEqual(bodies(d, 'POST', '/v1/keys')[0]?.['scope'], ['rpc', 'das'])
  assert.equal((await run(['keys', 'scope', '1', 'das', '--allow-writes'], ENV)).status, 0)
  assert.deepEqual(bodies(d, 'PATCH', '/v1/keys/1/scope')[0]?.['scope'], ['das'])
  const help = await run(['keys', 'create', '--help'])
  assert.match(help.stdout, /rpc, ws, grpc, quote, das/)
  assert.doesNotMatch(help.stdout, /default rpc/)
  assert.match((await run(['keys', 'caps', '--help'])).stdout, /gpa, das\)/)
  assert.equal((await run(['keys', 'limits', '1', '--max-inflight', '0', '--allow-writes'], ENV)).status, 0)
  assert.equal((await run(['keys', 'limits', '1', '--max-connections', '3', '--allow-writes'], ENV)).status, 0)
  assert.deepEqual(bodies(d, 'PATCH', '/v1/keys/1/limits'), [{ max_inflight: 0 }, { max_connections: 3 }])
  const neither = await run(['keys', 'limits', '1', '--allow-writes'], ENV)
  assert.equal(neither.status, 2)
  assert.match(neither.stderr, /give --max-connections, --max-inflight or both/)
  const { door: d2, run: run2 } = await door(t, { emptyTerms: true })
  const login = await run2(['login', '--email', 'a@b.c'], {}, '123456\n')
  assert.equal(login.status, 0, login.stderr)
  assert.doesNotMatch(login.stderr, /Terms/)
  assert.equal(bodies(d2, 'POST', '/v1/login/pin')[0]?.['terms_version'], '')
  assert.equal(bodies(d2, 'POST', '/v1/login/pin/verify')[0]?.['terms_version'], '')
})

test('wallet sign-in takes a base58 signature 88 characters long (it was read as base64 and refused); base64 still works', async (t) => {
  const { door: d, run } = await door(t)
  const w = wallet88()
  t.diagnostic(`a base58 signature of 88 characters after ${w.tries} key pair(s)`)
  const r = await run(['login', '--wallet', w.pubkey, '--json'], {}, w.signature + '\n')
  assert.equal(r.status, 0, r.stderr)
  noKey(r, 'login --wallet')
  assert.ok(r.stdout.includes(WALLET_MESSAGE), 'the message to sign is on stdout')
  const verify = bodies(d, 'POST', '/v1/auth/wallet').filter((b) => b['step'] === 'verify')
  assert.deepEqual(verify, [{ step: 'verify', wallet: w.pubkey, nonce_token: 'nt-1', signature: w.signature }])
  const b64 = w.raw.toString('base64')
  assert.ok(b64.length === 88 && b64.endsWith('=='))
  assert.equal((await run(['login', '--wallet', w.pubkey], {}, b64 + '\n')).status, 0)
})

const PARTNER = JSON.stringify({ kind: 'maker', name: 'Ada', message: 'Hats for all', details: { felt: 'wool', sheep: 'Mine' } })
test('partners request shows the whole request and sends it only after a yes: with the account key, or without one with a solved challenge', async (t) => {
  const { door: d, run } = await door(t)
  const sent = () => d.seen.filter((s) => s.method === 'POST' && s.url === '/v1/partners')
  const asked = await run(['partners', 'questions', 'maker', '--json'], {})
  const maker = JSON.parse(asked.stdout) as { common: Array<{ id: string; required: boolean }>; details: Array<{ id: string }> }
  assert.deepEqual([maker.details.map((f) => f.id), maker.common.map((f) => [f.id, f.required])], [['felt', 'sheep', 'sizes'], [['name', true], ['website', false], ['message', true]]], 'a hat maker may leave the website out')
  assert.deepEqual(JSON.parse((await run(['partners', 'questions', '--json'], {})).stdout), { kinds: [{ id: 'maker', name: 'Hat maker' }, { id: 'other', name: 'Something else' }], common: PARTNER_QUESTIONS.common })
  const no = await run(['partners', 'request', '--answers', PARTNER], ENV)
  assert.equal(no.status, 5, no.stderr)
  assert.match(no.stderr, /A partner request to Carbium, in your name\nKind: Hat maker\nYour name: Ada\nWhat shall we do\?: Hats for all\nFelt: Wool\nWhose sheep\?: Mine\nSent with: carbium \d[\d.]*\n/)
  assert.equal(sent().length, 0, 'nothing goes out without a yes')
  const yes = await run(['partners', 'request', '--answers', '-', '-y', '-q', '--json'], ENV, PARTNER)
  assert.equal(yes.status, 0, yes.stderr)
  assert.match(yes.stderr, /Whose sheep\?: Mine/, 'the text shows with -q too')
  const body = JSON.parse(sent()[0]!.body) as { id: string; pow?: unknown; source: string }
  assert.deepEqual([(JSON.parse(yes.stdout) as { reference: string }).reference, body.pow, sent()[0]!.headers['authorization']], [body.id.slice(0, 8), undefined, `Bearer ${ACCOUNT}`])
  assert.match(body.source, /^carbium \d/)
  const visitor = await run(['partners', 'request', '--answers', PARTNER, '-y'], {})
  assert.equal(visitor.status, 0, visitor.stderr)
  const second = JSON.parse(sent()[1]!.body) as { id: string; pow: { challenge: string; nonce: number } }
  assert.deepEqual([second.id, second.pow.challenge, typeof second.pow.nonce, sent()[1]!.headers['authorization']], [body.id, 'chal', 'number', undefined])
  for (const [answers, why] of [['{"kind":"maker","name":"Ada","message":"Hats for all","details":{"felt":"wool"}}', /still open: sheep/], ['{"kind":"bank"}', /kind is one of maker, other/], ['[]', /usage: carbium partners request/], [JSON.stringify({ kind: 'maker', name: 'Ada', message: { note: ACCOUNT }, details: { felt: 'none' } }), /message: a text or a list of texts is needed/], [JSON.stringify({ kind: 'maker', name: 'Ada', message: 'Hats for all', details: { felt: 'none', sizes: [{ note: ACCOUNT }] } }), /sizes: a text or a list of texts is needed/], [JSON.stringify({ kind: 'maker', name: 'Ada', message: `my key is ${ACCOUNT}`, details: { felt: 'none' } }), /message: holds a key/], [JSON.stringify({ kind: 'maker', name: 'Ada', message: 'Hats for all', details: ['wool'] }), /the answers are one object/], ['x', /not valid JSON|Unexpected token/]] as const) {
    const r = await run(['partners', 'request', '--answers', '-', '-y'], ENV, answers)
    noKey(r, 'partners request')
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, why)
  }
  assert.equal(sent().length, 2)
})

test('every command path runs against the local servers: one fixture each, the planted keys never print, nothing sends', async (t) => {
  // known positives: both checks fire on a planted leak and a planted send
  assert.throws(() => noKey({ stdout: `x ${SERVICE}`, stderr: '' }, 'planted'))
  assert.throws(() => noSend([{ url: '/rpc', body: JSON.stringify([{ method: 'getSlot' }, { method: 'sendTransaction' }]) }]))
  assert.throws(() => noSend([{ url: '/dca/send', body: '{}' }]))
  await main(['--help'], { stdout: () => undefined, stderr: () => undefined, env: {} })
  const cmds = allCommands()
  const d = new CliDoor({ serviceKey: SERVICE, accountKey: ACCOUNT, access: 'full' })
  const base = await d.start()
  t.after(() => d.stop())
  const ws = new FakeSocket('notify')
  const wsUrl = await ws.start()
  t.after(() => ws.stop())
  const w = wallet88()
  interface Fixture { args?: string[]; input?: string; status?: number | 'nonzero'; check?: (r: Run) => void }
  const tail = (...a: string[]): Fixture => ({ args: [...a, '--endpoint', wsUrl] })
  const nonzero = (...a: string[]): Fixture => ({ args: a, status: 'nonzero' })
  const WALK: Record<string, Fixture[]> = {
    'config list': [{}], 'config get': [{ args: ['endpoint'] }], 'config set': [{ args: ['streamUrl', 'https://stream.example.test:9443'] }], 'config reset': [{ args: ['endpoint'] }, { args: ['--all', '-y'] }], 'config profiles': [{}], 'config use': [{ args: ['other'] }],
    completion: [{ args: ['bash'] }, { args: ['zsh'] }, { args: ['fish'] }], endpoints: [{}], doctor: [{}],
    login: [
      { args: ['--key'], input: ACCOUNT + '\n' },
      { args: ['--email', 'a@b.c', '--accept-terms'], input: '123456\n' },
      { args: ['--wallet', w.pubkey], input: w.signature + '\n', check: () => assert.ok(bodies(d, 'POST', '/v1/auth/wallet').some((b) => b['signature'] === w.signature)) },
    ],
    logout: [{}], whoami: [{}, { args: ['--activity'] }], 'keys save': [{ args: ['main'], input: SERVICE + '\n' }],
    rpc: [...['getSlot', 'getHealth', 'getVersion', 'getLatestBlockhash', 'getBlock 7', 'getTransaction sig', 'getSignaturesForAddress a', 'getProgramAccounts p --confirm-cost', 'getEpochInfo', 'getVoteAccounts', 'getClusterNodes', 'getAccountInfo 11111111111111111111111111111111'].map((m) => ({ args: m.split(' ') })), { args: ['getBalance', 'x'], status: 1, check: (r) => assert.match(r.stderr, /Invalid param/) }],
    'rpc list': [{}], das: [{ args: ['getAsset', 'id=x'] }, { args: ['getTokenAccounts', 'owner=o', 'limit=5'] }], 'das list': [{}],
    quote: [{ args: ['a', 'b', '1000'] }], 'swap build': [{ args: ['q1', 'w'] }, { args: ['q1', 'w', '--fee-payer', 'cqVSBkuQq8HkkY81uuVbSJGMvV2YJ1inQawDdGjC9P8'] }, { args: ['refuse:token_x', 'w'], status: 1 }], prices: [{ args: ['a', 'b'] }], health: [{}], test: [{}],
    'ws tail': [tail('slot', '--count', '2'), tail('root', '--count', '1'), tail('slotsUpdates', '--count', '1'), tail('account', 'Acc1', '--count', '1'), tail('program', 'Prog1', '--count', '1'), tail('logs', 'all', '--count', '1'), tail('signature', 'Sig1'), tail('block', 'all', '--count', '1', '--commitment', 'finalized'), tail('price', 'MintA', '--count', '1')],
    'stream tail': [nonzero('--slots', '--count', '1')], 'stream slot': [nonzero()], 'stream block-height': [nonzero()], 'stream latest-blockhash': [nonzero()], 'stream blockhash-valid': [nonzero('h')], 'stream version': [nonzero()], 'stream ping': [nonzero('1')], 'stream replay-info': [nonzero()],
    'keys list': [{}], 'keys create': [{ args: ['--name', 'x'] }], 'keys rotate': [{ args: ['42'] }], 'keys revoke': [{ args: ['42'] }], 'keys delete': [{ args: ['42'] }], 'keys rename': [{ args: ['1', 'n'] }], 'keys scope': [{ args: ['1', 'rpc,das'] }], 'keys caps': [{ args: ['1'] }, { args: ['1', '--set', 'das=5'] }], 'keys allowlist': [{ args: ['1'] }, { args: ['1', '--add', '203.0.113.7'] }], 'keys limits': [{ args: ['1', '--max-inflight', '0'] }],
    'webhooks list': [{}], 'webhooks get': [{ args: ['3'] }], 'webhooks deliveries': [{ args: ['3'] }], 'webhooks create': [{ args: ['--key-id', '1', '--url', 'https://h.test/x', '--address', 'a', '--secret-file', '{home}/wh.secret'] }], 'webhooks update': [{ args: ['3', '--name', 'n'] }], 'webhooks pause': [{ args: ['3'] }], 'webhooks resume': [{ args: ['3'] }], 'webhooks test': [{ args: ['3'] }], 'webhooks rotate': [{ args: ['3', '--secret-file', '{home}/rot.secret'] }], 'webhooks delete': [{ args: ['3'] }],
    usage: [{}, { args: ['--daily'] }, { args: ['--hourly'] }, { args: ['--latency'] }, { args: ['--load'] }, { args: ['--quote'] }], balance: [{}], account: [{}], 'account invoices': [{}], 'account payments': [{}], 'account crypto-intent': [{ args: ['5'] }], modules: [{}], 'modules enable': [{ args: ['quote'] }], plans: [{}],
    'partners questions': [{}, { args: ['maker'] }], 'partners request': [{ args: ['--answers', PARTNER, '-y'] }],
    'dca quote': [{ args: ['a', 'b', '1'] }], 'dca positions': [{ args: ['o'] }], 'dca history': [{ args: ['o'] }], 'dca position': [{ args: ['p'] }], 'dca health': [{}],
    'dca build open': [{ args: ['--owner', 'o', '--in', 'a', '--out', 'b', '--cycles', '2', '--total', '10', '--frequency', 'daily'] }], 'dca build update': [{ args: ['--owner', 'o', '--position', 'p', '--pause'] }], 'dca build withdraw': [{ args: ['--owner', 'o', '--position', 'p', '--amount', '0'] }], 'dca build close': [{ args: ['--owner', 'o', '--position', 'p'] }],
    'tokens lookup': [{ args: ['m'] }], 'tokens search': [{ args: ['sol', '--no-token22'] }], 'tokens batch': [{ args: ['a', 'b'] }], 'tokens image': [{ args: ['m'] }],
  }
  const paths = cmds.map((c) => c.path.join(' '))
  assert.deepEqual(paths.filter((p) => !WALK[p]?.length), [], 'every command path has a fixture')
  assert.deepEqual(Object.keys(WALK).filter((p) => !paths.includes(p)), [], 'every fixture names a command path')
  let n = 0
  for (const c of cmds) {
    for (const f of WALK[c.path.join(' ')] ?? []) {
      const dir = home()
      const writes = c.access === 'write' || c.access === 'destructive' ? ['--allow-writes', '-y'] : []
      const args = [...c.path, ...(f.args ?? []).map((a) => a.replace('{home}', dir)), ...writes]
      const r = await runner(base, dir)(args, ENV, f.input, 20_000)
      const label = args.join(' ')
      noKey(r, label)
      if (r.killed) t.diagnostic(`${label}: killed at the 20 s timeout`)
      if (f.status === 'nonzero') assert.notEqual(r.status, 0, `${label} exited 0`)
      else assert.equal(r.status, f.status ?? 0, `${label} exited ${r.status}: ${r.stderr}`)
      f.check?.(r)
      n++
    }
  }
  t.diagnostic(`${n} fixtures over ${paths.length} command paths, ${d.seen.length} door requests, ${ws.seen.length} socket messages`)
  noSend(d.seen)
  assert.ok(!ws.seen.some((s) => /send/i.test(s.method)))
  assert.ok(d.seen.some((s) => s.url === '/v1/keys/42/revoke') && d.seen.some((s) => s.method === 'DELETE' && s.url === '/v1/webhooks/3'), 'the destructive fixtures reached the door')
  assert.ok(ws.seen.some((s) => s.method === 'blockSubscribe'), 'the ws fixtures reached the socket server')
})

test('writes are off by default, refused with a read-only key, and go through with --allow-writes and a full key; raw keys land in the 0600 file only', async (t) => {
  const { door: readDoor, run, dir } = await door(t, { access: 'read' })
  const env = { CARBIUM_ACCOUNT_KEY: ACCOUNT }
  const off = await run(['keys', 'create', '--name', 'x'], env)
  assert.equal(off.status, 3)
  assert.match(off.stderr, /writes are off[\s\S]*carbium login --email <address> --full/)
  assert.equal((await run(['login', '--full'], {})).status, 2, '--full alone is no way to sign in, so no hint may name it alone')
  assert.equal(readDoor.seen.length, 0, 'no request before the local refusal')
  const ro = await run(['keys', 'create', '--name', 'x', '--allow-writes'], env)
  assert.equal(ro.status, 3)
  assert.match(ro.stderr, /read-only[\s\S]*carbium login --email <address> --full/)
  assert.deepEqual(readDoor.seen.map((s) => `${s.method} ${s.url}`), ['GET /v1/api-key'])
  const { run: lowered } = await door(t, { access: 'full', writeRefused: true })
  const late = await lowered(['keys', 'create', '--name', 'x', '--allow-writes'], env)
  assert.match(late.stderr, /this key is read only[\s\S]*carbium login --email <address> --full/)
  const fullDoor = new CliDoor({ serviceKey: SERVICE, accountKey: ACCOUNT, access: 'full' })
  const run2 = runner(await fullDoor.start(), dir)
  t.after(() => fullDoor.stop())
  const made = await run2(['keys', 'create', '--name', 'x', '--allow-writes', '--json'], env)
  assert.equal(made.status, 0, made.stderr)
  noKey(made, 'keys create')
  assert.ok(fullDoor.seen.some((s) => s.method === 'POST' && s.url === '/v1/keys'))
  const out = JSON.parse(made.stdout) as { keyId: number; savedAs: string }
  assert.equal(out.keyId, 42)
  const file = join(dir, 'cfg', 'carbium', 'credentials.json')
  assert.ok(existsSync(file))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.match(readFileSync(file, 'utf8'), new RegExp('c_serv_' + 'NEWKEY'))
  const destructive = await run2(['keys', 'revoke', '42', '--allow-writes'], env)
  assert.equal(destructive.status, 5, 'no terminal and no -y: confirmation needed')
  assert.equal(fullDoor.seen.filter((s) => s.url.endsWith('/revoke')).length, 0)
  const yes = await run2(['keys', 'revoke', '42', '--allow-writes', '-y'], env)
  assert.equal(yes.status, 0, yes.stderr)
  assert.equal(fullDoor.seen.filter((s) => s.url.endsWith('/revoke')).length, 1)
  const wh = await run2(['webhooks', 'create', '--key-id', '1', '--url', 'https://h.test/x', '--address', 'a', '--secret-file', join(dir, 'wh.secret'), '--allow-writes'], env)
  assert.equal(wh.status, 0, wh.stderr)
  noKey(wh, 'webhooks create')
  assert.match(readFileSync(join(dir, 'wh.secret'), 'utf8'), /^whsec_SECRET/)
  assert.equal(statSync(join(dir, 'wh.secret')).mode & 0o777, 0o600)
})

test('login --key from stdin stores the key, whoami works, logout forgets it; the stored key is never printed', async (t) => {
  const { door: d, run } = await door(t)
  const login = await run(['login', '--key'], {}, ACCOUNT + '\n')
  assert.equal(login.status, 0, login.stderr)
  noKey(login, 'login')
  const who = await run(['whoami', '--json'])
  assert.equal(who.status, 0, who.stderr)
  noKey(who, 'whoami')
  assert.equal((JSON.parse(who.stdout) as { key: { access: string } }).key.access, 'full')
  assert.equal((await run(['config', 'list'])).status, 0)
  noKey(await run(['config', 'list']), 'config list')
  const save = await run(['keys', 'save', 'main'], {}, SERVICE + '\n')
  assert.equal(save.status, 0, save.stderr)
  const slot = await run(['rpc', 'getSlot'])
  assert.equal(slot.status, 0, slot.stderr)
  assert.equal(d.seen.at(-1)?.headers['x-api-key'], SERVICE)
  const out = await run(['logout'])
  assert.equal(out.status, 0)
  const after = await run(['rpc', 'getSlot'])
  assert.equal(after.status, 0, after.stderr)
  assert.equal(d.seen.at(-1)?.headers['x-api-key'], undefined, 'after logout the call goes out with no key')
})

test('with no key: the public commands answer and send no key; a call that needs one ends 3 with the service\'s words and what to do; WebSocket and stream commands refuse before connecting', async (t) => {
  const { door: d, run } = await door(t)
  const ws = new FakeSocket('notify')
  const wsUrl = await ws.start()
  t.after(() => ws.stop())
  for (const args of [['quote', 'a', 'b', '1000'], ['swap', 'build', 'q1', 'pk'], ['prices', 'a', 'b'], ['health'], ['test'], ['rpc', 'getSlot'], ['rpc', 'getLatestBlockhash']]) {
    const r = await run(args)
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`)
  }
  const rpc = d.seen.filter((s) => new URL(s.url, 'http://x').pathname === '/rpc')
  assert.ok(rpc.length >= 7)
  assert.ok(rpc.every((s) => s.headers['x-api-key'] === undefined && s.headers['authorization'] === undefined && !/api-key/i.test(s.url)), 'no key carrier on any call')
  for (const args of [['rpc', 'getBalance', 'x'], ['das', 'getAsset', 'id=x']]) {
    const r = await run(args)
    assert.equal(r.status, 3, `${args.join(' ')}: ${r.stderr}`)
    assert.match(r.stderr, /auth error KEY_REQUIRED: this call needs an api key/)
    assert.match(r.stderr, /what to do: run carbium login/)
  }
  const json = await run(['rpc', 'getBalance', 'x', '--json'])
  assert.equal(json.status, 3)
  assert.equal((JSON.parse(json.stderr) as { error: { reason: string } }).error.reason, 'KEY_REQUIRED')
  for (const args of [['ws', 'tail', 'slot', '--endpoint', wsUrl], ['test', '--ws', '--endpoint', wsUrl], ['stream', 'slot']]) {
    const r = await run(args)
    assert.equal(r.status, 3, `${args.join(' ')}: ${r.stderr}`)
    assert.match(r.stderr, /carbium: no service key\n {2}run carbium login/)
  }
  assert.equal(ws.urls.length, 0, 'no socket was opened')
  const help = await run(['quote', '--help'])
  assert.match(help.stdout, /access: no key \(30 calls a minute per IP address in all\), or a service key/)
  assert.match((await run(['ws', 'tail', '--help'])).stdout, /access: service key/)
})

test('with no key at the public limit: the answer is retried at the service\'s pace, then ends 4 naming the wait; with a key the same door answers', async (t) => {
  const { door: d, run } = await door(t, { publicLimited: true })
  const r = await run(['rpc', 'getSlot'])
  assert.equal(r.status, 4, r.stderr)
  assert.match(r.stderr, /rate_limit error PUBLIC_LIMITED: no-key limit for your address reached/)
  assert.match(r.stderr, /retryable: yes, after 600 ms {2}http: 429/)
  assert.match(r.stderr, /what to do: wait the time shown, or run carbium login/)
  const calls = d.seen.filter((s) => new URL(s.url, 'http://x').pathname === '/rpc')
  assert.equal(calls.length, 4, 'four attempts, no more')
  // without the service's wait the first retry comes within 500 ms (250 ms and up to 250 ms more)
  for (let i = 1; i < calls.length; i++) assert.ok((calls[i] as { at: number }).at - (calls[i - 1] as { at: number }).at >= 600, 'never sooner than the service asked')
  const keyed = await run(['rpc', 'getSlot'], ENV)
  assert.equal(keyed.status, 0, keyed.stderr)
  noKey(keyed, 'keyed getSlot')
})

test("the month's quotes used up: exit 4, and what to do speaks of quotes, never of credits", async (t) => {
  for (const [status, code, reason, says] of [
    [402, -32002, 'FREE_QUOTES_SPENT', /do not retry\. They start again on the 1st/],
    [429, -32005, 'QUOTES_SPENT', /up to 10 quote and prices calls a second until the 1st/],
  ] as const) {
    const { run } = await door(t, { quoteRefused: { status, error: { code, message: "this month's quotes are used up", data: { reason } } } })
    const r = await run(['quote', 'a', 'b', '1'], ENV)
    assert.equal(r.status, 4, r.stderr)
    const todo = /what to do: (.*)/.exec(r.stderr)?.[1] ?? ''
    assert.match(todo, says)
    assert.doesNotMatch(todo, /credit/)
  }
})

test('login --email: terms, proof of work, PIN, a minted read key and the revealed service key, all stored', async (t) => {
  const { door: d, run, dir } = await door(t)
  const r = await run(['login', '--email', 'a@b.c', '--accept-terms', '--json'], {}, '123456\n')
  assert.equal(r.status, 0, r.stderr)
  noKey(r, 'login --email')
  const paths = d.seen.map((s) => `${s.method} ${s.url}`)
  assert.deepEqual(paths.slice(0, 4), ['GET /v1/terms', 'GET /v1/signup/challenge', 'POST /v1/login/pin', 'POST /v1/login/pin/verify'])
  assert.ok(paths.includes('POST /v1/account/api-keys') && paths.includes('GET /v1/keys') && paths.includes('POST /v1/keys/1/secret'))
  const pin = JSON.parse(d.seen[2]!.body) as { pow: { challenge: string; nonce: number }; terms_version: string }
  assert.equal(pin.pow.challenge, 'chal')
  assert.equal(typeof pin.pow.nonce, 'number')
  assert.equal(pin.terms_version, 'v1')
  const creds = JSON.parse(readFileSync(join(dir, 'cfg', 'carbium', 'credentials.json'), 'utf8')) as { profiles: { default: { accountKey: { value: string; access: string }; serviceKeys: Record<string, { value: string }>; writes: boolean } } }
  assert.equal(creds.profiles.default.accountKey.value, 'c_acct_' + 'MINTED0000000000000000')
  assert.equal(creds.profiles.default.accountKey.access, 'read')
  assert.equal(creds.profiles.default.serviceKeys['default']?.value, 'c_serv_' + 'REVEALED00000000000000')
  assert.equal(creds.profiles.default.writes, false)
})

test('login --email over the registration cap ends 4 with the service\'s words and asks for no code (an account API 429 ended 1)', async (t) => {
  const { door: d, run } = await door(t)
  const r = await run(['login', '--email', 'capped@b.c', '--accept-terms'])
  assert.equal(r.status, 4, r.stderr)
  assert.match(r.stderr, /account error rate_limited: registration cap \(ip\)\n {2}retryable: no {2}http: 429/)
  assert.match(r.stderr, /what to do: the sign-up was refused by the service; see the message/)
  assert.equal(d.seen.filter((s) => s.url === '/v1/login/pin').length, 1)
  assert.ok(!d.seen.some((s) => s.url === '/v1/login/pin/verify'), 'no code is asked for')
})

test('an account key the service refuses ends 3 with what to do, after one request (an account API 401 ended 1); a refused wallet sign-in still ends 1', async (t) => {
  const { door: d, run } = await door(t)
  const r = await run(['whoami'], { CARBIUM_ACCOUNT_KEY: 'c_acct_' + 'REVOKEDcliaccount000000' })
  assert.equal(r.status, 3, r.stderr)
  assert.match(r.stderr, /account error unauthorized: authentication required\n {2}retryable: no {2}http: 401/)
  assert.match(r.stderr, /what to do: the service refused the account key or session \(revoked, expired or unknown\): run carbium login --key, --email or --wallet; or set CARBIUM_ACCOUNT_KEY/)
  assert.deepEqual(d.seen.map((s) => `${s.method} ${s.url}`), ['GET /v1/api-key'])
  noKey(r, 'whoami with a revoked key')
  assert.equal((await run(['whoami', '--json'], { CARBIUM_ACCOUNT_KEY: 'c_acct_' + 'REVOKEDcliaccount000000' })).status, 3)
  const { run: signIn } = await door(t, { walletRefused: true })
  const w = wallet88()
  const v = await signIn(['login', '--wallet', w.pubkey], {}, w.signature + '\n')
  assert.equal(v.status, 1, v.stderr)
  assert.match(v.stderr, /account error unauthorized: authentication required/)
  assert.doesNotMatch(v.stderr, /refused the account key/)
})

test('a quote refused as too small names the least amount in to send (it showed the message only); --json carries error.data', async (t) => {
  const { run } = await door(t, { quoteDust: true })
  const r = await run(['quote', 'a', 'b', '1000'], ENV)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /request error -32602: amount too small: the output rounds to nothing/)
  assert.match(r.stderr, /what to do: send at least 612597353645 base units of the source mint, or clearly more/)
  const j = await run(['quote', 'a', 'b', '1000', '--json'], ENV)
  assert.equal(j.status, 1, j.stderr)
  assert.equal((JSON.parse(j.stderr.trim().split('\n').at(-1) ?? '') as { error: { data: { min_amount_in: number } } }).error.data.min_amount_in, 612597353645)
})

test('a refused quote shows what the service names: the labels that would work, the plain reason, the most a curve pays (only --json had them)', async (t) => {
  for (const [status, error, details] of [
    [400, { code: -32052, message: 'dex names a venue family the quote upstream does not have', data: { known_dex: ['r-amm', 'o-whirlpool'] } }, 'known_dex r-amm, o-whirlpool'],
    [200, { code: -32051, message: 'no route', data: { reason: 'no_landable_route', why: 'dust_gate', message: 'every pool holds under 0.001 SOL' } }, 'why dust_gate; message every pool holds under 0.001 SOL'],
    [200, { code: -32053, message: 'sell exceeds what the curve can pay', data: { max_amount_in: 5000, max_out: 7 } }, 'max_amount_in 5000; max_out 7'],
    [400, { code: -32602, message: 'the quote upstream refused the request', data: { status: 422, code: 'same_mint' } }, 'code same_mint'],
  ] as const) {
    const { run } = await door(t, { quoteRefused: { status, error } })
    const r = await run(['quote', 'a', 'b', '1000'], ENV)
    assert.equal(r.status, 1, r.stderr)
    assert.equal(r.stderr.match(/^ {2}details: (.*)$/m)?.[1], details, r.stderr)
  }
  const { run } = await door(t, { quoteRefused: { status: 200, error: { code: -32051, message: 'no route' } } })
  assert.doesNotMatch((await run(['quote', 'a', 'b', '1000'], ENV)).stderr, /details/, 'nothing named, no line')
  const shape = await (await door(t, { unservedShape: true })).run(['rpc', 'getProgramAccounts', '["p",{"commitment":"root"}]', '--confirm-cost'], ENV)
  assert.match(shape.stderr, /carbium: .* error/)
  assert.doesNotMatch(shape.stderr, /details/, 'only a refused quote or swap has the line')
})

test('the details of a refused quote stay on one line and hold no key, and an amount past 2^53 says about', async (t) => {
  const { run } = await door(t, { quoteRefused: { status: 200, error: { code: -32053, message: 'sell exceeds what the curve can pay', data: { why: `one\n  what to do: ${SERVICE}`, max_amount_in: 123456789012345680 } } } })
  const r = await run(['quote', 'a', 'b', '1000'], ENV)
  noKey(r, 'details')
  assert.match(r.stderr.match(/^ {2}details: (.*)$/m)?.[1] ?? '', /^why one what to do: \S+; max_amount_in about 123456789012345680$/, r.stderr)
})

test('swap build --fee-payer sends fee_payer and prints the payer, its advance and its repayment; --out says both sign; without it no fee_payer goes out; a payer that is not 32 base58 bytes ends 2 before any call', async (t) => {
  const { door: d, run, dir } = await door(t)
  const P = 'cqVSBkuQq8HkkY81uuVbSJGMvV2YJ1inQawDdGjC9P8'
  const swaps = (): Array<Record<string, unknown>> => rpcCalls(d).filter((c) => c.method === 'swap').map((c) => c.params as unknown as Record<string, unknown>)
  const r = await run(['swap', 'build', 'q1', 'w', '--fee-payer', P, '--out', join(dir, 'tx.b64')], ENV)
  assert.equal(r.status, 0, r.stderr); noKey(r, 'swap build --fee-payer')
  assert.deepEqual(swaps().at(-1), { quote_id: 'q1', user_pubkey: 'w', fee_payer: P })
  for (const line of [`feePayer: ${P}`, 'gaslessAdvanceLamports: 1488440', 'gaslessReimburseLamports: 1507945']) assert.ok(r.stdout.includes(line), `${line} in ${r.stdout}`)
  assert.match(r.stderr, /sign it with the fee payer \(key 0\) and your wallet \(key 1\) and send it before block height 5/)
  const j = await run(['swap', 'build', 'q1', 'w', '--fee-payer', P, '--json'], ENV)
  const built = JSON.parse(j.stdout) as Record<string, unknown>
  assert.deepEqual([built['feePayer'], built['gaslessAdvanceLamports'], built['gaslessReimburseLamports']], [P, '1488440', '1507945'])
  const plain = await run(['swap', 'build', 'q1', 'w', '--out', join(dir, 'plain.b64')], ENV)
  assert.equal(plain.status, 0, plain.stderr)
  assert.deepEqual(swaps().at(-1), { quote_id: 'q1', user_pubkey: 'w' })
  assert.doesNotMatch(plain.stdout, /feePayer|gasless/)
  assert.match(plain.stderr, /sign it with your wallet and send it before block height 5/)
  assert.doesNotMatch(plain.stderr, /fee payer/)
  const calls = swaps().length
  for (const bad of ['P', P + 'x', '0OIl']) {
    const e = await run(['swap', 'build', 'q1', 'w', '--fee-payer', bad], ENV)
    assert.equal(e.status, 2, bad)
    assert.match(e.stderr, /--fee-payer must be a base58 32-byte public key/)
  }
  assert.equal(swaps().length, calls, 'no call for a bad payer')
  noSend(d.seen)
})

test('usage --quote reads GET /v1/usage/quote with --from, --to and --key-id, shows the hours not counted yet, and --json keeps a null as null', async (t) => {
  const { door: d, run } = await door(t)
  const r = await run(['usage', '--quote', '--from', '2026-12-01', '--to', '2026-12-02', '--key-id', '13'], ENV)
  assert.equal(r.status, 0, r.stderr); noKey(r, 'usage --quote')
  assert.deepEqual(d.seen.filter((s) => s.url.startsWith('/v1/usage')).map((s) => `${s.method} ${s.url}`), ['GET /v1/usage/quote?from=2026-12-01&to=2026-12-02&key_id=13'])
  for (const line of ['hours_known: 29', 'hours_span: 30', '2026-12-02T05:00:00Z', 'swap_gasless']) assert.ok(r.stdout.includes(line), `${line} in ${r.stdout}`)
  assert.doesNotMatch(r.stdout, /refused/, 'a column with no count shows nothing, never 0')
  const j = await run(['usage', '--quote', '--json'], ENV)
  assert.equal(j.status, 0, j.stderr)
  assert.equal((JSON.parse(j.stdout) as { lines: Array<{ refused: unknown }> }).lines[0]?.refused, null)
})

test('usage --quote --group asks one line per day, key and kind of call, and shows the key and why calls failed; --hourly stays as it was', async (t) => {
  const { door: d, run } = await door(t)
  const r = await run(['usage', '--quote', '--group', '--from', '2026-12-01', '--to', '2026-12-25'], ENV)
  assert.equal(r.status, 0, r.stderr)
  for (const word of ['utc_day', 'key_id', 'failed_by', '2026-12-25', '{"lamports_short":19}']) assert.ok(r.stdout.includes(word), `${word} in ${r.stdout}`)
  const j = await run(['usage', '--quote', '--group', '--json'], ENV)
  assert.deepEqual((JSON.parse(j.stdout) as { lines: Array<{ key_id: unknown }> }).lines.slice(0, 2).map((l) => l.key_id), [null, 1])
  assert.equal((await run(['usage', '--hourly', '--group'], ENV)).status, 0)
  assert.deepEqual(d.seen.filter((s) => s.url.startsWith('/v1/usage')).map((s) => s.url), ['/v1/usage/quote?from=2026-12-01&to=2026-12-25&group=key', '/v1/usage/quote?group=key', '/v1/usage/hourly'])
})

test('a router refusal (-32093 at HTTP 200) says what to do by its error.data.code, as carbium.sh\'s guide does; --json carries the code', async (t) => {
  const { run } = await door(t)
  // gasless_quote_stale is a code the router serves that the guide leaves off its final list: quote again.
  const hints: Array<[string, RegExp]> = [['gasless_payer_unlisted', /^final \(gasless_payer_unlisted\): quoting again does not help; build without fee_payer, or with a payer on Carbium's list$/], ['payer_not_system', /^final \(payer_not_system\): quoting again does not help$/], ['lamports_short', /^final \(lamports_short\): quoting again does not help$/], ['payer_absent', /^final \(payer_absent\): quoting again does not help$/], ['token_frozen', /^final \(token_frozen\): quoting again does not help$/], ['gasless_unsupported', /quote into SOL again without txVersion 1, swapTag 1, maxAccounts or an integrator fee, or build without fee_payer/], ['gasless_not_to_sol', /quote into SOL, or build without fee_payer/], ['gasless_out_short', /larger amount or less slippage/], ['swap_tag_unroutable', /without swapTag/], ['gasless_quote_stale', /^no route or an expired quote: quote again/], ['pool_gone', /^no route or an expired quote: quote again/]]
  for (const [code, hint] of hints) {
    const r = await run(['swap', 'build', `refuse:${code}`, 'w'], ENV)
    assert.equal(r.status, 1, r.stderr); noKey(r, code)
    assert.match(r.stderr, /route error -32093: swap upstream refused for an unmapped reason/)
    assert.match(r.stderr.match(/what to do: (.*)/)?.[1] ?? '', hint, `${code}: ${r.stderr}`)
  }
  const j = await run(['swap', 'build', 'refuse:gasless_payer_unlisted', 'w', '--json'], ENV)
  assert.equal(j.status, 1, j.stderr)
  assert.equal((JSON.parse(j.stderr.trim().split('\n').at(-1) ?? '') as { error: { data: { code: string } } }).error.data.code, 'gasless_payer_unlisted')
})

test('--version is the package.json version, so a binary prints what npm ships', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  let out = ''
  assert.equal(await main(['--version'], { stdout: (s) => (out += s), stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: home() } }), 0)
  assert.equal(out.trim(), pkg.version)
})

test('a standalone binary says Carbon Stream needs the npm package, exit 2, before any key check or import', async () => {
  const g = globalThis as { Bun?: unknown }
  g.Bun = { isStandaloneExecutable: true }
  try {
    for (const args of [['stream', 'slot'], ['stream', 'ping'], ['stream', 'tail', '--slots']]) {
      let err = ''
      const code = await main([...args, '--stream-url', CLOSED], { stdout: () => undefined, stderr: (s) => (err += s), env: { CARBIUM_KEY: SERVICE, CARBIUM_CONFIG_DIR: home() } })
      assert.equal(code, 2, `${args.join(' ')}: ${err}`)
      assert.match(err, /Carbon Stream is not in the standalone binary/)
      assert.match(err, /npm install -g carbium @triton-one\/yellowstone-grpc/)
      noKey({ stdout: '', stderr: err }, args.join(' '))
    }
  } finally {
    delete g.Bun
  }
})

test('Ctrl-C at a hidden prompt exits 130 and lets go of stdin (it stayed flowing and held the process open)', async () => {
  const { PassThrough } = await import('node:stream')
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (_mode: boolean): void => undefined })
  let err = ''
  const done = main(['keys', 'save', 'k'], { stdout: () => undefined, stderr: (s) => (err += s), env: { CARBIUM_CONFIG_DIR: home() }, stdin })
  for (let i = 0; i < 400 && !err.includes('not shown'); i++) await new Promise((r) => setTimeout(r, 5))
  assert.match(err, /not shown/)
  stdin.write('\u0003')
  assert.equal(await done, 130)
  assert.equal(stdin.isPaused(), true)
})

test('on a terminal a newer carbium on npm is named in one stderr line, once a day; silent in CI, in a pipe, with --json or --quiet, or turned off', { timeout: 30_000 }, async (t) => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const LINE = `carbium 9.9.9 is out (this is ${version}). To update: https://github.com/carbium-sh/carbium-js/tree/main/packages/cli#update (CARBIUM_NO_UPDATE_NOTIFIER=1 turns this line off)\n`
  const asked: Array<RequestInit | undefined> = []
  const stamped: boolean[] = []
  let current = ''
  // The registry answers 50 ms after it is asked, as npm does long after the command's own call is back.
  let registry: () => Promise<Response> = async () => Response.json({ latest: '9.9.9' })
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url) === 'https://registry.npmjs.org/-/package/carbium/dist-tags') {
      asked.push(init)
      stamped.push(existsSync(join(current, 'update-check')))
      await new Promise((r) => setTimeout(r, 50))
      return registry()
    }
    const call = JSON.parse(String(init?.body)) as { id: number; method: string }
    return Response.json({ jsonrpc: '2.0', id: call.id, ...(call.method === 'getHealth' ? { result: 'ok' } : { error: { code: -32602, message: 'planted refusal' } }) })
  }
  const run = async (dir: string, args: string[] = [], env: Record<string, string> = {}, io: { stdoutIsTTY?: boolean; stderrIsTTY?: boolean } = {}): Promise<{ code: number; out: string; err: string }> => {
    let out = ''
    let err = ''
    current = dir
    const code = await main(['rpc', 'getHealth', ...args], { stdout: (s) => void (out += s), stderr: (s) => void (err += s), env: { CARBIUM_KEY: SERVICE, CARBIUM_CONFIG_DIR: dir, ...env }, fetch, stdoutIsTTY: true, stderrIsTTY: true, ...io })
    return { code, out, err }
  }
  const fresh = (): string => join(home(), 'not-made-yet')

  const off = await run(fresh(), [], { CARBIUM_NO_UPDATE_NOTIFIER: '1' })
  assert.deepEqual([off.code, off.err, asked.length], [0, '', 0])
  const dir = fresh()
  assert.deepEqual(await run(dir), { code: 0, out: off.out, err: LINE }, 'one line on stderr; stdout and the exit code are as without it')
  assert.deepEqual(asked.map((init) => Object.keys(init ?? {})), [['signal']], 'one keyless read: no header and no body')
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual([(await run(dir)).err, asked.length], ['', 1], 'not again the same day')
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: now + 23 * 3_600_000 })
  try {
    assert.deepEqual([(await run(dir)).err, asked.length], ['', 1], 'nor 23 hours later')
    t.mock.timers.setTime(now + 25 * 3_600_000)
    assert.deepEqual([(await run(dir)).err, asked.length], [LINE, 2], 'again a day later')
    t.mock.timers.setTime(now)
    assert.deepEqual([(await run(dir)).err, asked.length], [LINE, 3], 'a stamp from the future counts as due')
  } finally {
    t.mock.timers.reset()
  }

  const silent: Array<[string[], Record<string, string>, { stdoutIsTTY?: boolean; stderrIsTTY?: boolean }]> = [[['--json'], {}, {}], [['--quiet'], {}, {}], [[], { CI: 'true' }, {}], [[], { NO_UPDATE_NOTIFIER: '1' }, {}], [[], {}, { stdoutIsTTY: false }], [[], {}, { stderrIsTTY: false }]]
  for (const [args, env, io] of silent) {
    const d = fresh()
    const r = await run(d, args, env, io)
    assert.deepEqual([r.code, r.err, asked.length, existsSync(d)], [0, '', 3, false], JSON.stringify([args, env, io]))
  }
  const local = fresh()
  assert.equal(await main(['endpoints'], { stdout: () => undefined, stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: local }, fetch, stdoutIsTTY: true, stderrIsTTY: true }), 0)
  assert.deepEqual([asked.length, existsSync(local)], [3, false], 'a command that never calls the network does not start the read')
  const keyless = fresh()
  assert.notEqual(await main(['ws', 'tail', 'slot'], { stdout: () => undefined, stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: keyless }, fetch, stdoutIsTTY: true, stderrIsTTY: true }), 0)
  assert.deepEqual([asked.length, existsSync(keyless)], [3, false], 'nor does a command that stops before its first call, here for want of a key')
  const file = join(home(), 'a-file')
  writeFileSync(file, '')
  assert.deepEqual([(await run(join(file, 'under-a-file'))).err, asked.length], ['', 3], 'with nowhere to keep the day there is no check')

  let err = ''
  current = fresh()
  const failed = await main(['rpc', 'getSlot'], { stdout: () => undefined, stderr: (s) => void (err += s), env: { CARBIUM_KEY: SERVICE, CARBIUM_CONFIG_DIR: current }, fetch, stdoutIsTTY: true, stderrIsTTY: true })
  assert.notEqual(failed, 0)
  assert.match(err, /planted refusal/)
  assert.ok(err.endsWith(LINE), 'a failed command keeps its error and its exit code; the line comes last')

  let reads = asked.length
  for (const body of [JSON.stringify({ latest: version }), '{"latest":"0.0.1"}', '{"latest":"9.9.9\\u001b[2J"}', '{"latest":"v9.9.9"}', '{"latest":9}', '{}', 'not json']) {
    registry = async () => new Response(body)
    const d = fresh()
    assert.deepEqual([(await run(d)).err, asked.length], ['', ++reads], `${body}: not a newer plain version, so no line`)
    assert.deepEqual([(await run(d)).err, asked.length], ['', reads], `${body}: and not asked again that day`)
  }

  assert.deepEqual(stamped.filter((s) => !s), [], 'the day is stamped before every read')
  let cut = false
  registry = () => new Promise((_resolve, reject) => {
    const signal = asked.at(-1)?.signal
    const stop = (): void => { cut = true; reject(new Error('given up')) }
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop)
  })
  const d = fresh()
  const t0 = Date.now()
  const hung = await run(d)
  const waited = Date.now() - t0
  assert.deepEqual([hung.code, hung.out, hung.err, cut], [0, off.out, '', true], 'a registry that does not answer is given up')
  assert.ok(waited >= 1400 && waited < 3000, `after a second and a half, not ${waited} ms`)
  const t1 = Date.now()
  assert.deepEqual([(await run(d)).err, asked.length], ['', reads + 1], 'and it is not asked again that day')
  assert.ok(Date.now() - t1 < 1000)
})

test("doctor shows npm's latest version after its own: null when npm gives none, and no read when the check is turned off", async () => {
  const asked: string[] = []
  let latest: unknown = '9.9.9'
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    asked.push(String(url))
    if (!String(url).startsWith('https://registry.npmjs.org/')) return Response.json({ jsonrpc: '2.0', id: 1, result: 'ok' })
    if (latest === 'no answer') {
      // A real request keeps the process alive while it waits; this timer stands in for that, since the 3 s signal alone does not.
      const held = setTimeout(() => undefined, 10_000)
      return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => { clearTimeout(held); reject(new Error('given up')) }))
    }
    return Response.json({ latest })
  }
  const doctor = async (env: Record<string, string> = {}): Promise<Record<string, unknown>> => {
    let out = ''
    assert.equal(await main(['doctor', '--json'], { stdout: (s) => void (out += s), stderr: () => undefined, env: { CARBIUM_CONFIG_DIR: home(), ...env }, fetch }), 0)
    return JSON.parse(out) as Record<string, unknown>
  }
  const shown = await doctor()
  assert.deepEqual([Object.keys(shown).slice(0, 2), shown['latest']], [['version', 'latest'], '9.9.9'])
  latest = 'v9'
  assert.equal((await doctor())['latest'], null)
  latest = 'no answer'
  const t0 = Date.now()
  assert.equal((await doctor())['latest'], null)
  assert.ok(Date.now() - t0 >= 2900 && Date.now() - t0 < 6000, 'doctor gives npm three seconds')
  latest = '9.9.9'
  const before = asked.filter((u) => u.includes('npmjs')).length
  assert.equal('latest' in (await doctor({ CARBIUM_NO_UPDATE_NOTIFIER: '1' })), false)
  assert.equal(asked.filter((u) => u.includes('npmjs')).length, before)
})

test('the built command in a pipe makes no version check: it leaves no stamp', async (t) => {
  const { run, dir } = await door(t)
  const r = await run(['rpc', 'getHealth'], { ...ENV, CARBIUM_NO_UPDATE_NOTIFIER: '' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(join(dir, 'cfg', 'carbium', 'update-check')), false)
})

test('keys allowlist: an empty --set (an unset shell variable) and a change that leaves no entry are refused; only --clear empties the list', async (t) => {
  const { door: d, run } = await door(t, { access: 'full', oneAllowed: true })
  const env = { CARBIUM_ACCOUNT_KEY: ACCOUNT }
  for (const args of [['--set', ''], ['--set', ' , ']]) {
    const r = await run(['keys', 'allowlist', '1', ...args, '--allow-writes'], env)
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${r.stderr}`)
    assert.match(r.stderr, /would then work from any address/)
    assert.match(r.stderr, /keys allowlist <id> --clear/)
  }
  assert.deepEqual([...new Set(d.seen.map((x) => `${x.method} ${x.url}`))], ['GET /v1/api-key'], 'the access read only: no key list read, no change')
  const last = await run(['keys', 'allowlist', '1', '--remove', '203.0.113.7', '--allow-writes'], env)
  assert.equal(last.status, 2, last.stderr)
  assert.match(last.stderr, /would then work from any address/)
  const both = await run(['keys', 'allowlist', '1', '--set', '203.0.113.7', '--clear', '--allow-writes'], env)
  assert.equal(both.status, 2, both.stderr)
  assert.match(both.stderr, /--clear goes alone/)
  assert.equal(d.seen.filter((x) => x.method === 'PATCH').length, 0, 'no change reached the door')
  assert.equal((await run(['keys', 'allowlist', '1', '--set', '203.0.113.7, 203.0.0.0/8', '--allow-writes'], env)).status, 0)
  assert.equal((await run(['keys', 'allowlist', '1', '--clear', '--allow-writes'], env)).status, 0)
  assert.deepEqual(d.seen.filter((x) => x.method === 'PATCH').map((x) => `${x.url} ${x.body}`), ['/v1/keys/1/allowlist {"ip_allow":["203.0.113.7","203.0.0.0/8"]}', '/v1/keys/1/allowlist {"ip_allow":[]}'])
})

test('a clear-text endpoint on another host is refused by every flag and by config set before any request; this machine passes', async (t) => {
  const { door: d, run } = await door(t)
  for (const [args, env] of [
    [['rpc', 'getSlot', '--endpoint', 'http://203.0.113.10:8899'], ENV],
    [['whoami', '--dashboard', 'http://example.com'], ENV],
    [['tokens', 'lookup', 'So11111111111111111111111111111111111111112', '--tokens-url', 'http://example.com'], {}],
    [['dca', 'health', '--dca-url', 'http://example.com'], {}],
    [['stream', 'tail', '--slots', '--stream-url', 'http://example.com'], ENV],
    [['stream', 'tail', '--slots', '--stream-url', 'wss://example.com'], ENV],
  ] as Array<[string[], Record<string, string>]>) {
    const r = await run(args, env, undefined, 10_000)
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`)
    assert.match(r.stderr, /must start with https:\/\//, args.join(' '))
    assert.match(r.stderr, /carbium config set <key> <https url>/, args.join(' '))
    noKey(r, args.join(' '))
  }
  for (const k of ['endpoint', 'dashboard', 'dcaUrl', 'tokensUrl', 'streamUrl']) {
    for (const url of ['http://example.com', 'wss://example.com']) {
      const r = await run(['config', 'set', k, url])
      assert.equal(r.status, 2, `${k} ${url}: ${r.stderr}`)
      assert.match(r.stderr, /must start with https:\/\//)
    }
  }
  // A key or token in the URL: refused by the SDK's same check, from a flag and from config set (a raw key is refused
  // earlier, as any key on the command line is; an encoded one reaches the URL check).
  for (const url of ['https://example.test/?API-KEY=' + 'Opaque0Value1', `HTTPS://example.test/v1/${'c%5Fserv%5F' + 'k'.repeat(20)}`]) {
    for (const args of [['config', 'set', 'endpoint', url], ['rpc', 'getSlot', '--endpoint', url]]) {
      const r = await run(args, ENV, undefined, 10_000)
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`)
      assert.match(r.stderr, /must not carry a key or a token/, args.join(' '))
      noKey(r, args.join(' '))
    }
  }
  assert.equal((await run(['config', 'set', 'endpoint', 'http://127.0.0.1:8899'])).status, 0)
  assert.equal((await run(['config', 'set', 'dashboard', 'https://carbium.sh'])).status, 0)
  assert.deepEqual(d.seen, [], 'nothing reached the door')
})

test('login stores no service key when the account has no live one (a revoked key was revealed and stored)', async (t) => {
  const { door: d, run, dir } = await door(t, { noLiveKey: true })
  const r = await run(['login', '--email', 'a@b.c', '--accept-terms', '--json'], {}, '123456\n')
  assert.equal(r.status, 0, r.stderr)
  const paths = d.seen.map((x) => `${x.method} ${x.url}`)
  assert.ok(paths.includes('GET /v1/keys'))
  assert.ok(!paths.some((x) => x.endsWith('/secret')), 'no secret asked for a revoked key')
  const creds = JSON.parse(readFileSync(join(dir, 'cfg', 'carbium', 'credentials.json'), 'utf8')) as { profiles: { default: { serviceKeys?: Record<string, unknown> } } }
  assert.equal(creds.profiles.default.serviceKeys?.['default'], undefined)
})

const QUOTES: ReadonlyArray<[string, string[]]> = [['quote', ['quote', 'a', 'b', '1000']], ['swap', ['swap', 'build', 'q1', 'pk']], ['prices', ['prices', 'a', 'b']], ['health', ['health']]]
/** The quote plane calls a door saw, in order, each with the side it came from. */
const sides = (d: CliDoor): string[] =>
  d.seen.filter((s) => new URL(s.url, 'http://x').pathname === '/rpc').map((s) => `${(JSON.parse(s.body) as { method: string }).method} ${s.headers['x-api-key'] === SERVICE ? 'key' : s.headers['x-api-key'] === undefined ? 'none' : '?'}`).filter((c) => !c.startsWith('getHealth'))

test('a key that gets no quotes: quote, swap build, prices and health answer without it as before the sign-in, and stderr says once what to add (the first three ended 3)', async (t) => {
  for (const [noQuotes, note] of [
    ['module', 'note: the key has no Quote module, so this was asked without it, at 30 calls a minute per IP address\n  what to do: carbium modules enable quote --plan free (needs writes on), or the dashboard MODULES page\n'],
    ['reworded', "note: the key has no Quote module, so this was asked without it, at 30 calls a minute per IP address\n  what to do: add the free Quote module to the key's account at https://carbium.sh/modules\n"],
    ['scope', 'note: the key has no quote scope, so this was asked without it, at 30 calls a minute per IP address\n  what to do: add the scope to the key: carbium keys scope <id> rpc,ws,grpc,quote,das (needs writes on)\n'],
  ] as const) {
    const { door: d, run } = await door(t, { noQuotes })
    for (const [method, args] of QUOTES) for (const flags of [[], ['--json'], ['--quiet']]) {
      const none = await run([...args, ...flags])
      d.seen.length = 0
      const r = await run([...args, ...flags], ENV)
      const label = [...args, ...flags].join(' ')
      assert.equal(r.status, 0, `${label}: ${r.stderr}`)
      assert.deepEqual(sides(d), [`${method} key`, `${method} none`], label)
      assert.equal(r.stdout.replace(/"?rpcMs"?: \d+/, ''), none.stdout.replace(/"?rpcMs"?: \d+/, ''), `${label}: the answer of a caller with no key`)
      assert.equal(r.stderr, flags[0] === '--quiet' ? '' : note, label)
      noKey(r, label)
    }
  }
})

test('a saved key that gets no quotes is left out in the same way, and a revoked one is not: it ends 3, asked once', async (t) => {
  const saved = await door(t, { noQuotes: 'module' })
  assert.equal((await saved.run(['keys', 'save', 'mine'], {}, SERVICE + '\n')).status, 0)
  saved.door.seen.length = 0
  const r = await saved.run(['quote', 'a', 'b', '1000'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(sides(saved.door), ['quote key', 'quote none'])
  const revoked = await door(t, { noQuotes: 'revoked' })
  for (const [method, args] of QUOTES.slice(0, 3)) {
    revoked.door.seen.length = 0
    const x = await revoked.run(args, ENV)
    assert.equal(x.status, 3, x.stderr)
    assert.match(x.stderr, /^carbium: auth error KEY_REVOKED: api key revoked/)
    assert.deepEqual(sides(revoked.door), [`${method} key`])
  }
  revoked.door.seen.length = 0
  const health = await revoked.run(['health', '--json'], ENV)
  assert.equal(health.status, 0)
  assert.match((JSON.parse(health.stdout) as { quote: { error: string } }).quote.error, /^api key revoked/)
  assert.equal(health.stderr, '')
  assert.deepEqual(sides(revoked.door), ['health key'])
})

test('a key that gets no quotes, at the public limit: it ends 4 and names what to add, not a sign-in', async (t) => {
  const { run } = await door(t, { noQuotes: 'module', publicLimited: true })
  const r = await run(['quote', 'a', 'b', '1000'], ENV)
  assert.equal(r.status, 4, r.stderr)
  assert.match(r.stderr, /what to do: wait the time shown, or carbium modules enable quote --plan free \(needs writes on\), or the dashboard MODULES page/)
  assert.doesNotMatch(r.stderr, /carbium login/)
  const json = await run(['quote', 'a', 'b', '1000', '--json'], ENV)
  assert.equal(json.status, 4)
  assert.equal((JSON.parse(json.stderr) as { error: { reason: string } }).error.reason, 'PUBLIC_LIMITED', 'one JSON line and nothing else')
  // health turns the error of its quote call into text: the note says what to add
  const health = await run(['health', '--json'], ENV)
  assert.equal(health.status, 0, health.stderr)
  assert.match((JSON.parse(health.stdout) as { quote: { error: string } }).quote.error, /^no-key limit for your address reached/)
  assert.match(health.stderr, /^note: the key has no Quote module, .*\n {2}what to do: carbium modules enable quote --plan free/)
})
