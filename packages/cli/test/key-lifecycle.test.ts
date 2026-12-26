import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../dist/main.mjs'

const OLD = 'c_serv_' + 'OLDPLANTED00000000000000'
const FRESH = 'c_serv_' + 'FRESHPLANTED000000000000'
const GOOD = 'c_serv_' + 'GOODPLANTED0000000000000'
const ACCOUNT = 'c_acct_' + 'PLANTED0000000000000000'

interface SavedKey {
  value: string
  prefix: string
  keyId?: number
  scope?: string[]
}
interface SavedProfile {
  endpoint: string
  dashboard: string
  accountKey: { value: string; prefix: string; access: 'full' }
  writes: boolean
  serviceKeys: Record<string, SavedKey>
  defaultServiceKey?: string
}

interface More {
  /** Changes the planted profile before it is written. */
  plant?: (p: SavedProfile) => void
  /** Runs when the service is asked, before it answers: '/v1/api-key' comes before any change, the key's own path is the change. */
  onCall?: (path: string, dir: string) => void
}

function fixture(t: { after(fn: () => void): void }, fail?: 'rotate' | 'delete' | 'create', duplicate = true, more: More = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'carbium-key-lifecycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'credentials.json')
  const key = (value: string, keyId: number): SavedKey => ({ value, prefix: value.slice(0, 11), keyId })
  const profile: SavedProfile = {
    endpoint: 'http://127.0.0.1/rpc',
    dashboard: 'http://127.0.0.1',
    accountKey: { value: ACCOUNT, prefix: ACCOUNT.slice(0, 11), access: 'full' },
    writes: true,
    serviceKeys: { old: key(OLD, 17), ...(duplicate ? { duplicate: key(OLD, 17) } : {}), good: key(GOOD, 18) },
    defaultServiceKey: 'old',
  }
  more.plant?.(profile)
  writeFileSync(file, JSON.stringify({ version: 1, profile: 'default', profiles: { default: profile } }) + '\n', { mode: 0o600 })
  const readProfile = (): SavedProfile => (JSON.parse(readFileSync(file, 'utf8')) as { profiles: { default: SavedProfile } }).profiles.default
  const sent: Array<string | null> = []
  const calls: string[] = []
  let invalidated = false
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    more.onCall?.(url.pathname, dir)
    if (url.pathname === '/v1/keys' && init?.method === 'POST' && fail === 'create') return Response.json({ error: 'refused', message: 'creation refused' }, { status: 400 })
    if (url.pathname === '/v1/keys' && init?.method === 'POST') return Response.json({ key_id: 19, name: 'ci', prefix: FRESH.slice(0, 11), raw_key: FRESH })
    if (url.pathname === '/v1/api-key') return Response.json({ access: 'full', scopes: ['keys:write'] })
    if (url.pathname === '/v1/keys/17/rotate' && init?.method === 'POST') {
      if (fail === 'rotate') return Response.json({ error: 'refused', message: 'rotation refused' }, { status: 400 })
      invalidated = true
      return Response.json({ raw_key: FRESH, prefix: FRESH.slice(0, 11) })
    }
    if (url.pathname === '/v1/keys/17/revoke' && init?.method === 'POST') {
      invalidated = true
      return Response.json({ applied: true })
    }
    if (url.pathname === '/v1/keys/17' && init?.method === 'DELETE') {
      if (fail === 'delete') return Response.json({ error: 'refused', message: 'deletion refused' }, { status: 400 })
      invalidated = true
      return Response.json({ deleted: true })
    }
    if (url.pathname === '/rpc' && init?.method === 'POST') {
      const id = (JSON.parse(String(init.body)) as { id: number }).id
      const supplied = new Headers(init.headers).get('x-api-key')
      sent.push(supplied)
      if ((supplied === OLD && !invalidated) || supplied === GOOD || (supplied === FRESH && invalidated))
        return Response.json({ jsonrpc: '2.0', id, result: 321 })
      return Response.json(
        { jsonrpc: '2.0', id, error: { code: -32001, message: 'unknown key', data: { reason: 'UNKNOWN_KEY', retryable: false } } },
        { status: 401 },
      )
    }
    throw new Error(`unexpected mock request: ${init?.method} ${url.pathname}`)
  }
  const run = async (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '',
      stderr = ''
    const code = await main([...args, '--yes', '--json'], {
      stdout: (s) => void (stdout += s),
      stderr: (s) => void (stderr += s),
      env: { CARBIUM_CONFIG_DIR: dir, CARBIUM_NO_UPDATE_NOTIFIER: '1', ...env },
      fetch: fetchMock,
    })
    assert.doesNotMatch(stdout + stderr, /PLANTED/, 'no key value is printed')
    return { code, stdout, stderr }
  }
  const rpc = async (expected: string): Promise<void> => {
    const result = await run(['rpc', 'getSlot'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout), 321)
    assert.equal(sent.at(-1), expected, 'the subsequent RPC must send the selected saved key')
  }
  return { dir, file, readProfile, run, rpc, sent, calls }
}

