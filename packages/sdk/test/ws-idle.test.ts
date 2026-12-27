// A socket gives its connection back when its last subscription is gone, whichever way it went, and only then.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { CarbiumSocket, type CarbiumError, type WebSocketConstructor } from '../dist/index.mjs'
import { fakeServer, KEY, runtimes, until, type Fake } from './helpers/socket.ts'

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const DONE = { method: 'signatureNotification', result: { context: { slot: 2 }, value: { err: null } } }
const REFUSED = { code: -32602, message: 'invalid pubkey' }
const SIG = '5'.repeat(64), ADDRESS = '11111111111111111111111111111111'
/** Runs a test on both runtimes, with a server, a socket on it, and the states and reseeds it tells. */
function onBoth(name: string, opts: Parameters<typeof fakeServer>[0], run: (f: Fake, socket: CarbiumSocket, states: string[], reseeds: unknown[], extra: object) => Promise<void>): void {
  for (const [runtime, extra] of runtimes) {
    test(`${name} (${runtime})`, async (t) => {
      const f = await fakeServer(opts)
      t.after(() => f.stop())
      const states: string[] = [], reseeds: unknown[] = []
      const socket = new CarbiumSocket({ apiKey: KEY, url: f.url, random: () => 0, onState: (s, i) => states.push(i ? `${s} ${i.code}` : s), onReseed: (i) => reseeds.push(i), ...extra })
      t.after(() => socket.close())
      await run(f, socket, states, reseeds, extra)
    })
  }
}
const CLOSED = ['connecting', 'open', 'idle 1000']

onBoth('the one message of the last subscription: the socket gives its connection back', { ackWith: () => DONE }, async (f, socket, states) => {
  const sub = socket.signatureSubscribe(SIG, () => undefined)
  await sub.ready
  await sub.unsubscribe()
  await until(() => f.live() === 0, 2000)
  assert.deepEqual([states, f.connections, socket.size], [CLOSED, 1, 0])
})

onBoth('a refusal of the last subscription: the socket gives its connection back', { errorFor: () => REFUSED }, async (f, socket, states) => {
  await assert.rejects(socket.accountSubscribe('x', () => undefined).ready)
  await until(() => f.live() === 0 && states.length === 3, 2000)
  assert.deepEqual([states, f.connections], [CLOSED, 1])
})

onBoth('an unsubscribe while the socket connects: it closes once it is open', { openDelayMs: 100 }, async (f, socket, states) => {
  const sub = socket.slotSubscribe(() => undefined)
  assert.equal(socket.state, 'connecting')
  await sub.unsubscribe()
  await until(() => f.connections === 1 && f.live() === 0, 2000)
  assert.deepEqual([states, f.received], [CLOSED, []])
})

onBoth('an unsubscribe in backoff: no new connection is made, and a stream gap is still told to the next one', {}, async (f, socket, states, reseeds) => {
  const sub = socket.slotSubscribe(() => undefined)
  await sub.ready
  f.closeAll(1012, 'stream_gap_reseed_required')
  await until(() => socket.state === 'backoff')
  await sub.unsubscribe()
  await until(() => socket.state === 'idle', 2000)
  await pause(100)
  assert.deepEqual([states, f.connections, reseeds], [['connecting', 'open', 'backoff 1012', 'idle'], 1, []])
  await socket.slotSubscribe(() => undefined).ready
  await until(() => reseeds.length > 0, 1000)
  assert.deepEqual(reseeds, [{ code: 1012, reason: 'stream_gap_reseed_required', gap: true }])
})

onBoth('the last subscription ends beside a live one: the socket stays open and keeps delivering', { ackWith: (_, m) => (m === 'signatureSubscribe' ? DONE : undefined), errorFor: (m) => (m === 'accountSubscribe' ? REFUSED : undefined) }, async (f, socket, states) => {
  const slots: unknown[] = []
  const id = await socket.slotSubscribe((n) => slots.push(n)).ready
  await socket.signatureSubscribe(SIG, () => undefined).ready
  await assert.rejects(socket.accountSubscribe('x', () => undefined).ready)
  await socket.rootSubscribe(() => undefined).unsubscribe()
  await pause(800)
  f.notify(id, 'slotNotification', { slot: 9, parent: 8, root: 7 })
  await until(() => slots.length === 1, 1000)
  assert.deepEqual([states, f.live()], [['connecting', 'open'], 1])
})

onBoth('signatures watched one after another share a connection: from the callback, after an await, after a little work', { ackWith: () => DONE }, async (f, socket, states, reseeds) => {
  await new Promise<void>((done) => { socket.signatureSubscribe(SIG, () => { socket.signatureSubscribe(SIG, () => done()) }) })
  await new Promise((told) => { socket.signatureSubscribe(SIG, told) })
  await pause(300)
  await new Promise((told) => { socket.signatureSubscribe(SIG, told) })
  assert.deepEqual([states, f.connections], [['connecting', 'open'], 1])
  // Past the wait each watch opens the socket again; nothing was subscribed meanwhile, so there is nothing to re-read.
  await until(() => socket.state === 'idle', 2000)
  await new Promise((told) => { socket.signatureSubscribe(SIG, told) })
  await pause(50)
  assert.deepEqual([states, f.connections, reseeds], [[...CLOSED, 'connecting', 'open'], 2, []])
})

