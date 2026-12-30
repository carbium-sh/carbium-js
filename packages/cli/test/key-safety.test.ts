// What the command line does with saved keys when something goes wrong: two commands at once, a name already in use, a
// credentials file it cannot read or that is a link, an answer that proves nothing. Made up keys, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs, { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { main } from '../dist/main.mjs'

const OLD = 'c_serv_' + 'OLDPLANTED00000000000000'
const FRESH = 'c_serv_' + 'FRESHPLANTED000000000000'
const GOOD = 'c_serv_' + 'GOODPLANTED0000000000000'
const ACCOUNT = 'c_acct_' + 'PLANTED0000000000000000'
const BIN = fileURLToPath(new URL('../dist/bin.mjs', import.meta.url))
const RUNTIME = process.env['CARBIUM_TEST_RUNTIME'] || process.execPath
const POSIX = process.platform !== 'win32'

interface SavedKey { value: string; prefix: string; keyId?: number }
interface Saved { endpoint?: string; dashboard?: string; writes?: boolean; accountKey?: { value: string; prefix: string; access: string; apiKeyId?: number; madeByCli?: boolean }; serviceKeys: Record<string, SavedKey>; defaultServiceKey?: string }
type Answer = (path: string, method: string) => Response | undefined | Promise<Response | undefined>

const key = (value: string, keyId?: number): SavedKey => ({ value, prefix: value.slice(0, 11), ...(keyId === undefined ? {} : { keyId }) })
const saved = (serviceKeys: Record<string, SavedKey>, defaultServiceKey?: string): Saved & Record<string, unknown> => ({ endpoint: 'http://127.0.0.1/rpc', dashboard: 'http://127.0.0.1', accountKey: { value: ACCOUNT, prefix: ACCOUNT.slice(0, 11), access: 'full' }, writes: true, serviceKeys, ...(defaultServiceKey ? { defaultServiceKey } : {}) })
const file1 = (profile: unknown): string => JSON.stringify({ version: 1, profile: 'default', profiles: { default: profile } }, null, 2) + '\n'