test('rotating the default key with --save-as replaces every saved alias and uses the new default for RPC', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'rotate', '17', '--save-as', 'fresh'])
  assert.equal(result.code, 0, result.stderr)
  const after = await f.run(['rpc', 'getSlot'])
  const saved = f.readProfile()
  assert.deepEqual(
    {
      code: after.code,
      sent: f.sent,
      aliases: Object.keys(saved.serviceKeys).sort(),
      value: saved.serviceKeys['fresh']?.value,
      default: saved.defaultServiceKey,
    },
    { code: 0, sent: [OLD, FRESH], aliases: ['fresh', 'good'], value: FRESH, default: 'fresh' },
  )
  assert.equal(JSON.parse(after.stdout), 321)
})

test('deleting the default key removes every saved alias and selects another key for RPC', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'delete', '17'])
  assert.equal(result.code, 0, result.stderr)
  const after = await f.run(['rpc', 'getSlot'])
  const saved = f.readProfile()
  assert.deepEqual(
    { code: after.code, sent: f.sent, aliases: Object.keys(saved.serviceKeys), default: saved.defaultServiceKey },
    { code: 0, sent: [OLD, GOOD], aliases: ['good'], default: 'good' },
  )
  assert.equal(JSON.parse(after.stdout), 321)
})

test('rotating without --save-as keeps the original name and uses its new value for RPC', async (t) => {
  const f = fixture(t, undefined, false)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'rotate', '17'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(Object.keys(f.readProfile().serviceKeys).sort(), ['good', 'old'])
  assert.equal(f.readProfile().serviceKeys['old']?.value, FRESH)
  assert.equal(f.readProfile().defaultServiceKey, 'old')
  await f.rpc(FRESH)
  assert.deepEqual(f.sent, [OLD, FRESH])
})

test('revoking the default key removes its aliases and the next RPC uses the remaining key', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'revoke', '17'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(Object.keys(f.readProfile().serviceKeys), ['good'])
  assert.equal(f.readProfile().defaultServiceKey, 'good')
  await f.rpc(GOOD)
  assert.deepEqual(f.sent, [OLD, GOOD])
})

test('an empty rotation alias is refused before the remote key changes', async (t) => {
  const f = fixture(t)
  const before = readFileSync(f.file, 'utf8')
  const result = await f.run(['keys', 'rotate', '17', '--save-as', ''])
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /--save-as needs a nonempty name/)
  assert.equal(readFileSync(f.file, 'utf8'), before)
  await f.rpc(OLD)
  assert.deepEqual(f.sent, [OLD])
})

for (const action of ['rotate', 'delete'] as const) {
  test(`a failed ${action} API call leaves the saved profile unchanged and its old key works for RPC`, async (t) => {
    const f = fixture(t, action)
    await f.rpc(OLD)
    const before = readFileSync(f.file, 'utf8')
    const result = await f.run(['keys', action, '17', ...(action === 'rotate' ? ['--save-as', 'fresh'] : [])])
    assert.equal(result.code, 1, result.stderr)
    assert.equal(readFileSync(f.file, 'utf8'), before)
    await f.rpc(OLD)
    assert.deepEqual(f.sent, [OLD, OLD])
  })
}

const POSIX = process.platform !== 'win32'
/** The profile folder becomes a file: nothing can be written there, on any system and for any user. */
const blockProfile = (dir: string): void => {
  renameSync(dir, `${dir}.away`)
  writeFileSync(dir, '')
}
/** credentials.json becomes a folder with something in it, so the last step of a save fails. */
const breakProfile = (dir: string): void => {
  const file = join(dir, 'credentials.json')
  rmSync(file)
  mkdirSync(join(file, 'x'), { recursive: true })
}
const ENDS = [
  ['rotate', ['--save-as', 'fresh']],
  ['delete', []],
  ['revoke', []],
] as const

