import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { after, before, beforeEach, test } from 'node:test'
import { LiveView, type Refusal } from '../src/service.ts'
import { fake, SERVICE, type Fake } from './helpers/fake.ts'

let door: Fake
const real = https.request
before(async () => {
  door = await fake()
  // The view dials wss://services.carbium.sh: the ws package opens that through https.request, sent to the local door here.
  https.request = ((o: http.RequestOptions) => http.request({ ...o, host: '127.0.0.1', port: door.port, createConnection: undefined })) as typeof https.request
})
beforeEach(() => {
  door.sockets.length = 0
  door.subscribes(undefined)
})
after(() => {
  https.request = real
  door.close()
})
const until = async (what: string, look: () => boolean, ms = 20_000): Promise<void> => {
  for (const end = Date.now() + ms; !look(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`waited for ${what}`)
}
const open = (method: LiveView['method'] = 'slotSubscribe', params?: unknown): { view: LiveView; refusals: Refusal[] } => {
  const refusals: Refusal[] = []
  return { view: new LiveView(method, params, SERVICE, () => undefined, (r) => refusals.push(r)), refusals }
}

test('the byte cap ends the transfer, not only the count', async () => {
  const { view } = open()
  await until('the subscribe', () => door.sockets.length === 1)
  const socket = door.sockets[0]!
  const frame = `"${'x'.repeat(1024 * 1024)}"`
  for (let i = 0; i < 40; i++) socket.push(frame)
  await until('the close', () => socket.closed)
  const mib = socket.sent / 1048576
  assert.match(view.ended!, /5 MiB/)
  assert.ok(mib < 20, `${mib.toFixed(1)} of 40 MiB left the server`)
})

test('a stopped view still says goodbye with a clean close', async () => {
  const { view } = open()
  await until('the subscribe', () => door.sockets.length === 1)
  view.stop()
  await until('the close', () => door.sockets[0]!.closed)
  assert.equal(door.sockets[0]!.code, 1000)
})

test('a connection that keeps dropping ends with one line, and each start is counted', async () => {
  door.subscribes('drop')
  const { view, refusals } = open('programSubscribe', ['x'])
  await until('the end', () => view.ended !== undefined)
  assert.equal(door.sockets.length, 5)
  assert.equal(view.credits, 50 + Math.ceil((view.bytes / 1048576) * 20))
  assert.equal(refusals.length, 1)
  assert.match(refusals[0]!.text, /^programSubscribe: the connection was lost 5 times/)
})

test('a refused subscribe costs nothing and names its next step', async () => {
  door.subscribes('{"code":-32002,"message":"credits exhausted","data":{"reason":"CREDITS_EXHAUSTED","retryable":false}}')
  const { view, refusals } = open('blockSubscribe', ['all'])
  await until('the refusal', () => refusals.length === 1)
  assert.deepEqual(refusals[0]!.actions, ['plans'])
  assert.equal(view.credits, Math.ceil((view.bytes / 1048576) * 20))
})

test('a message between lost connections starts their count again', async () => {
  door.subscribes('drop')
  const { view, refusals } = open()
  await until('two losses', () => door.sockets.length === 2)
  door.subscribes(undefined)
  await until('a connection that holds', () => door.sockets.length === 3)
  door.sockets[2]!.push('{"slot":1}')
  await until('the message', () => view.messages === 1)
  door.subscribes('drop')
  door.sockets[2]!.drop()
  await until('the end', () => view.ended !== undefined, 60_000)
  assert.equal(door.sockets.length, 7)
  assert.equal(refusals.length, 1)
})

test('signatureSubscribe ends by itself with its one answer', async () => {
  const { view, refusals } = open('signatureSubscribe', ['5'])
  await until('the subscribe', () => door.sockets.length === 1)
  door.sockets[0]!.push('{"value":{"err":null}}')
  await until('the close', () => door.sockets[0]!.closed)
  assert.equal(view.ended, 'done: this one ends by itself')
  assert.equal(view.messages, 1)
  assert.deepEqual(refusals, [])
})
