// The view against a real gRPC server on 127.0.0.1. The waits are the ones users have, so the tests run side by side.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { credentials, status, type ChannelCredentials } from '@grpc/grpc-js'
import { liveText } from '../src/render.ts'
import type { Refusal } from '../src/service.ts'
import { readable, StreamView, streamRefusal } from '../src/stream.ts'
import { account, certificate, refuse, slot, streamDoor, type Step, type StreamDoor } from './helpers/stream-door.ts'

const KEY = 'c_serv_' + 'PLANTEDstream000000000'
const SLOTS = { slots: { s: {} } }
const PORT = /^services\.carbium\.sh:9443 could not be reached\. It needs port 9443 and HTTP\/2/
const ping: Step = (call) => void call.write({ ping: {} })
const gap = refuse(status.OUT_OF_RANGE, 'gap: re-seed required')
const both = (...steps: Step[]): Step => (call, request) => steps.forEach((step) => step(call, request))
/** After this many ms, so that what was written before is on its way. */
const later = (ms: number, step: Step): Step => (call, request) => void setTimeout(() => step(call, request), ms)

async function door(t: TestContext, ...script: Step[]): Promise<StreamDoor> {
  const made = await streamDoor(script)
  t.after(made.close)
  return made
}
interface Watch { v: StreamView; refusals: Refusal[]; drawn: string[]; when: (what: string, is: () => boolean, ms?: number) => Promise<void> }
function view(t: TestContext, target: string, params: object = SLOTS, silentMs?: number, channel: ChannelCredentials = credentials.createInsecure()): Watch {
  const refusals: Refusal[] = [], drawn: string[] = []
  const v: StreamView = new StreamView(params, KEY, () => void drawn.push(liveText(v)), (r) => refusals.push(r), silentMs, target, channel)
  t.after(() => v.stop())
  const when = async (what: string, is: () => boolean, ms = 60_000): Promise<void> => {
    for (const end = Date.now() + ms; !is(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error(`waited for ${what}; state ${v.state}, ended ${v.ended}`)
  }
  return { v, refusals, drawn, when }
}
const ended = (w: Watch, ms?: number): Promise<void> => w.when('the end', () => w.v.ended !== undefined, ms)

/** One view in a process of its own, running this code on each change, until nothing keeps that process: what it printed. */
async function alone(target: string, onChange: string, env: Record<string, string> = {}): Promise<string> {
  const code = `import { credentials } from '@grpc/grpc-js'
import { StreamView } from './src/stream.ts'
const v = new StreamView({ slots: { s: {} } }, process.env.PLANTED, () => { ${onChange} }, console.error, undefined, '${target}', credentials.createInsecure())`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, PLANTED: KEY, ...env } })
  let printed = ''
  for (const out of [child.stdout, child.stderr]) out.on('data', (data) => (printed += data))
  await new Promise((r) => child.once('close', r))
  return printed
}