test('with nothing of the key saved here, rotate --secret-file, delete and revoke write no profile and succeed where none can be written', async (t) => {
  const f = fixture(t)
  const nowhere = join(f.dir, 'a-file')
  writeFileSync(nowhere, '')
  const out = join(f.dir, 'new.key')
  const env = { CARBIUM_CONFIG_DIR: nowhere, CARBIUM_ACCOUNT_KEY: ACCOUNT }
  const hosts = ['--dashboard', 'http://127.0.0.1', '--allow-writes']
  const rotated = await f.run(['keys', 'rotate', '17', '--secret-file', out, ...hosts], env)
  assert.equal(rotated.code, 0, rotated.stderr)
  assert.deepEqual(JSON.parse(rotated.stdout), { keyId: 17, prefix: FRESH.slice(0, 11), secretFile: out })
  assert.equal(readFileSync(out, 'utf8'), FRESH + '\n')
  if (POSIX) assert.equal(statSync(out).mode & 0o777, 0o600)
  for (const action of ['delete', 'revoke']) {
    const r = await f.run(['keys', action, '17', ...hosts], env)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, '')
  }
  const empty = join(f.dir, 'empty')
  const first = await f.run(['keys', 'delete', '17', ...hosts], { ...env, CARBIUM_CONFIG_DIR: empty })
  assert.equal(first.code, 0, first.stderr)
  assert.equal(existsSync(empty), false, 'no profile is made where there was none')
})

test('a profile that cannot be written stops rotate and create before the service acts, when the profile is the only place for the key', async (t) => {
  for (const args of [['rotate', '17'], ['rotate', '17', '--save-as', 'fresh'], ['create', '--name', 'ci']]) {
    const f = fixture(t, undefined, true, { onCall: (path, dir) => (path === '/v1/api-key' && blockProfile(dir), undefined) })
    const before = readFileSync(f.file, 'utf8')
    const r = await f.run(['keys', ...args])
    t.after(() => rmSync(`${f.dir}.away`, { recursive: true, force: true }))
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /cannot write the profile .*\n.*no key was changed; --secret-file/)
    assert.deepEqual(f.calls, ['GET /v1/api-key'], 'the key was not touched')
    assert.equal(readFileSync(join(`${f.dir}.away`, 'credentials.json'), 'utf8'), before)

    // credentials.json is there but is no file that can be read
    const g = fixture(t, undefined, true, { onCall: (path, dir) => (path === '/v1/api-key' && breakProfile(dir), undefined) })
    const s = await g.run(['keys', ...args])
    assert.equal(s.code, 2, s.stderr)
    assert.match(s.stderr, /cannot write the profile/)
    assert.deepEqual(g.calls, ['GET /v1/api-key'], 'the key was not touched')
    assert.deepEqual(readdirSync(g.dir), ['credentials.json'], 'no temporary file stays behind')
  }
})

test('a credentials.json that cannot be replaced, as when that one file is mounted into a container, stops rotate before the service acts', async (t) => {
  const real = fs.renameSync
  t.after(() => {
    fs.renameSync = real
    syncBuiltinESMExports()
  })
  const f = fixture(t)
  const before = readFileSync(f.file, 'utf8')
  fs.renameSync = (from, to) => {
    if (to === f.file) throw new Error('EBUSY: planted')
    real(from, to)
  }
  syncBuiltinESMExports()
  const r = await f.run(['keys', 'rotate', '17'])
  assert.equal(r.code, 2, r.stderr)
  assert.match(r.stderr, /cannot write the profile .*EBUSY: planted/)
  assert.deepEqual(f.calls, ['GET /v1/api-key'], 'the key was not touched')
  assert.equal(readFileSync(f.file, 'utf8'), before)
  assert.deepEqual(readdirSync(f.dir), ['credentials.json'], 'no temporary file stays behind')
})

test('the new key reaches --secret-file when the profile cannot be written after the rotation, and the command says where it is', async (t) => {
  for (const extra of [[], ['--save-as', 'fresh']]) {
    const f = fixture(t, undefined, true, { onCall: (path, dir) => (path.endsWith('/rotate') && breakProfile(dir), undefined) })
    const out = join(f.dir, 'new.key')
    const r = await f.run(['keys', 'rotate', '17', '--secret-file', out, '--quiet', ...extra])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(readFileSync(out, 'utf8'), FRESH + '\n')
    assert.deepEqual(JSON.parse(r.stdout), { keyId: 17, prefix: FRESH.slice(0, 11), secretFile: out })
    assert.match(r.stderr, /^carbium: the profile could not be written \(.*\) and does not hold the new value; the key is stored in .*new\.key\n$/)
  }
})