interface Run { code: number; stdout: string; stderr: string }
/** A profile folder of its own, and a service that knows key 17 and makes key 19; `answer` replaces its answer to one call. */
function setup(t: { after(fn: () => void): void }, text: string, answer: Answer = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'carbium-key-safety-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'credentials.json')
  writeFileSync(file, text, { mode: 0o600 })
  const calls: string[] = []
  const sent: Array<string | null> = []
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${path}`)
    const own = await answer(path, method)
    if (own) return own
    if (path === '/v1/api-key') return Response.json({ access: 'full', scopes: ['keys:write'] })
    if (path === '/v1/keys' && method === 'POST') return Response.json({ key_id: 19, name: 'ci', prefix: FRESH.slice(0, 11), raw_key: FRESH })
    if (path === '/v1/keys/17/rotate') return Response.json({ raw_key: FRESH, prefix: FRESH.slice(0, 11) })
    if (path === '/v1/keys/17/revoke') return Response.json({ applied: true })
    if (path === '/v1/keys/17') return Response.json({ deleted: true })
    if (path === '/rpc') {
      sent.push(new Headers(init?.headers).get('x-api-key'))
      return Response.json({ jsonrpc: '2.0', id: (JSON.parse(String(init?.body)) as { id: number }).id, result: 321 })
    }
    throw new Error(`unexpected call: ${method} ${path}`)
  }
  /** With `typed`, the lines go in as from a pipe; with `tty`, one after the other as on a terminal that is asked. */
  const run = async (args: string[], o: { env?: Record<string, string>; typed?: string; tty?: boolean; asked?: (question: string) => Promise<void> } = {}): Promise<Run> => {
    let stdout = ''
    let stderr = ''
    const stdin = Object.assign(new PassThrough(), { isTTY: Boolean(o.tty) })
    const lines = (o.typed ?? '').split('\n')
    if (!o.tty) stdin.end(o.typed ?? '')
    const code = await main(args, {
      stdout: (s) => void (stdout += s),
      stderr: (s) => {
        stderr += s
        if (o.tty && /(: |\[y\/N\] )$/.test(s)) void Promise.resolve(o.asked?.(s)).then(() => setImmediate(() => stdin.write(lines.shift() + '\n')))
      },
      env: { CARBIUM_CONFIG_DIR: dir, CARBIUM_NO_UPDATE_NOTIFIER: '1', ...o.env },
      fetch: fetch as typeof globalThis.fetch,
      stdin,
    })
    assert.doesNotMatch(stdout + stderr, /PLANTED/, 'no key value is printed')
    return { code, stdout, stderr }
  }
  const read = (): Saved => (JSON.parse(readFileSync(file, 'utf8')) as { profiles: { default: Saved } }).profiles.default
  const names = (): Record<string, string> => Object.fromEntries(Object.entries(read().serviceKeys).map(([n, k]) => [n, k.value]))
  return { dir, file, run, read, names, calls, sent }
}

test('eight commands that save a key at the same moment lose none', async (t) => {
  const N = 8
  const dir = mkdtempSync(join(tmpdir(), 'carbium-key-safety-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let id = 100
  const waiting: Array<() => void> = []
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/v1/api-key') return void res.end(JSON.stringify({ access: 'full', scopes: ['keys:write'] }))
    const n = id++
    waiting.push(() => res.end(JSON.stringify({ key_id: n, name: 'x', prefix: 'c_serv_RACE', raw_key: `c_serv_${'RACE'}${n}` })))
    if (waiting.length === N) for (const go of waiting) go() // every command has asked: all are answered at once
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const runs = await Promise.all(Array.from({ length: N }, (_, i) => new Promise<[number | null, string]>((done) => {
    const child = spawn(RUNTIME, [BIN, 'keys', 'create', '--save-as', `n${i}`, '--dashboard', base, '--allow-writes'], { env: { PATH: process.env['PATH'] ?? '', CARBIUM_CONFIG_DIR: dir, CARBIUM_ACCOUNT_KEY: ACCOUNT, CARBIUM_NO_UPDATE_NOTIFIER: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d) => (stderr += String(d)))
    child.on('close', (code) => done([code, stderr]))
  })))
  assert.deepEqual(runs.map(([code, stderr]) => (code === 0 ? 0 : stderr)), Array(N).fill(0))
  const made = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8')) as { profiles: { default: Saved } }
  assert.deepEqual(Object.keys(made.profiles.default.serviceKeys).sort(), Array.from({ length: N }, (_, i) => `n${i}`))
  assert.deepEqual(Object.values(made.profiles.default.serviceKeys).map((k) => k.value).sort(), Array.from({ length: N }, (_, i) => `c_serv_${'RACE'}${100 + i}`))
  assert.deepEqual(readdirSync(dir), ['credentials.json'], 'no lock and no temporary file stays')
})

for (const [action, left] of [['delete', { good: GOOD, 'key-19': FRESH }], ['revoke', { good: GOOD, 'key-19': FRESH }], ['rotate', { old: FRESH, good: GOOD, 'key-19': FRESH }]] as const) {
  test(`a key and a setting saved while keys ${action} waits for the service are kept`, async (t) => {
    const s = setup(t, file1(saved({ old: key(OLD, 17), good: key(GOOD, 18) }, 'old')), async (path) => {
      if (!path.startsWith('/v1/keys/17')) return undefined
      assert.equal((await s.run(['keys', 'create'])).code, 0)
      assert.equal((await s.run(['config', 'set', 'streamUrl', 'https://stream.example.test'])).code, 0)
      return undefined
    })
    const r = await s.run(['keys', action, '17', '-y'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(s.names(), left)
    assert.equal((s.read() as { streamUrl?: string }).streamUrl, 'https://stream.example.test')
  })
}

/** Replaces functions of a Node module for this test, as the command sees them; the real ones come back after it. */
function patch<T extends object>(t: { after(fn: () => void): void }, module: T, changes: Partial<T>): void {
  const real = Object.fromEntries(Object.keys(changes).map((n) => [n, module[n as keyof T]])) as Partial<T>
  t.after(() => {
    Object.assign(module, real)
    syncBuiltinESMExports()
  })
  Object.assign(module, changes)
  syncBuiltinESMExports()
}
const fault = (code: string): Error => Object.assign(new Error(`${code}: planted`), { code })
const LOCK = 'credentials.json.lock'
const SET = ['config', 'set', 'streamUrl', 'https://stream.example.test']

test('a lock left by a command that was killed holds the next one up for five seconds, also when the clock is set back', async (t) => {
  const s = setup(t, file1(saved({})))
  let hour = 0
  const now = Date.now
  t.after(() => void (Date.now = now))
  Date.now = () => now() - 3_600_000 * hour++
  writeFileSync(join(s.dir, LOCK), 'left')
  const start = performance.now()
  assert.equal((await s.run(SET)).code, 0)
  const waited = performance.now() - start
  assert.ok(waited >= 5000 && waited < 15_000, `waited ${waited} ms`)
  assert.deepEqual(readdirSync(s.dir), ['credentials.json'])
})

test('a lock another command holds is waited for and not taken, also when the clock is set forward, and the save follows at once', async (t) => {
  const s = setup(t, file1(saved({})))
  const holder = spawn(process.execPath, ['-e', `const fs = require('node:fs'); fs.writeFileSync(process.argv[1], 'held'); console.log('held'); setTimeout(() => fs.rmSync(process.argv[1]), 1500)`, join(s.dir, LOCK)], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((done) => holder.stdout.once('data', done))
  let hour = 0
  const now = Date.now
  t.after(() => void (Date.now = now))
  Date.now = () => now() + 3_600_000 * hour++
  const start = performance.now()
  assert.equal((await s.run(SET)).code, 0)
  const waited = performance.now() - start
  assert.ok(waited >= 1000 && waited < 4000, `waited ${waited} ms`)
})

test('a lock that cannot be taken away ends the wait after a minute with an error that names it', async (t) => {
  const text = file1(saved({}))
  const s = setup(t, text)
  const now = performance.now.bind(performance)
  t.after(() => void delete (performance as { now?: unknown }).now)
  performance.now = () => now() * 60
  const rename = fs.renameSync
  patch(t, fs, { renameSync: (from, to) => { if (String(from).endsWith('.lock')) throw fault('EACCES'); rename(from, to) } })
  writeFileSync(join(s.dir, LOCK), 'left')
  const start = now()
  const r = await s.run(SET)
  assert.ok(now() - start < 3000, 'a minute of this clock is a second')
  assert.deepEqual([r.code, r.stderr], [1, `carbium: ${join(s.dir, LOCK)} has been in the way for a minute, so nothing was saved; remove it when no other carbium command runs\n`])
  assert.equal(readFileSync(s.file, 'utf8'), text)
  rmSync(join(s.dir, LOCK))
  mkdirSync(join(s.dir, LOCK))
  assert.match((await s.run(SET)).stderr, /credentials\.json\.lock is a folder where carbium puts its lock; remove it/)
})

for (const [when, call] of [['before it writes', "'openSync'"], ['before it replaces the file', "'renameSync'"]] as const) {
  test(`a command stopped ${when} until another one has saved loses neither key`, { skip: Boolean(process.env['CARBIUM_TEST_RUNTIME']) }, async (t) => {
    const s = setup(t, file1(saved({})))
    const stall = join(s.dir, 'stall.mjs'), go = join(s.dir, 'go')
    writeFileSync(stall, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
      const real = fs[${call}]; let first = true
      fs[${call}] = (...a) => { if (first && String(a[0]).endsWith('.tmp')) { first = false; fs.writeSync(2, 'stopped'); while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50) } return real(...a) }
      syncBuiltinESMExports()`)
    const save = (name: string, value: string, preload: string[] = []) => {
      const child = spawn(process.execPath, [...preload, BIN, 'keys', 'save', name], { env: { PATH: process.env['PATH'] ?? '', CARBIUM_CONFIG_DIR: s.dir, CARBIUM_NO_UPDATE_NOTIFIER: '1' }, stdio: ['pipe', 'ignore', 'pipe'] })
      child.stdin.end(value + '\n')
      let stderr = ''
      const stopped = new Promise<void>((yes) => child.stderr.on('data', (d) => ((stderr += String(d)), stderr.includes('stopped') && yes())))
      return { stopped, done: new Promise<[number | null, string]>((yes) => child.on('close', (code) => yes([code, stderr]))) }
    }
    const a = save('a', OLD, ['--import', pathToFileURL(stall).href])
    await a.stopped
    const b = await save('b', GOOD).done
    assert.equal(b[0], 0, b[1])
    assert.deepEqual(s.names(), { b: GOOD })
    writeFileSync(go, '')
    const end = await a.done
    rmSync(go)
    assert.equal(end[0], 0, end[1])
    assert.deepEqual(s.names(), { b: GOOD, a: OLD })
    assert.deepEqual(readdirSync(s.dir).sort(), ['credentials.json', 'stall.mjs'])
  })
}

test('a command whose lock is taken away again and again says that nothing was saved', async (t) => {
  const text = file1(saved({}))
  const s = setup(t, text)
  const close = fs.closeSync
  // each temporary file is followed by another command's lock
  const open = fs.openSync
  let temp: number | undefined
  patch(t, fs, {
    openSync: ((...a: Parameters<typeof open>) => { const fd = open(...a); if (String(a[0]).endsWith('.tmp')) temp = fd; return fd }) as typeof open,
    closeSync: (fd) => { close(fd); if (fd === temp) { temp = undefined; rmSync(join(s.dir, LOCK)) } },
  })
  const r = await s.run(['keys', 'create'])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /cannot write the profile .*five times.*\n.*no key was changed/)
  assert.deepEqual(s.calls, ['GET /v1/api-key'], 'no key was made')
  const set = await s.run(SET)
  assert.deepEqual([set.code, set.stderr], [1, `carbium: other carbium commands took ${join(s.dir, LOCK)} away five times, so nothing was saved; run the command again\n`])
  assert.equal(readFileSync(s.file, 'utf8'), text)
  assert.deepEqual(readdirSync(s.dir), ['credentials.json'])
})