onBoth('a subscribe right behind the last unsubscribe opens a new connection with no backoff, and tells onReseed', {}, async (f, socket, states, reseeds) => {
  const sub = socket.slotSubscribe(() => undefined)
  await sub.ready
  await sub.unsubscribe()
  await socket.slotSubscribe(() => undefined).ready
  await until(() => reseeds.length === 1, 1000)
  assert.deepEqual([states, f.connections], [[...CLOSED, 'connecting', 'open'], 2])
})

onBoth('a wait that a new subscription ended does not come back while that one is being unsubscribed', { unsubscribeDelayMs: 400, ackWith: (_, m) => (m === 'signatureSubscribe' ? DONE : undefined) }, async (f, socket, states, reseeds) => {
  await new Promise((told) => { socket.signatureSubscribe(SIG, told) })
  const sub = socket.slotSubscribe(() => undefined)
  await sub.ready
  await pause(300)
  await sub.unsubscribe() // answered after the wait would have ended
  await socket.slotSubscribe(() => undefined).ready
  await until(() => reseeds.length === 1, 1000)
  assert.deepEqual([states, f.connections], [[...CLOSED, 'connecting', 'open'], 2])
})

onBoth('an unsubscribe the server never answers returns, and the connection is given back', { unsubscribeDelayMs: 60_000 }, async (f, socket, states, reseeds) => {
  const sub = socket.slotSubscribe(() => undefined)
  await sub.ready
  await Promise.race([sub.unsubscribe(), pause(2000).then(() => assert.fail('still waiting for the answer'))])
  await until(() => f.live() === 0, 1000)
  assert.deepEqual(states, CLOSED)
  await socket.slotSubscribe(() => undefined).ready
  await until(() => reseeds.length === 1, 1000)
})

onBoth('close() from onState in backoff: no connection follows, and closed stays the last state', {}, async (f, socket, states, _reseeds, extra) => {
  const other = new CarbiumSocket({ apiKey: KEY, url: f.url, random: () => 0, onState: (s) => { states.push(s); if (s === 'backoff') other.close() }, ...extra })
  await other.slotSubscribe(() => undefined).ready
  f.closeAll(1012, 'service restart')
  await until(() => states.includes('closed'))
  await pause(500)
  assert.deepEqual([states, f.connections, socket.state], [['connecting', 'open', 'backoff', 'closed'], 1, 'idle'])
})

onBoth('twelve sockets, each unsubscribed as soon as it has what it wants, stay under a cap of five connections', { cap: 5 }, async (f, _socket, _states, _reseeds, extra) => {
  for (let i = 0; i < 12; i++) {
    const sub = new CarbiumSocket({ apiKey: KEY, url: f.url, ...extra }).slotSubscribe(() => undefined)
    await sub.ready
    await pause(20)
    await sub.unsubscribe()
  }
  assert.deepEqual([f.connections, f.refused], [12, 0])
})

/** A WebSocket without a network: it opens, answers each request, and never ends its close by itself. */
class Scripted extends EventTarget {
  static made: Scripted[] = []
  readyState = 0
  constructor() { super(); Scripted.made.push(this); setTimeout(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) }) }
  send(text: string): void { const { id, method } = JSON.parse(text) as { id: number; method: string }; if (this.readyState === 1) this.tell({ id, result: method.endsWith('Subscribe') ? 1 : true }) }
  tell(message: object): void { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))) }
  close(): void { this.readyState = 2 }
}

test('a close the server has begun decides, not an unsubscribe during it: its wait and its key refusal hold', async () => {
  for (const [code, reason, after] of [[1013, 'delivery_overload_retry', 'backoff 1013'], [1008, 'key_revoked', 'closed']] as const) {
    const made = (Scripted.made = []), states: string[] = [], fatal: CarbiumError[] = []
    const socket = new CarbiumSocket({ url: 'ws://127.0.0.1:1', WebSocket: Scripted as unknown as WebSocketConstructor, onState: (s, i) => { states.push(i ? `${s} ${i.code}` : s); if (s === 'open') Scripted.made[0]!.readyState = 2 }, onFatal: (e) => fatal.push(e) })
    const sub = socket.slotSubscribe(() => undefined)
    await until(() => socket.state === 'open')
    const ws = Scripted.made[0]!
    await sub.unsubscribe()
    socket.slotSubscribe(() => undefined)
    await pause(20)
    ws.dispatchEvent(Object.assign(new Event('close'), { code, reason }))
    assert.deepEqual([states, made.length, fatal.length], [['connecting', 'open', after], 1, code === 1008 ? 1 : 0])
    socket.close()
  }
})