test('a new key that no place took is an error that says so and how to get another', async (t) => {
  const f = fixture(t, undefined, true, { onCall: (path, dir) => (path.endsWith('/rotate') && breakProfile(dir), undefined) })
  const r = await f.run(['keys', 'rotate', '17'])
  assert.equal(r.code, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /key 17: its new value is lost and is not shown: the profile could not be written .*\n.*carbium keys rotate 17 --secret-file <new path>/)
  assert.deepEqual(readdirSync(f.dir), ['credentials.json'], 'no temporary file with the key stays behind')
})

test('a --secret-file that cannot be filled leaves the key in the profile, or is the error when the profile was not asked', async (t) => {
  const real = fs.writeFileSync
  t.after(() => {
    fs.writeFileSync = real
    syncBuiltinESMExports()
  })
  const f = fixture(t)
  const bare = fixture(t, undefined, false, { plant: (p) => void delete p.serviceKeys['old'] })
  fs.writeFileSync = ((...a: Parameters<typeof real>) => {
    if (a[1] === FRESH + '\n') throw new Error('ENOSPC: planted')
    real(...a)
  }) as typeof real
  syncBuiltinESMExports()
  const both = await f.run(['keys', 'rotate', '17', '--secret-file', join(f.dir, 'new.key')])
  assert.equal(both.code, 0, both.stderr)
  assert.equal(f.readProfile().serviceKeys['old']?.value, FRESH)
  assert.match(both.stderr, /^carbium: --secret-file .* could not be written \(ENOSPC: planted\); the key is stored in the profile as old, duplicate\n$/)
  const lost = await bare.run(['keys', 'rotate', '17', '--secret-file', join(bare.dir, 'new.key')])
  assert.equal(lost.code, 1)
  assert.match(lost.stderr, /key 17: its new value is lost and is not shown: --secret-file .*ENOSPC: planted/)
})