test('a command removes no lock but its own: neither at its end nor in the place of a stale one', async (t) => {
  const s = setup(t, file1(saved({})))
  const lock = join(s.dir, LOCK)
  const { closeSync, linkSync, openSync, renameSync, rmSync } = fs // the real ones: an imported name is replaced too
  const now = performance.now.bind(performance)
  t.after(() => void delete (performance as { now?: unknown }).now)
  performance.now = () => now() * 20 // stale after a quarter of a second
  const removed: string[] = []
  const back: string[] = []
  let temp: number | undefined
  let first = true
  patch(t, fs, {
    openSync: ((...a: Parameters<typeof openSync>) => { const fd = openSync(...a); if (first && String(a[0]).endsWith('.tmp')) temp = fd; return fd }) as typeof openSync,
    // its lock is taken away while it writes, and another command has one now
    closeSync: (fd) => { closeSync(fd); if (first && fd === temp) { first = false; writeFileSync(lock, 'another') } },
    rmSync: (p, o) => { if (p === lock) removed.push(readFileSync(lock, 'utf8')); rmSync(p, o) },
    // that one goes stale, but a live one is there by the time it is moved
    renameSync: (from, to) => { if (from === lock) writeFileSync(lock, 'live'); renameSync(from, to) },
    linkSync: (from, to) => { linkSync(from, to); back.push(readFileSync(to, 'utf8')); rmSync(lock) },
  })
  const r = await s.run(SET)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(back, ['live'], 'the live one is put back')
  assert.deepEqual(removed.filter((l) => l === 'another' || l === 'live'), [])
  assert.equal(removed.length, 1, 'its own')
  assert.equal((s.read() as { streamUrl?: string }).streamUrl, 'https://stream.example.test')
})

test('a lock that cannot be removed after the save does not make the save a failure', async (t) => {
  const s = setup(t, file1(saved({})))
  const rm = fs.rmSync
  patch(t, fs, { rmSync: (p, o) => { if (String(p).endsWith('.lock')) throw fault('EBUSY'); rm(p, o) } })
  const r = await s.run(SET)
  assert.deepEqual([r.code, r.stderr], [0, ''])
  assert.equal((s.read() as { streamUrl?: string }).streamUrl, 'https://stream.example.test')
})

test('on Windows a rename that is refused for a moment is tried again, for two seconds at most', async (t) => {
  const s = setup(t, file1(saved({ old: key(OLD, 17) }, 'old')))
  const rename = fs.renameSync
  let refuse = 3
  patch(t, os, { platform: () => 'win32' })
  patch(t, fs, { renameSync: (from, to) => { if (refuse-- > 0) throw fault('EPERM'); rename(from, to) } })
  assert.equal((await s.run(['keys', 'rotate', '17', '-y'])).code, 0)
  assert.deepEqual(s.names(), { old: FRESH })
  refuse = Infinity
  const start = performance.now()
  const r = await s.run(SET)
  assert.deepEqual([r.code, r.stderr], [1, 'carbium: EPERM: planted\n'])
  const waited = performance.now() - start
  assert.ok(waited >= 1900 && waited < 6000, `waited ${waited} ms`)
  assert.deepEqual(readdirSync(s.dir), ['credentials.json'])
})

test('a save removes the temporary files of commands that were killed, and nothing else', async (t) => {
  for (const linked of POSIX ? [false, true] : [false]) {
    const s = setup(t, file1(saved({ good: key(GOOD, 18) }, 'good')))
    let base = 'credentials.json'
    let folder = s.dir
    if (linked) {
      folder = join(s.dir, 'dotfiles')
      base = 'carbium.json'
      mkdirSync(folder)
      fs.renameSync(s.file, join(folder, base))
      symlinkSync(join(folder, base), s.file)
    }
    const left = [`${base}.999.abcdefabcdef.tmp`, `${base}.1.000000000000.tmp`]
    const kept = [`${base}.999.abcdefabcdef.tmp.bak`, `${base}.999.abcdefabcde.tmp`, `${base}.x.abcdefabcdef.tmp`, `${base}.999.tmp`, `my-${base}.999.abcdefabcdef.tmp`]
    for (const n of [...left, ...kept]) writeFileSync(join(folder, n), GOOD)
    mkdirSync(join(folder, `${base}.2.abcdefabcdef.tmp`))
    assert.equal((await s.run(['logout'])).code, 0)
    assert.deepEqual(readdirSync(folder).filter((n) => n !== 'dotfiles').sort(), [base, ...kept, `${base}.2.abcdefabcdef.tmp`].sort())
  }
})