test('an answered unsubscribe and a close() leave no wait behind that would hold the program', async (t) => {
  const waits = new Set<unknown>(), { setTimeout: set, clearTimeout: clear } = globalThis
  globalThis.setTimeout = ((run: () => void, ms?: number) => { const timer = set(run, ms); if (ms === 500) waits.add(timer); return timer }) as typeof setTimeout
  globalThis.clearTimeout = ((timer) => { waits.delete(timer); clear(timer) }) as typeof clearTimeout
  t.after(() => Object.assign(globalThis, { setTimeout: set, clearTimeout: clear }))
  const f = await fakeServer({ ackWith: (_, m) => (m === 'signatureSubscribe' ? DONE : undefined) })
  t.after(() => f.stop())
  const socket = new CarbiumSocket({ apiKey: KEY, url: f.url })
  const sub = socket.slotSubscribe(() => undefined)
  await sub.ready
  await sub.unsubscribe()
  assert.equal(waits.size, 0)
  await new Promise((told) => { socket.signatureSubscribe(SIG, told) })
  assert.equal(waits.size, 1)
  socket.close()
  assert.equal(waits.size, 0)
})

test('a connection that was let go changes nothing for the next one: its late message is dropped, its missing close holds nobody up', async () => {
  const made: Scripted[] = (Scripted.made = [])
  const socket = new CarbiumSocket({ url: 'ws://127.0.0.1:1', WebSocket: Scripted as unknown as WebSocketConstructor }), seen: unknown[] = []
  const first = socket.accountSubscribe(ADDRESS, () => undefined)
  await first.ready
  await first.unsubscribe()
  await socket.accountSubscribe(ADDRESS, (n) => seen.push(n)).ready
  const late = (result: string): object => ({ method: 'accountNotification', params: { subscription: 1, result } })
  made[0]!.tell(late('old'))
  made[1]!.tell(late('new'))
  await until(() => seen.length > 0, 1000)
  assert.deepEqual([seen, made.length], [['new'], 2])
  socket.close()
})

/** Programs that open a socket, end their last subscription each in its own way, and never call close(). */
const PROGRAMS: Record<string, [body: string, opts: Parameters<typeof fakeServer>[0]]> = {
  'waits for one signature': ['s.signatureSubscribe(SIG, () => {})', { ackWith: () => DONE }],
  'throws in the callback of its one message': ["process.on('uncaughtException', () => {}); s.signatureSubscribe(SIG, () => { throw new Error('mine') })", { ackWith: () => DONE }],
  'is refused its one subscription': ["s.accountSubscribe('x', () => {}).ready.catch(() => {})", { errorFor: () => REFUSED }],
  'unsubscribes while connecting': ['void s.slotSubscribe(() => {}).unsubscribe()', {}],
  'unsubscribes in a backoff of a minute': ["const sub = s.slotSubscribe(() => {}); o.onState = (x) => { if (x === 'backoff') void sub.unsubscribe() }", { refuse: { status: 429, headers: { 'retry-after': '60' } } }],
  'keeps one of two subscriptions in a backoff, and is told,': ["process.exitCode = 9; const sub = s.slotSubscribe(() => {}); s.signatureSubscribe(SIG, () => { process.exitCode = 0 }); o.onState = (x) => { if (x === 'backoff') void sub.unsubscribe() }", { refuse: { status: 429, headers: { 'retry-after': '1' } }, refuseFirst: 1, ackWith: () => DONE }],
  'subscribes again in a backoff nobody waited for, and is told,': ["process.exitCode = 9; const sub = s.slotSubscribe(() => {}); o.onState = async (x) => { if (x === 'backoff') { await sub.unsubscribe(); s.signatureSubscribe(SIG, () => { process.exitCode = 0 }) } }", { refuse: { status: 429, headers: { 'retry-after': '1' } }, refuseFirst: 1, ackWith: () => DONE }],
}
for (const [what, [body, opts]] of Object.entries(PROGRAMS)) {
  for (const [runtime, lib] of [['global WebSocket', ''], ['ws package', "import { WebSocket } from 'ws'; o.WebSocket = WebSocket; o.carrier = 'header'"]] as const) {
    test(`a program that ${what} ends by itself (${runtime})`, async (t) => {
      const f = await fakeServer(opts)
      t.after(() => f.stop())
      const o = `const o = { apiKey: '${KEY}', url: '${f.url}' }; const SIG = '${SIG}'`
      const program = spawn(process.execPath, ['--input-type=module', '-e', `import { CarbiumSocket } from './dist/index.mjs'; ${o}; ${lib}; const s = new CarbiumSocket(o); ${body}`], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'inherit', 'inherit'] })
      const code = await Promise.race([new Promise((r) => program.once('exit', r)), pause(8000).then(() => 'still running')])
      program.kill()
      assert.equal(code, 0)
      await until(() => f.live() === 0, 1000)
    })
  }
}