test('a delete or revoke that the service did succeeds when the profile cannot be written, and says which names are dead', async (t) => {
  for (const action of ['delete', 'revoke']) {
    const f = fixture(t, undefined, true, { onCall: (path, dir) => (path.startsWith('/v1/keys/17') && breakProfile(dir), undefined) })
    const r = await f.run(['keys', action, '17', '--quiet'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /^carbium: the profile could not be written \(.*\); it still holds key 17 as old, duplicate, which no longer works\n$/)
  }
})

test('keys create refuses an empty --save-as before a key is made', async (t) => {
  const f = fixture(t)
  const r = await f.run(['keys', 'create', '--name', 'ci', '--save-as', ''])
  assert.equal(r.code, 2, r.stderr)
  assert.match(r.stderr, /--save-as needs a nonempty name/)
  assert.deepEqual(f.calls, ['GET /v1/api-key'])
})

test('rotating without --save-as gives every name of the key the new value; the default and the scope stay', async (t) => {
  const f = fixture(t, undefined, true, { plant: (p) => ((p.defaultServiceKey = 'duplicate'), ((p.serviceKeys['old'] as SavedKey).scope = ['rpc']), undefined) })
  const r = await f.run(['keys', 'rotate', '17'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { keyId: 17, prefix: FRESH.slice(0, 11), savedAs: 'old', alsoSavedAs: ['duplicate'], default: true })
  const saved = f.readProfile()
  assert.deepEqual(Object.entries(saved.serviceKeys).map(([name, k]) => [name, k.value]), [['old', FRESH], ['duplicate', FRESH], ['good', GOOD]])
  assert.deepEqual(saved.serviceKeys['old']?.scope, ['rpc'])
  assert.equal(saved.defaultServiceKey, 'duplicate')
  await f.rpc(FRESH)
})

test('rotating without --save-as also reaches a name saved without an id that holds the same value', async (t) => {
  const f = fixture(t, undefined, false, { plant: (p) => ((p.serviceKeys['copy'] = { value: OLD, prefix: OLD.slice(0, 11) }), (p.defaultServiceKey = 'copy'), undefined) })
  assert.equal((await f.run(['keys', 'rotate', '17'])).code, 0)
  assert.equal(f.readProfile().defaultServiceKey, 'copy')
  await f.rpc(FRESH)
})

test('keys create stores the key under --save-as with its scope, and says when it is not the default', async (t) => {
  const f = fixture(t)
  const r = await f.run(['keys', 'create', '--name', 'ci', '--scope', 'rpc,das', '--save-as', 'ci'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { keyId: 19, name: 'ci', prefix: FRESH.slice(0, 11), savedAs: 'ci', default: false })
  assert.deepEqual(f.readProfile().serviceKeys['ci'], { value: FRESH, prefix: FRESH.slice(0, 11), keyId: 19, scope: ['rpc', 'das'] })
})

test('keys create on a machine with no profile makes one with the key, and nothing beside it', async (t) => {
  const f = fixture(t)
  const dir = join(f.dir, 'new', 'carbium')
  const r = await f.run(['keys', 'create', '--dashboard', 'http://127.0.0.1', '--allow-writes'], { CARBIUM_CONFIG_DIR: dir, CARBIUM_ACCOUNT_KEY: ACCOUNT })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(readdirSync(dir), ['credentials.json'])
  const made = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8')) as { profiles: { default: SavedProfile } }
  assert.equal(made.profiles.default.serviceKeys['key-19']?.value, FRESH)
  assert.equal(made.profiles.default.defaultServiceKey, 'key-19')
})

test('a rotate or create that the service refuses leaves no --secret-file behind', async (t) => {
  for (const [action, args] of [['rotate', ['17']], ['create', ['--name', 'ci']]] as const) {
    const f = fixture(t, action)
    const out = join(f.dir, 'new.key')
    const r = await f.run(['keys', action, ...args, '--secret-file', out])
    assert.equal(r.code, 1, r.stderr)
    assert.equal(existsSync(out), false)
  }
})

test('--save-as names on stderr the names it replaced', async (t) => {
  const f = fixture(t)
  assert.equal((await f.run(['keys', 'rotate', '17', '--save-as', 'fresh'])).stderr, 'note: key 17 is stored as fresh now, no longer as old, duplicate\n')
  assert.equal((await f.run(['keys', 'rotate', '17', '--save-as', 'fresh'])).stderr, '', 'the same name again replaces nothing')
})

for (const [action, extra] of ENDS) {
  test(`${action}: the same value saved without an id is the same key; another value without one is kept and named`, async (t) => {
    const without = (value: string): SavedKey => ({ value, prefix: value.slice(0, 11) })
    const same = fixture(t, undefined, false, { plant: (p) => ((p.serviceKeys['copy'] = without(OLD)), (p.defaultServiceKey = 'copy'), undefined) })
    const r = await same.run(['keys', action, '17', ...extra])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(Object.keys(same.readProfile().serviceKeys), action === 'rotate' ? ['good', 'fresh'] : ['good'])
    assert.doesNotMatch(r.stderr, /without a key id/)
    await same.rpc(action === 'rotate' ? FRESH : GOOD)

    const other = fixture(t, undefined, false, { plant: (p) => ((p.serviceKeys = { mine: without(OLD) }), (p.defaultServiceKey = 'mine'), undefined) })
    const n = await other.run(['keys', action, '17', ...extra])
    assert.equal(n.code, 0, n.stderr)
    assert.match(n.stderr, /^note: stored without a key id: mine \(c_serv_OLDP\); if that is key 17, its stored value no longer works\n {2}what to do: carbium config set defaultServiceKey/)
    assert.equal(other.readProfile().serviceKeys['mine']?.value, OLD)
    assert.equal(other.readProfile().defaultServiceKey, 'mine')
  })

  test(`${action}: another key whose first characters are the same is kept`, async (t) => {
    const near: SavedKey = { value: OLD.slice(0, 11) + 'otherPLANTED000000000', prefix: OLD.slice(0, 11) }
    const f = fixture(t, undefined, false, { plant: (p) => void (p.serviceKeys['near'] = near) })
    const r = await f.run(['keys', action, '17', ...extra])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(f.readProfile().serviceKeys['near'], near)
    assert.equal(f.readProfile().serviceKeys['old'], undefined)
    assert.doesNotMatch(r.stderr, /without a key id/, 'the ended key was found, so near is not in question')
  })

  test(`${action} of a key that is not the default leaves the default alone`, async (t) => {
    const f = fixture(t, undefined, false, { plant: (p) => ((p.serviceKeys = { first: { value: 'c_serv_' + 'FIRSTPLANTED000000000000', prefix: 'c_serv_FIRS', keyId: 16 }, ...p.serviceKeys }), (p.defaultServiceKey = 'good'), undefined) })
    const r = await f.run(['keys', action, '17', ...extra])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(f.readProfile().defaultServiceKey, 'good')
    await f.rpc(GOOD)
  })
}
