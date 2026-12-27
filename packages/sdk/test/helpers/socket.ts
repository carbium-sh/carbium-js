// The fake csocket of the WebSocket tests, and the two runtimes they run on.
import { WebSocketServer, WebSocket as NodeWs } from 'ws'
import type { AddressInfo, Socket } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { WebSocketConstructor } from '../../dist/index.mjs'

export const KEY = 'c_serv_' + 'wskey00000000000000000'

export interface Fake {
  url: string
  received: Array<{ method: string; params?: unknown[] }>
  handshakes: IncomingMessage[]
  connections: number
  /** Handshakes refused at the cap. */
  refused: number
  /** Refuse this many of the next handshakes with 503. */
  refuseNext: number
  /** Connections open now. */
  live(): number
  closeAll(code: number, reason: string): void
  notify(serverId: number, method: string, result: unknown): void
  stop(): Promise<void>
}

export function fakeServer(opts: { refuse?: { status: number; headers?: Record<string, string>; body?: string }; refuseFirst?: number; ackDelayMs?: number; unsubscribeDelayMs?: number; ackWith?: (connection: number, method: string) => { method: string; result: unknown } | undefined; errorFor?: (method: string) => unknown; cap?: number; openDelayMs?: number } = {}): Promise<Fake> {
  return new Promise((resolve) => {
    let nextId = 100
    const sockets = new Set<NodeWs>()
    const fake: Fake = { url: '', received: [], handshakes: [], connections: 0, refused: 0, refuseNext: 0, live: () => sockets.size, closeAll: () => undefined, notify: () => undefined, stop: async () => undefined }
    const wss = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      handleProtocols: (protocols) => (protocols.has('carbium') ? 'carbium' : false),
      verifyClient: (info, cb) => {
        fake.handshakes.push(info.req)
        if (opts.refuse && (opts.refuseFirst === undefined || fake.handshakes.length <= opts.refuseFirst)) return cb(false, opts.refuse.status, opts.refuse.body ?? 'refused', opts.refuse.headers ?? {})
        if (fake.refuseNext > 0) return (fake.refuseNext--, cb(false, 503, 'refused'))
        if (sockets.size >= (opts.cap ?? Infinity)) return (fake.refused++, cb(false, 429, 'refused', { 'retry-after': '1' }))
        setTimeout(() => cb(true), opts.openDelayMs ?? 0)
      },
    })
    wss.on('connection', (ws) => {
      const connection = ++fake.connections
      sockets.add(ws)
      ws.on('close', () => sockets.delete(ws))
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: unknown[] }
        fake.received.push({ method: msg.method, ...(msg.params ? { params: msg.params } : {}) })
        const error = opts.errorFor?.(msg.method)
        const reply = error ? { jsonrpc: '2.0', id: msg.id, error } : msg.method.endsWith('Subscribe') ? { jsonrpc: '2.0', id: msg.id, result: nextId++ } : { jsonrpc: '2.0', id: msg.id, result: true }
        const note = msg.method.endsWith('Subscribe') ? opts.ackWith?.(connection, msg.method) : undefined
        setTimeout(() => {
          if (ws.readyState !== ws.OPEN) return
          const tcp = (ws as unknown as { _socket: Socket })._socket // corked, the ack and its notification leave in one write and reach the client in one read
          tcp.cork()
          ws.send(JSON.stringify(reply))
          if (note && !error) ws.send(JSON.stringify({ jsonrpc: '2.0', method: note.method, params: { subscription: reply.result, result: note.result } }))
          tcp.uncork()
        }, msg.method.endsWith('Subscribe') ? (opts.ackDelayMs ?? 0) : (opts.unsubscribeDelayMs ?? 0)).unref()
      })
    })
    fake.closeAll = (code, reason) => { for (const s of sockets) s.close(code, reason) }
    fake.notify = (serverId, method, result) => { for (const s of sockets) s.send(JSON.stringify({ jsonrpc: '2.0', method, params: { subscription: serverId, result } })) }
    fake.stop = () => new Promise<void>((r) => { for (const s of sockets) s.terminate(); wss.close(() => r()) })
    wss.on('listening', () => { fake.url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`; resolve(fake) })
  })
}

export const until = (cond: () => boolean, ms = 8000): Promise<void> => new Promise((res, rej) => {
  const t0 = Date.now()
  const tick = (): void => { if (cond()) res(); else if (Date.now() - t0 > ms) rej(new Error('timed out waiting')); else setTimeout(tick, 10) }
  tick()
})

export const runtimes = [['global WebSocket', {}], ['ws package', { WebSocket: NodeWs as unknown as WebSocketConstructor, carrier: 'header' as const }]] as const