const WRITERS: ReadonlyArray<string[]> = [['keys', 'create'], ['login', '--key'], ['login', '--email', 'a@b.c', '--accept-terms'], ['login', '--wallet', 'x'], ['logout'], ['keys', 'save', 'mine'], ['keys', 'create', '--save-as', 'x', '--secret-file', 'never-made'], ['keys', 'rotate', '17'], ['config', 'set', 'writes', 'true'], ['config', 'reset', 'writes'], ['config', 'reset', '--all'], ['config', 'use', 'other']]
for (const [what, text, why] of [
  ['with a stray character', file1(saved({ good: key(GOOD, 18) })) + '}', 'is not readable JSON'],
  ['of a later version', file1(saved({ good: key(GOOD, 18) })).replace('"version": 1', '"version": 2'), 'is not a version 1 credentials file'],
  ['without profiles', '{"version":1}', 'is not a version 1 credentials file'],
  ['that is empty', '', 'is not readable JSON'],
] as const) {
  test(`a credentials file ${what} is never overwritten: a command that would write stops before the service is asked, one that reads goes on`, async (t) => {
    const s = setup(t, text)
    const env = { CARBIUM_ACCOUNT_KEY: ACCOUNT, CARBIUM_KEY: GOOD }
    for (const args of WRITERS) {
      const r = await s.run([...args, '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1'], { env, typed: GOOD + '\n' })
      assert.equal(readFileSync(s.file, 'utf8'), text, args.join(' '))
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`)
      assert.equal(r.stderr, `carbium: ${s.file} ${why}, so it is not overwritten\n  what to do: repair it, or move it away, then run the command again\n`, args.join(' '))
    }
    assert.deepEqual(s.calls, [])
    const rpc = await s.run(['rpc', 'getSlot', '--endpoint', 'http://127.0.0.1/rpc'], { env })
    assert.deepEqual([rpc.code, rpc.stdout, rpc.stderr], [0, '321\n', `carbium: ${s.file} ${why}; starting empty\n`])
    const out = join(s.dir, 'new.key')
    assert.equal((await s.run(['keys', 'create', '--secret-file', out, '--allow-writes', '--dashboard', 'http://127.0.0.1'], { env })).code, 0, 'this one writes no profile')
    assert.equal(readFileSync(out, 'utf8'), FRESH + '\n')
    assert.equal(readFileSync(s.file, 'utf8'), text)
  })

  test(`keys revoke and keys delete go through with a credentials file ${what}, leave it alone and say what it may hold`, async (t) => {
    await endWithUnreadable(t, text, why)
  })
}

for (const [what, profile, odd] of [
  ['another profile that is only text', { ...saved({ old: key(OLD, 17), good: key(GOOD, 18) }, 'good') }, 'profile other'],
  ['a key that is only text', { ...saved({ old: key(OLD, 17), good: key(GOOD, 18), odd: FRESH as never }, 'good') }, 'service key odd of profile default'],
  ['a key that is null', { ...saved({ old: key(OLD, 17), good: key(GOOD, 18), odd: null as never }, 'good') }, 'service key odd of profile default'],
  ['a list of keys in another profile', { ...saved({ old: key(OLD, 17), good: key(GOOD, 18) }, 'good') }, 'serviceKeys of profile other'],
] as const) {
  test(`a credentials file with ${what}: its other entries are used, and it is never overwritten (every call went out without its key)`, async (t) => {
    const others = odd === 'profile other' ? { other: 'x' } : odd.endsWith('other') ? { other: { serviceKeys: ['x'] } } : {}
    const text = JSON.stringify({ version: 1, profile: 'default', profiles: { default: profile, ...others } }, null, 2)
    const s = setup(t, text)
    const line = `carbium: ${s.file} has an entry that cannot be read (${odd})`
    const rpc = await s.run(['rpc', 'getSlot'])
    assert.deepEqual([rpc.code, rpc.stdout, rpc.stderr, s.sent], [0, '321\n', `${line}; the rest is used\n`, [GOOD]])
    s.calls.length = 0
    for (const args of WRITERS) {
      const r = await s.run([...args, '-y', '--allow-writes'], { typed: GOOD + '\n' })
      assert.deepEqual([r.code, r.stderr], [2, `${line}, so it is not overwritten\n  what to do: repair it, or move it away, then run the command again\n`], args.join(' '))
    }
    assert.deepEqual(s.calls, [])
    const ended = await s.run(['keys', 'revoke', '17', '-y'])
    assert.equal(ended.code, 0)
    assert.match(ended.stderr, /the rest is used\ncarbium: the profile could not be written .*so it is not overwritten\); it still holds key 17 as old, which no longer works\n$/)
    assert.equal(readFileSync(s.file, 'utf8'), text)
  })
}

test('a credentials file that names no default profile is read, and the next save completes it (its keys were not found)', async (t) => {
  const s = setup(t, file1(saved({ good: key(GOOD, 18) }, 'good')).replace('  "profile": "default",\n', ''))
  const r = await s.run(['rpc', 'getSlot'])
  assert.deepEqual([r.code, r.stderr, s.sent], [0, '', [GOOD]])
  assert.equal((await s.run(SET)).code, 0)
  assert.equal((JSON.parse(readFileSync(s.file, 'utf8')) as { profile: string }).profile, 'default')
  assert.deepEqual(s.names(), { good: GOOD })
})

test('keys rotate --secret-file goes through with a credentials file that cannot be read, as keys create does, and says what the file may hold', async (t) => {
  const s = setup(t, 'not json')
  const env = { CARBIUM_ACCOUNT_KEY: ACCOUNT }, out = join(s.dir, 'new.key')
  const r = await s.run(['keys', 'rotate', '17', '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1', '--secret-file', out], { env })
  assert.deepEqual([r.code, r.stderr], [0, `carbium: ${s.file} is not readable JSON; starting empty\ncarbium: ${s.file} is not readable JSON, so it was left alone and may still hold the old value of key 17, which no longer works\n`])
  assert.equal(readFileSync(out, 'utf8'), FRESH + '\n')
  s.calls.length = 0
  const named = await s.run(['keys', 'rotate', '17', '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1', '--secret-file', join(s.dir, 'never-made'), '--save-as', 'x'], { env })
  assert.deepEqual([named.code, s.calls], [2, []], 'with --save-as it is to be stored in the file too')
  assert.equal(readFileSync(s.file, 'utf8'), 'not json')
})

/** Ends key 17 with a file that cannot be read: nothing of the profile is known, and nothing of it is changed. */
async function endWithUnreadable(t: { after(fn: () => void): void }, text: string | undefined, why = ''): Promise<void> {
  const s = setup(t, text ?? '')
  if (text === undefined) {
    rmSync(s.file)
    mkdirSync(s.file, { mode: 0o700 })
    try {
      readFileSync(s.file)
    } catch (e) {
      why = `cannot be read (${(e as Error).message})` // each system words it in its own way
    }
  }
  const keyFile = join(s.dir, 'account.key')
  writeFileSync(keyFile, ACCOUNT)
  const first = `carbium: ${s.file} ${why}; starting empty\n`
  const last = `carbium: ${s.file} ${why}, so it was left alone and may still hold key 17, which no longer works\n`
  for (const [action, call] of [['revoke', 'POST /v1/keys/17/revoke'], ['delete', 'DELETE /v1/keys/17']] as const) {
    for (const [args, env] of [[['--quiet'], { CARBIUM_ACCOUNT_KEY: ACCOUNT }], [['--key-file', keyFile], {}]] as const) {
      s.calls.length = 0
      const r = await s.run(['keys', action, '17', '-y', '--allow-writes', ...args], { env })
      assert.deepEqual([r.code, r.stderr], [0, `${first}carbium: asking https://carbium.sh; if the profile names another dashboard, give it with --dashboard <url>\n${last}`])
      assert.deepEqual(s.calls, ['GET /v1/api-key', call])
    }
    const named = await s.run(['keys', action, '17', '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1'], { env: { CARBIUM_ACCOUNT_KEY: ACCOUNT } })
    assert.deepEqual([named.code, named.stderr], [0, first + last])
    s.calls.length = 0
    const key = 'the account key in CARBIUM_ACCOUNT_KEY or --key-file'
    for (const [args, env, missing] of [[[], {}, `${key} and --allow-writes`], [['--allow-writes'], {}, key], [[], { CARBIUM_ACCOUNT_KEY: ACCOUNT }, '--allow-writes']] as const) {
      const r = await s.run(['keys', action, '17', '-y', ...args], { env })
      assert.deepEqual([r.code, r.stderr], [3, `${first}carbium: with that file unread, this command needs ${missing}\n  what to do: give ${missing.includes(' and ') ? 'both' : 'it'}, and --dashboard <url> when the profile names one of its own\n`])
    }
    assert.deepEqual(s.calls, [])
  }
  if (text === undefined) assert.ok(lstatSync(s.file).isDirectory())
  else assert.equal(readFileSync(s.file, 'utf8'), text)
}

test('keys revoke and keys delete go through with a folder in the place of the credentials file', async (t) => {
  await endWithUnreadable(t, undefined)
})

test('a credentials file that cannot be opened is never overwritten', async (t) => {
  const text = file1(saved({ good: key(GOOD, 18) }))
  const s = setup(t, text)
  const real = fs.readFileSync
  let closed = true
  patch(t, fs, { readFileSync: ((...a: Parameters<typeof real>) => { if (closed && a[0] === s.file) throw fault('EACCES'); return real(...a) }) as typeof real })
  for (const args of [['keys', 'save', 'c'], ['keys', 'create', '--allow-writes'], SET]) {
    const r = await s.run(args, { env: { CARBIUM_ACCOUNT_KEY: ACCOUNT }, typed: OLD + '\n' })
    assert.deepEqual([r.code, r.stderr], [2, `carbium: ${s.file} cannot be read (EACCES: planted), so it is not overwritten\n  what to do: repair it, or move it away, then run the command again\n`])
  }
  assert.deepEqual(s.calls, [])
  closed = false
  assert.equal(readFileSync(s.file, 'utf8'), text)
})

test('a credentials file that goes bad while the service is asked is not overwritten either', async (t) => {
  const s = setup(t, file1(saved({ old: key(OLD, 17) }, 'old')), (path) => (path.endsWith('/rotate') && writeFileSync(s.file, 'not json'), undefined))
  const r = await s.run(['keys', 'rotate', '17', '-y'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /key 17: its new value is lost and is not shown: the profile could not be written .*is not readable JSON/)
  assert.equal(readFileSync(s.file, 'utf8'), 'not json')
})

test('a credentials file that is a link stays a link, and the file behind it is written', { skip: !POSIX }, async (t) => {
  let refuse = false
  const s = setup(t, '', (path) => (refuse && path.endsWith('/rotate') ? Response.json({ error: 'not_found', message: 'no such key' }, { status: 404 }) : undefined))
  const real = join(s.dir, 'dotfiles')
  mkdirSync(real)
  const target = join(real, 'carbium.json')
  rmSync(s.file)
  symlinkSync('dotfiles/carbium.json', s.file)
  // first to a file that is not there yet, then to the one made
  for (const [args, names] of [[['keys', 'create'], ['key-19']], [['keys', 'rotate', '17', '--save-as', 'new'], ['key-19', 'new']], [['keys', 'delete', '17'], ['key-19']]] as const) {
    const r = await s.run([...args, '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1'], { env: { CARBIUM_ACCOUNT_KEY: ACCOUNT } })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(lstatSync(s.file).isSymbolicLink(), args.join(' '))
    assert.deepEqual(Object.keys(s.names()), names)
    assert.equal(statSync(target).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(real), ['carbium.json'])
  }
  const before = readFileSync(target, 'utf8')
  refuse = true
  assert.equal((await s.run(['keys', 'rotate', '19', '-y', '--allow-writes', '--dashboard', 'http://127.0.0.1'], { env: { CARBIUM_ACCOUNT_KEY: ACCOUNT } })).code, 1)
  assert.ok(lstatSync(s.file).isSymbolicLink(), 'after a refused rotate too')
  assert.equal(readFileSync(target, 'utf8'), before)
})

test('__proto__, constructor and toString are names like any other, for a profile and for a key', async (t) => {
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const s = setup(t, file1(saved({ good: key(GOOD, 18) }, 'good')))
    const none = await s.run(['config', 'set', 'defaultServiceKey', name])
    assert.deepEqual([none.code, none.stderr], [2, `carbium: no stored service key named ${name}\n`])
    assert.equal((await s.run(['keys', 'create', '--save-as', name])).code, 0)
    assert.equal(s.names()['good'], GOOD)
    assert.deepEqual(Object.keys(s.read().serviceKeys), ['good', name])
    assert.equal((await s.run(['rpc', 'getSlot', '--service-key', name])).code, 0)
    assert.equal((await s.run(['config', 'set', 'defaultServiceKey', name])).code, 0)
    assert.equal((await s.run(['rpc', 'getSlot'])).code, 0)
    assert.deepEqual(s.sent, [FRESH, FRESH])

    const env = { CARBIUM_ACCOUNT_KEY: ACCOUNT }
    const other = ['--profile', name, '--allow-writes', '--dashboard', 'http://127.0.0.1', '--json']
    const rotated = await s.run(['keys', 'rotate', '17', '-y', ...other], { env })
    assert.equal(rotated.code, 0, rotated.stderr)
    const list = JSON.parse((await s.run(['config', 'list', '--profile', name, '--json'])).stdout) as { serviceKeys: Array<{ name: string }> }
    assert.deepEqual(list.serviceKeys.map((k) => k.name), ['key-17'])
    assert.deepEqual((JSON.parse((await s.run(['config', 'profiles', '--json'])).stdout) as Array<{ name: string }>).map((p) => p.name), ['default', name])
  }
})

test('--save-as with a name that holds another key stops before the service is asked, also with --yes, and names the holder', async (t) => {
  for (const args of [['keys', 'create'], ['keys', 'rotate', '17'], ['keys', 'rotate', '17', '--secret-file', 'never-made']]) {
    const unnamed = (name: string, held: string): string => (args[1] === 'rotate' && name === 'mine' ? `holds a key that was saved without its id (${held}): key 17 or another one, so no key was changed\n  what to do: give --save-as a name that is not in use, then carbium config set defaultServiceKey <that name>` : `holds another key (${held}), so no key was changed\n  what to do: give --save-as a name that is not in use; carbium config list shows them`)
    for (const [name, holder] of [['good', GOOD], ['mine', 'c_serv_' + 'MINEPLANTED0000000000000']] as const) {
      const text = file1(saved({ old: key(OLD, 17), good: key(GOOD, 18), mine: key('c_serv_' + 'MINEPLANTED0000000000000') }, 'old'))
      const s = setup(t, text)
      const r = await s.run([...args, '--save-as', name, '--yes'])
      assert.equal(r.code, 2, r.stderr)
      assert.equal(r.stderr, `carbium: the name ${name} ${unnamed(name, holder.slice(0, 11))}\n`)
      assert.deepEqual(s.calls, ['GET /v1/api-key'], 'the read of the account key only')
      assert.equal(readFileSync(s.file, 'utf8'), text)
    }
  }
  const s = setup(t, file1(saved({ old: key(OLD, 17), copy: key(OLD) }, 'old')))
  assert.equal((await s.run(['keys', 'rotate', '17', '--save-as', 'copy', '-y'])).code, 0, 'a name of the same key is no other key')
  assert.deepEqual(s.names(), { copy: FRESH })
})

test('a name that is taken while the service is asked keeps its key, and the new key gets a name of its own', async (t) => {
  for (const [args, names] of [[['--save-as', 'ci'], { ci: GOOD, 'key-19': FRESH }], [[], { 'key-19': GOOD, 'key-19-2': FRESH }]] as const) {
    const s = setup(t, file1(saved({})), async (path, method) => {
      if (path !== '/v1/keys' || method !== 'POST') return undefined
      assert.equal((await s.run(['keys', 'save', args.length ? 'ci' : 'key-19'], { typed: GOOD + '\n' })).code, 0)
      return undefined
    })
    const r = await s.run(['keys', 'create', ...args, '--json'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(s.names(), names)
    assert.equal((JSON.parse(r.stdout) as { savedAs: string }).savedAs, Object.keys(names)[1])
    if (args.length) assert.match(r.stderr, /^note: another command has just saved a key as ci, so key 19 is stored as key-19\n/)
  }
})

test('a --save-as name that is taken while keys rotate asks the service keeps its key', async (t) => {
  const s = setup(t, file1(saved({ old: key(OLD, 17) }, 'old')), async (path) => {
    if (path.endsWith('/rotate')) assert.equal((await s.run(['keys', 'save', 'ci'], { typed: GOOD + '\n' })).code, 0)
    return undefined
  })
  const r = await s.run(['keys', 'rotate', '17', '--save-as', 'ci', '-y'])
  assert.deepEqual([r.code, r.stderr], [0, 'note: another command has just saved a key as ci, so key 17 is stored as key-17\nnote: key 17 is stored as key-17 now, no longer as old\n'])
  assert.deepEqual(s.names(), { ci: GOOD, 'key-17': FRESH })
  assert.equal(s.read().defaultServiceKey, 'key-17')
})

test('keys save asks before it puts a key in the place of another one, and --yes answers', async (t) => {
  const text = file1(saved({ good: key(GOOD, 18) }, 'good'))
  const s = setup(t, text)
  const piped = await s.run(['keys', 'save', 'good'], { typed: OLD + '\n' })
  assert.equal(piped.code, 5, piped.stderr)
  assert.match(piped.stderr, /good holds another key \(c_serv_GOOD\); replace it\?: confirmation needed; pass -y/)
  for (const [answer, code] of [['n', 5], ['y', 0]] as const) {
    const u = setup(t, text)
    const r = await u.run(['keys', 'save', 'good'], { typed: `${OLD}\n${answer}`, tty: true })
    assert.equal(r.code, code, r.stderr)
    assert.deepEqual(u.names(), { good: code ? GOOD : OLD })
  }
  assert.equal(readFileSync(s.file, 'utf8'), text)
  assert.equal((await s.run(['keys', 'save', 'good'], { typed: GOOD + '\n' })).code, 0, 'the same key again is no question')
  assert.equal(s.read().serviceKeys['good']?.keyId, 18, 'and keeps its id')
  const yes = await s.run(['keys', 'save', 'good', '--yes', '--json'], { typed: OLD + '\n' })
  assert.deepEqual([yes.code, JSON.parse(yes.stdout)], [0, { name: 'good', prefix: 'c_serv_OLDP', default: true }])
  assert.deepEqual(s.names(), { good: OLD })
})

/** The sign-in by emailed code of an account whose key 1 has this value. */
const signIn = (value: unknown): Answer => (path, method) => {
  const answers: Record<string, unknown> = {
    'GET /v1/terms': { version: '' },
    'GET /v1/signup/challenge': { challenge: 'chal', difficulty: 1 },
    'POST /v1/login/pin': { pin_token: 'p' },
    'POST /v1/login/pin/verify': { session_token: 'made-up-session', account: { account_id: 1, tier: 'free' } },
    'POST /v1/account/api-keys': { api_key_id: 5, raw_key: ACCOUNT, access: 'read', expires_at: null },
    'GET /v1/keys': [{ key_id: 1, status: 'active', revoked_at: null, scope: ['rpc'] }],
    'POST /v1/keys/1/secret': { available: true, raw_key: value },
  }
  const answer = answers[`${method} ${path}`]
  return answer ? Response.json(answer) : undefined
}
const LOGIN = ['login', '--email', 'a@b.c', '--json']

test('keys save stops when another command takes the name while it asks', async (t) => {
  const third = 'c_serv_' + 'THIRPLANTED000000000000'
  for (const [name, question, typed, by, prefix] of [['ci', /Service key/, OLD, GOOD, 'c_serv_GOOD'], ['good', /replace it/, `${OLD}\ny`, third, 'c_serv_THIR']] as const) {
    const s = setup(t, file1(saved({ good: key(GOOD, 18) }, 'good')))
    const r = await s.run(['keys', 'save', name], { typed, tty: true, asked: async (q) => {
      if (question.test(q)) assert.equal((await s.run(['keys', 'save', name, '-y'], { typed: by + '\n' })).code, 0)
    } })
    assert.equal(r.code, 2, r.stderr)
    assert.ok(r.stderr.endsWith(`carbium: another command has just saved a key as ${name} (${prefix}), so nothing was changed\n  what to do: use another name, or run this again to replace it\n`), r.stderr)
    assert.equal(s.names()[name], by)
  }
})

test('a sign-in stores its service key under key-<id> when the name default holds another key', async (t) => {
  const s = setup(t, file1(saved({ default: key(GOOD) }, 'default')), signIn(FRESH))
  for (const _again of [1, 2]) {
    const r = await s.run(LOGIN, { typed: '123456\n' })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(s.names(), { default: GOOD, 'key-1': FRESH })
    assert.equal(s.read().defaultServiceKey, 'default', 'calls go on with the key they used')
    assert.match(r.stderr, /note: the name default holds another key \(c_serv_GOOD\), so the service key of this sign-in is stored as key-1\n {2}to use it: carbium config set defaultServiceKey key-1\n$/)
    assert.equal((JSON.parse(r.stdout) as { serviceKey: string }).serviceKey, 'c_serv_FRES')
  }
  // the same key, by its id or by its value, takes its own place
  for (const held of [key(OLD, 1), key(FRESH)]) {
    const own = setup(t, file1(saved({ default: held }, 'default')), signIn(FRESH))
    assert.equal((await own.run(LOGIN, { typed: '123456\n' })).code, 0)
    assert.deepEqual(own.names(), { default: FRESH })
  }
})

const MINTED = 'c_acct_' + 'MINTPLANTED00000000000'
const minted = (raw: unknown, id = 50): Response => Response.json({ api_key_id: id, raw_key: raw, access: 'read', expires_at: null })
const cliKey = (value: string, apiKeyId: number): Saved['accountKey'] => ({ value, prefix: value.slice(0, 11), access: 'full', apiKeyId, madeByCli: true })

test('a sign-in stores the new account key first and only then revokes the one before', async (t) => {
  const s = setup(t, file1({ ...saved({}), accountKey: cliKey(ACCOUNT, 7) }), (path, method) => {
    if (path === '/v1/account/api-keys') return minted(MINTED)
    if (method === 'DELETE') {
      assert.equal(s.read().accountKey?.value, MINTED, 'stored before the old one ends')
      return Response.json({ revoked: true })
    }
    return signIn(FRESH)(path, method)
  })
  const r = await s.run(LOGIN, { typed: '123456\n' })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(s.calls.filter((c) => c.includes('api-keys')), ['POST /v1/account/api-keys', 'DELETE /v1/account/api-keys/7'])
})

test('a sign-in that gets no valid account key, or none because five are live, changes nothing and revokes nothing', async (t) => {
  const text = file1({ ...saved({}), accountKey: cliKey(ACCOUNT, 7) })
  const full = Response.json({ error: 'conflict', message: 'account API key limit reached (5)' }, { status: 409 })
  const invalid = /the service answered with no valid account key, so nothing was stored\n {2}what to do: sign in again/
  for (const [answer, message] of [
    ...['', 'maintenance', FRESH, `${MINTED}\nEVIL=1`, [MINTED], undefined].map((raw) => [minted(raw), invalid] as const),
    [new Response('<html></html>'), invalid],
    [full, /the service made no new account key: account API key limit reached \(5\); nothing was changed\n {2}what to do: an account holds five live account keys, so revoke one on the carbium\.sh ACCOUNT page and sign in again\n$/],
  ] as const) {
    const s = setup(t, text, (path, method) => (path === '/v1/account/api-keys' ? answer : signIn(FRESH)(path, method)))
    const r = await s.run(LOGIN, { typed: '123456\n' })
    assert.deepEqual([r.code, r.stdout], [1, ''], r.stderr)
    assert.match(r.stderr, message)
    assert.equal(readFileSync(s.file, 'utf8'), text)
    assert.deepEqual(s.calls.filter((c) => c.startsWith('DELETE')), [])
  }
})

test('a sign-in stops before the code is mailed or the wallet asked when the profile cannot be written', async (t) => {
  const s = setup(t, '')
  rmSync(s.file)
  mkdirSync(s.file)
  for (const args of [LOGIN, ['login', '--wallet', '1'.repeat(32)]]) {
    const r = await s.run([...args, '--dashboard', 'http://127.0.0.1'], { typed: '123456\n' })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /cannot write the profile .*EISDIR.*\n {2}no sign-in was started/)
  }
  assert.deepEqual(s.calls, [])
})

test('a sign-in whose new account key cannot be stored after all revokes that one, keeps the one before and says so', async (t) => {
  for (const [ok, end] of [[true, 'it was revoked again'], [false, 'it was not revoked either']] as const) {
    const s = setup(t, file1({ ...saved({}), accountKey: cliKey(ACCOUNT, 7) }), (path, method) => {
      if (method === 'DELETE') return ok ? Response.json({}) : Response.json({ error: 'internal', message: 'no' }, { status: 500 })
      if (path !== '/v1/account/api-keys') return signIn(FRESH)(path, method)
      writeFileSync(s.file, 'not json')
      return minted(MINTED)
    })
    const r = await s.run(LOGIN, { typed: '123456\n' })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /the profile could not be written \(.*\), so the new account key c_acct_MINT is not stored; /)
    assert.ok(r.stderr.includes(end), r.stderr)
    assert.deepEqual(s.calls.filter((c) => c.startsWith('DELETE')), ['DELETE /v1/account/api-keys/50'])
    assert.equal(readFileSync(s.file, 'utf8'), 'not json')
  }
})

test('two sign-ins at once: the key the other one stored is revoked, or named when it came at the last moment', async (t) => {
  const other = 'c_acct_' + 'OTHRPLANTED00000000000'
  const store = (file: string): void => writeFileSync(file, file1({ ...saved({}), accountKey: cliKey(other, 50) }))
  for (const [when, revoked, note] of [['/v1/login/pin/verify', 50, ''], ['/v1/account/api-keys', 7, 'note: another sign-in stored the account key c_acct_OTHR meanwhile; this one took its place, and that key still works\n  what to do: revoke it on the carbium.sh ACCOUNT page if nobody uses it\n']] as const) {
    const s = setup(t, file1({ ...saved({}), accountKey: cliKey(ACCOUNT, 7) }), (path, method) => {
      if (method === 'DELETE') return Response.json({})
      if (path === when) store(s.file)
      return path === '/v1/account/api-keys' ? minted(MINTED, 51) : signIn(FRESH)(path, method)
    })
    const r = await s.run(LOGIN, { typed: '123456\n' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(s.read().accountKey?.value, MINTED)
    assert.deepEqual(s.calls.filter((c) => c.startsWith('DELETE')), [`DELETE /v1/account/api-keys/${revoked}`])
    assert.equal(r.stderr.includes('meanwhile'), note !== '')
    assert.ok(r.stderr.includes(note), r.stderr)
  }
})

test('a pasted key of a wrong form is refused by the same rule as the answers of the service', async (t) => {
  const s = setup(t, file1(saved({})))
  for (const [args, typed] of [[['keys', 'save', 'x'], 'c_serv_' + 'x'.repeat(201)], [['login', '--key'], 'c_acct_' + 'x'.repeat(201)]] as const) assert.equal((await s.run([...args], { typed: typed + '\n' })).code, 2)
  assert.deepEqual(s.calls, [])
})

test('new keys that come without an id are each kept under a name of their own', async (t) => {
  const s = setup(t, file1(saved({ good: key(GOOD) }, 'good')), (path, method) => (path === '/v1/keys' && method === 'POST' ? Response.json({ name: 'ci', raw_key: [FRESH, OLD][made++] }) : undefined))
  let made = 0
  for (const name of ['key-new', 'key-new-2']) {
    const r = await s.run(['keys', 'create', '--json'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { keyId: null, name: 'ci', prefix: made === 1 ? 'c_serv_FRES' : 'c_serv_OLDP', savedAs: name, default: false })
    assert.equal(r.stderr, 'note: the service sent no id with this key\n  what to do: carbium keys list shows it; keys rotate, revoke and delete take the id\n')
  }
  assert.deepEqual(s.names(), { good: GOOD, 'key-new': FRESH, 'key-new-2': OLD })
})

test('a webhook secret is stored only when it has the form of one', async (t) => {
  for (const args of [['webhooks', 'rotate', '3', '-y'], ['webhooks', 'create', '--key-id', '1', '--url', 'https://h.test/x', '--address', 'a']]) {
    for (const [answer, ok] of [[new Response('<html></html>'), false], [Response.json({ webhook: { webhook_id: 3 } }), false], [Response.json({ secret: 'maintenance' }), false], [Response.json({ webhook: { webhook_id: 3 }, secret: 'whsec_' + 'MfKQ/r8GKYqrTwjUPD8ILPZIo2LaLaS+' + '=' }), true]] as const) {
      const s = setup(t, file1(saved({})), (path) => (path === '/v1/api-key' ? Response.json({ access: 'full', scopes: ['webhooks:write'] }) : answer))
      const out = join(s.dir, 'hook.secret')
      const r = await s.run([...args, '--secret-file', out])
      assert.equal(r.code, ok ? 0 : 1, r.stderr)
      if (ok) assert.match(readFileSync(out, 'utf8'), /^whsec_.*=\n$/)
      else {
        assert.match(r.stderr, /^carbium: the service answered with no valid webhook secret, so nothing was stored\n/)
        assert.deepEqual(readdirSync(s.dir), ['credentials.json'])
      }
    }
  }
})

test('a --service-key name that is not saved stops a call that needs it, with the saved names; a call that has its key from elsewhere, or needs none, goes on as before', async (t) => {
  const s = setup(t, file1(saved({ dev: key(OLD, 17), prod: key(GOOD, 18) }, 'dev')))
  for (const name of ['prdo', '']) {
    const r = await s.run(['rpc', 'getSlot', '--service-key', name])
    assert.deepEqual([r.code, r.stdout, r.stderr], [2, '', `carbium: no stored service key named ${name || '""'} in profile default\n  what to do: use one that is saved: dev, prod\n`])
    assert.deepEqual(s.calls, [])
    const given = await s.run(['rpc', 'getSlot', '--service-key', name], { env: { CARBIUM_KEY: FRESH } })
    assert.deepEqual([given.code, given.stdout, given.stderr, s.sent.splice(0)], [0, '321\n', '', [FRESH]])
    assert.equal((await s.run(['config', 'list', '--service-key', name])).code, 0)
    s.calls.length = 0
  }
  const none = await s.run(['prices', 'a', '--service-key', 'prod', '--profile', 'empty'])
  assert.equal(none.code, 2)
  assert.match(none.stderr, /no stored service key named prod in profile empty\n {2}what to do: none is saved there; run carbium login/)
  assert.deepEqual(s.calls, [])
  assert.equal((await s.run(['rpc', 'getSlot', '--service-key', 'prod'])).code, 0)
  assert.deepEqual(s.sent, [GOOD])
})

test('one line names the new default key when it changes by itself', async (t) => {
  for (const action of ['delete', 'revoke']) {
    const s = setup(t, file1(saved({ dev: key(OLD, 17), prod: key(GOOD, 18) }, 'dev')))
    assert.equal((await s.run(['keys', action, '17', '-y'])).stderr, 'note: the default service key is now prod (c_serv_GOOD)\n')
    assert.equal((await s.run(['keys', action, '17', '-y'])).stderr, '', 'nothing changed the second time')
  }
  // no default was set, so calls used the first saved key until a new one became the default
  const s = setup(t, file1(saved({ prod: key(GOOD, 18) })))
  assert.equal((await s.run(['keys', 'create'])).stderr, 'note: the default service key is now key-19 (c_serv_FRES)\n')
  const u = setup(t, file1(saved({ prod: key(GOOD, 18) })))
  assert.match((await u.run(['keys', 'save', 'mine'], { typed: OLD + '\n' })).stderr, /note: the default service key is now mine \(c_serv_OLDP\)\n$/)
  const last = setup(t, file1(saved({ dev: key(OLD, 17) }, 'dev')))
  assert.equal((await last.run(['keys', 'delete', '17', '-y'])).stderr, '', 'no key is left to name')
})

test('keys stored without an id are named only when no saved name was found for the ended key', async (t) => {
  for (const action of ['rotate', 'delete', 'revoke']) {
    const found = setup(t, file1(saved({ mine: key(GOOD), dev: key(OLD, 17) }, 'mine')))
    const r = await found.run(['keys', action, '17', '-y'])
    assert.deepEqual([r.code, r.stderr], [0, ''], action)
    const lost = setup(t, file1(saved({ mine: key(GOOD) }, 'mine')))
    assert.match((await lost.run(['keys', action, '17', '-y'])).stderr, /^note: stored without a key id: mine \(c_serv_GOOD\); if that is key 17/, action)
  }
})

for (const [action, field, done] of [['delete', 'deleted', 'deleted'], ['revoke', 'applied', 'revoked']] as const) {
  test(`keys ${action} forgets the key only when the service answers that it is ${done}`, async (t) => {
    const text = file1(saved({ old: key(OLD, 17), good: key(GOOD, 18) }, 'old'))
    for (const [what, body] of [['a page', '<html>sign in to this network</html>'], ['nothing', ''], ['null', 'null'], ['a string', `"${field}"`], ['an empty object', '{}'], ['a word for the boolean', `{"${field}":"yes"}`]] as const) {
      const s = setup(t, text, (path) => (path.startsWith('/v1/keys/17') ? new Response(body, { status: 200 }) : undefined))
      const r = await s.run(['keys', action, '17', '-y'])
      assert.equal(readFileSync(s.file, 'utf8'), text, what)
      assert.deepEqual([r.code, r.stdout, r.stderr], [1, '', `carbium: the service gave no answer that key 17 was ${done}, so the profile is unchanged\n  what to do: carbium keys list shows whether the key still works; then run this again\n`], what)
    }
    // false is the service's answer for a key that is gone already
    for (const answer of [true, false]) {
      const s = setup(t, text, (path) => (path.startsWith('/v1/keys/17') ? Response.json({ [field]: answer }) : undefined))
      assert.equal((await s.run(['keys', action, '17', '-y'])).code, 0)
      assert.deepEqual(s.names(), { good: GOOD })
    }
  })
}

test('a new key is stored only when it has the form of a service key', async (t) => {
  const text = file1(saved({ old: key(OLD, 17) }, 'old'))
  for (const raw of ['', ACCOUNT, `${FRESH}\nEVIL=1`, 'c_serv_' + 'x'.repeat(1000), [FRESH], null, undefined]) {
    for (const [args, id] of [[['create'], 19], [['rotate', '17'], 17]] as const) for (const file of [false, true]) {
      const s = setup(t, text, (path, method) => (method === 'POST' && path !== '/rpc' ? Response.json({ key_id: 19, name: 'ci', raw_key: raw }) : undefined))
      const out = join(s.dir, 'new.key')
      const r = await s.run(['keys', ...args, '-y', ...(file ? ['--secret-file', out] : [])])
      assert.equal(readFileSync(s.file, 'utf8'), text)
      assert.deepEqual([r.code, r.stdout, r.stderr], [1, '', `carbium: key ${id}: the service answered with no valid service key, so nothing was stored\n  what to do: carbium keys rotate ${id} makes a new value\n`])
      assert.deepEqual(readdirSync(s.dir), ['credentials.json'], 'no empty --secret-file stays')
    }
  }
  const page = setup(t, text, (path, method) => (method === 'POST' && path === '/v1/keys' ? new Response('<html></html>') : undefined))
  const r = await page.run(['keys', 'create'])
  assert.deepEqual([r.code, r.stderr], [1, 'carbium: the service answered with no valid service key, so nothing was stored\n  what to do: carbium keys list shows the key if it was made; carbium keys rotate <id> makes a new value\n'])

  const s = setup(t, file1(saved({ good: key(GOOD, 18) }, 'good')), signIn(`${FRESH}\nEVIL=1`))
  const login = await s.run(LOGIN, { typed: '123456\n' })
  assert.equal(login.code, 0, login.stderr)
  assert.match(login.stderr, /service key not stored: the service answered with something that is not a service key\n {2}what to do: carbium keys create/)
  assert.deepEqual(s.names(), { good: GOOD })
})