describe('Carbon Stream', { concurrency: true, timeout: 120_000 }, () => {
  test('updates arrive with the key as x-token, and stop() cancels the call on the server', async (t) => {
    const { target, seen } = await door(t, (call) => { call.write({ ping: {} }); for (const n of [101, 102]) call.write(slot(n)) })
    const { v, when } = view(t, target)
    await when('two updates', () => v.messages === 2)
    assert.deepEqual(v.latest, [{ filters: ['s'], slot: { slot: '102', status: 0 } }, { filters: ['s'], slot: { slot: '101', status: 0 } }])
    assert.ok(v.bytes > 10 && v.state === 'open' && v.credits === 1)
    v.stop()
    await when('the cancel', () => seen[0]!.cancelled, 1000)
    assert.equal(seen[0]!.key, KEY)
    assert.equal(v.ended, 'stopped')
  })

  test('the filters go out as written: a commitment by name, and 64-bit numbers whole', async (t) => {
    const { target, seen } = await door(t)
    const { when } = view(t, target, { accounts: { mine: { account: ['a'], filters: [{ lamports: { gt: '18446744073709551615' } }, { datasize: 165 }] } }, commitment: 'confirmed' })
    await when('the subscribe', () => seen.length === 1)
    const { commitment, accounts } = seen[0]!.request
    assert.equal(commitment, 1)
    assert.deepEqual(accounts.mine.account, ['a'])
    assert.deepEqual(accounts.mine.filters.map((f: { lamports?: { gt: string }; datasize?: string }) => f.lamports?.gt ?? f.datasize), ['18446744073709551615', '165'])
  })

  test('a dropped stream comes back from the last slot and goes on', async (t) => {
    const { target, seen } = await door(t, both((call) => void call.write(slot(150)), later(50, refuse(status.UNAVAILABLE, 'going away'))), (call) => void call.write(slot(151)))
    const { v, when } = view(t, target)
    await when('the second update', () => v.messages === 2)
    assert.deepEqual(seen.map((s) => s.request['fromSlot']), [undefined, '150'])
    assert.equal(v.ended, undefined)
  })

  test('losses before a steady connection no longer count', async (t) => {
    const drop = both((call) => void call.write(slot(150)), later(50, refuse(status.UNAVAILABLE, 'going away')))
    const steady: Step = (call, request) => { const timer = setInterval(() => call.write({ ping: {} }), 1000); later(10_500, (c) => (clearInterval(timer), refuse(status.UNAVAILABLE, 'going away')(c)))(call, request) }
    const { target, seen } = await door(t, drop, drop, drop, drop, steady, (call) => void call.write(slot(151)))
    const { v, when } = view(t, target)
    await when('the update after the fifth loss', () => v.messages === 5 || v.ended !== undefined)
    assert.equal(v.ended, undefined)
    assert.equal(seen.length, 6)
  })

  test('a service that goes away for good after an update is not told as a closed port', async (t) => {
    const made = await door(t, both((call) => void call.write(slot(150)), later(50, () => made.close())))
    const w = view(t, made.target)
    await ended(w)
    assert.equal(w.v.messages, 1)
    assert.match(w.v.ended!, /^Carbon Stream: /)
    assert.equal(w.refusals.length, 1)
  })

  test('each final refusal ends the view with one line and its next step, asked once', async (t) => {
    for (const [code, said, text, actions] of [
      [status.PERMISSION_DENIED, 'streaming is not included in this tier; upgrade the plan', /^Carbon Stream is not in the Free plan\. It starts with DEV\.$/, ['plans']],
      [status.PERMISSION_DENIED, 'heavy streams are not included in this plan; upgrade to BUSINESS', /^This filter is a heavy one: .* It needs the BUSINESS plan; a list of accounts runs on DEV\.$/, ['plans']],
      [status.PERMISSION_DENIED, 'filter not in v1 coverage; request provisioning', /does not carry this program/, []],
      [status.UNAUTHENTICATED, 'unknown api key', /^Carbon Stream refused the key \(unknown api key\)\.$/, ['keys']],
      [status.UNAUTHENTICATED, 'api key is not enabled for grpc', /^This key has no grpc scope/, ['service-keys', 'keys']],
      [status.UNAUTHENTICATED, 'api key suspended: the plan term ended; renew on the dashboard', /^The term of this plan has ended/, ['plans']],
      [status.PERMISSION_DENIED, "client ip address is not on this api key's allowlist; add it on the dashboard or with PATCH /v1/keys/{id}/allowlist", /only from the IP addresses on its list/, ['service-keys']],
      [status.RESOURCE_EXHAUSTED, 'credits exhausted', /^The credits of this account are used up/, ['plans']],
      [status.PERMISSION_DENIED, 'from_slot replay is available only at processed commitment', /^Carbon Stream: from_slot replay is available only at processed commitment$/, []],
    ] as const) {
      const { target, seen } = await door(t, refuse(code, said))
      const w = view(t, target)
      await ended(w)
      assert.match(w.v.ended!, text)
      assert.deepEqual(w.refusals, [{ text: w.v.ended, actions }])
      assert.doesNotMatch(w.v.ended!, /\n|PLANTED/)
      assert.equal(seen.length, 1, said)
      assert.equal(w.v.credits, 0)
    }
  })

  test('the view stops by itself at 1,000 messages, and the server sees the call end', async (t) => {
    const { target, seen } = await door(t, (call) => { for (let n = 0; n < 1500; n++) call.write(slot(200 + n)) })
    const w = view(t, target)
    await ended(w)
    assert.equal(w.v.ended, 'stopped at 1,000 messages')
    assert.equal(w.v.latest.length, 100)
    await w.when('the cancel', () => seen[0]!.cancelled, 1000)
    assert.equal(w.v.messages, 1000)
  })

  test('the byte cap ends the transfer, not only the count', async (t) => {
    let written = 0
    const { target, seen } = await door(t, async (call) => {
      for (; written < 40 && !call.cancelled; written++) if (!call.write(account(1024 * 1024))) await new Promise<void>((r) => { call.once('drain', r); call.once('cancelled', r) })
    })
    const w = view(t, target, { accounts: { mine: { account: ['x'] } } })
    await ended(w)
    assert.equal(w.v.ended, 'stopped at 5 MiB received')
    assert.ok(w.v.credits >= 101 && w.v.credits < 125, `${w.v.credits} credits`)
    await w.when('the cancel', () => seen[0]!.cancelled, 1000)
    assert.ok(written < 20, `${written} of 40 MiB written`)
  })

  test('a filter the SDK refuses is refused before anything is sent', async (t) => {
    const { target, seen } = await door(t)
    const w = view(t, target, { transactions: { t: {} } })
    await ended(w)
    assert.match(w.v.ended!, /bare transaction filter/)
    assert.equal(w.refusals.length, 1)
    assert.equal(seen.length, 0)
  })

  // each start is charged, so a stream that ends the same way every time must neither rush nor go on for ever
  // The SDK's own waits: the second start goes at once, then 2 s doubling, and 2 s again after a stream that delivered an update.
  for (const [name, step, waits] of [['a gap', gap, [2, 4, 8]], ['a ping, then a gap', both(ping, later(30, gap)), [2, 4, 8]], ['an update, then a gap', both((call) => void call.write(slot(150)), later(30, gap)), [2, 2, 2]]] as const) {
    test(`${name} on every subscribe: a second at once, then ${waits.join(', ')} seconds apart, five in all, and one reason`, async (t) => {
      const { target, seen } = await door(t, step)
      const w = view(t, target)
      await ended(w, 25_000)
      assert.equal(seen.length, 5)
      for (const [i, wait] of waits.entries()) assert.ok(seen[i + 2]!.at - seen[i + 1]!.at > wait * 1000 - 100, `${Math.round(seen[i + 2]!.at - seen[i + 1]!.at)} ms before start ${i + 3}`)
      assert.deepEqual(w.refusals.map((r) => r.text), ['Carbon Stream: gap: re-seed required'])
    })
  }

  test('Stop during the wait after a gap: no other subscribe, and nothing is left running', async (t) => {
    const { target, seen } = await door(t, gap)
    const out = await alone(target, `if (v.state === 'reconnecting' && v.ended === undefined) {
      const from = performance.now()
      process.on('exit', () => console.log(\`left after \${Math.round(performance.now() - from)} ms\`))
      setTimeout(() => v.stop(), 50)
    }`)
    assert.ok(Number(/left after (\d+) ms/.exec(out)?.[1]) < 1000, out)
    assert.equal(seen.length, 2, 'the second goes at once, the third would have waited')
  })

  test('a refusal that may pass is tried five times, then its own sentence is the reason, not the port', async (t) => {
    await Promise.all([[status.RESOURCE_EXHAUSTED, 'max subscription limit exceeded'], [status.UNAVAILABLE, 'warm start: filling']].map(async ([code, said]) => {
      const { target, seen } = await door(t, refuse(code as status, said as string))
      const w = view(t, target)
      await ended(w)
      assert.equal(seen.length, 5)
      assert.deepEqual(w.refusals, [{ text: `Carbon Stream: ${said}`, actions: [] }])
    }))
  })

  test('a port that nothing answers on names the port and HTTP/2', async (t) => {
    const w = view(t, '127.0.0.1:1') // never a port just given back: a test beside this one may be handed it
    await ended(w)
    assert.match(w.v.ended!, PORT)
    assert.equal(w.refusals.length, 1)
    assert.equal(w.v.credits, 0)
  })

  test('a port that accepts and never answers is never shown as live, and ends the view', async (t) => {
    const open: Socket[] = []
    const mute = createServer((socket) => void open.push(socket.on('error', () => undefined)))
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r))
    t.after(() => { for (const socket of open) socket.destroy(); mute.close() })
    const w = view(t, `127.0.0.1:${(mute.address() as AddressInfo).port}`, SLOTS, 600)
    await ended(w, 5000)
    assert.match(w.v.ended!, PORT)
    assert.ok(open.length, 'the port was reached')
    assert.doesNotMatch(w.drawn.join(), /carbonStream: live/)
  })

  test('a link that freezes after an update ends the view', async (t) => {
    const { target, seen } = await door(t, (call) => void call.write(slot(150)))
    const w = view(t, target, SLOTS, 3000) // long enough for the update to come first on a busy machine
    await ended(w, 20_000)
    assert.equal(w.v.messages, 1)
    assert.match(w.v.ended!, /^Carbon Stream sent nothing for a while/)
    assert.equal(w.refusals.length, 1)
    await w.when('the cancel', () => seen[0]!.cancelled, 1000)
  })

  test('a quiet account is shown as live once a ping came', async (t) => {
    const { target } = await door(t, ping)
    const w = view(t, target)
    await w.when('the live text', () => /carbonStream: live\n.*\b0 messages/.test(w.drawn.at(-1) ?? ''), 5000)
  })

  test('a quiet stream lives through a restart of the service', async (t) => {
    const filling = refuse(status.UNAVAILABLE, 'warm start: filling')
    const pings: Step = (call) => { const timer = setInterval(() => call.write({ ping: {} }), 100); call.on('cancelled', () => clearInterval(timer)); call.on('error', () => clearInterval(timer)) }
    const { target, seen } = await door(t, both(pings, later(400, refuse(status.UNAVAILABLE, 'server shutting down, reconnect'))), filling, filling, filling, pings)
    const w = view(t, target, SLOTS, 3000)
    await w.when('the healthy call', () => seen.length === 5)
    await w.when('the live text', () => w.drawn.at(-1)!.startsWith('// carbonStream: live'), 3000)
    await new Promise((r) => setTimeout(r, 5000)) // longer than the silence that ends it: the pings keep it
    assert.equal(w.v.ended, undefined)
    assert.ok(w.drawn.some((text) => text.startsWith('// carbonStream: reconnecting')))
  })

  test('credits: 10 for each heavy start that sent data, and 1 for each question about the replay', async (t) => {
    const drops = both((call) => void call.write(slot(150)), later(50, refuse(status.UNAVAILABLE, 'going away')))
    const made = await door(t, drops, drops, () => undefined)
    const { v, when } = view(t, made.target, { blocksMeta: { b: {} } })
    await when('the third subscribe', () => made.seen.length === 3)
    assert.equal(made.replayInfos, 2)
    assert.equal(v.credits, 22)
  })

  test('credits: a connection that brings only pings costs nothing, and its pings are not billed', async (t) => {
    const pings: Step = (call) => { for (let i = 0; i < 6; i++) call.write({ filters: ['x'.repeat(10_000)], ping: {} }) }
    const quiet = await door(t, pings)
    const a = view(t, quiet.target)
    await a.when('60 KB of pings', () => a.v.bytes > 60_000)
    assert.equal(a.v.credits, 0)
    assert.match(liveText(a.v), /0 messages, 60,\d{3} bytes received, about 0 credits/)

    const second = await door(t, both((call) => void call.write(slot(150)), later(50, refuse(status.UNAVAILABLE, 'going away'))), pings)
    const b = view(t, second.target)
    await b.when('60 KB of pings after an update', () => b.v.bytes > 60_000)
    assert.equal(b.v.credits, 2, 'one start and one question about the replay')
  })

  test('a request that names fromSlot never goes live without its replay', async (t) => {
    const first = await door(t, gap, (call) => void call.write(slot(200)))
    const a = view(t, first.target, { ...SLOTS, fromSlot: '50' })
    await ended(a)
    assert.match(a.v.ended!, /^Carbon Stream cannot replay from slot 50/)
    assert.equal(a.v.credits, 1, 'a start that met a gap is charged')
    assert.equal(a.refusals.length, 1)

    // a refusal that passes, and by then the slot is gone
    const second = await door(t, refuse(status.UNAVAILABLE, 'warm start: filling'), (call) => void call.write(slot(200)))
    const b = view(t, second.target, { ...SLOTS, fromSlot: '50' })
    await b.when('an end or an update', () => b.v.ended !== undefined || b.v.messages > 0)
    assert.match(b.v.ended ?? 'live', /^Carbon Stream cannot replay from slot 50/)
    assert.deepEqual(second.seen.map((s) => s.request['fromSlot']), ['50'])
  })

  test('the key is not sent to a server whose certificate is not trusted, or is for another name', async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'carbium-tls-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const own = certificate(folder, 'localhost'), other = certificate(folder, 'example.com')
    for (const [name, secret, channel, calls] of [
      ['not trusted', own, credentials.createSsl(), 0],
      ['another name', other, credentials.createSsl(Buffer.from(other.cert)), 0],
      ['trusted', own, credentials.createSsl(Buffer.from(own.cert)), 1],
    ] as const) {
      const made = await streamDoor([ping], secret)
      t.after(made.close)
      const { v, when } = view(t, made.target, SLOTS, undefined, channel)
      await when(name, () => v.state !== 'connecting')
      assert.equal(made.seen.length, calls, name)
    }
  })

  test('the logs grpc-js can be told to write never hold the key', async (t) => {
    const { target, seen } = await door(t, (call) => void call.write(slot(150)))
    const log = await alone(target, 'if (v.messages) v.stop()', { GRPC_TRACE: 'all', GRPC_VERBOSITY: 'DEBUG' })
    assert.equal(seen[0]?.key, KEY)
    assert.match(log, /\| subchannel/)
    assert.ok(!log.includes('PLANTED'), 'the key is in the log')
  })

  test('bytes read as people write them: base58 for keys and signatures, base64 for data of any length, 64-bit numbers exact', () => {
    const raw = Buffer.alloc(32, 1), base64 = raw.toString('base64')
    assert.deepEqual(readable({ pubkey: raw, data: raw, err: { err: raw }, instructions: [{ accounts: raw, data: Buffer.alloc(64) }], accountKeys: [raw], addressTableLookups: [{ accountKey: raw, writableIndexes: raw, readonlyIndexes: raw }] }),
      { pubkey: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', data: base64, err: { err: base64 }, instructions: [{ accounts: base64, data: Buffer.alloc(64).toString('base64') }], accountKeys: ['4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'], addressTableLookups: [{ accountKey: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', writableIndexes: base64, readonlyIndexes: base64 }] })
    assert.deepEqual(readable({ k: new Uint8Array(32), d: Uint8Array.from([1, 2, 3]), n: '18446744073709551615', gone: null, list: [{ s: Buffer.alloc(64, 255) }] }),
      { k: '1'.repeat(32), d: 'AQID', n: '18446744073709551615', list: [{ s: '67rpwLCuS5DGA8KGZXKsVQ7dnPb9goRLoKfgGbLfQg9WoLUgNY77E2jT11fem3coV9nAkguBACzrU1iyZM4B8roQ' }] })
    assert.equal(streamRefusal(new Error('a\nb')).text, 'Carbon Stream: a b')
  })
})
