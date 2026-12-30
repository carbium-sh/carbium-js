// A gRPC server on loopback for the quote tests: HTTP/2 in clear text, one message a call, every end of a call by hand.
import { createServer, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Session } from 'node:http2'
import type { AddressInfo } from 'node:net'

export interface GrpcSeen {
  path: string
  headers: IncomingHttpHeaders
  /** The request message, without its 5 byte frame head. */
  message: Uint8Array
  /** Which connection it came on, from 1. */
  connection: number
}

export type GrpcReply =
  | { message: Uint8Array; metadata?: Record<string, string> }
  /** A refusal; details is the grpc-status-details-bin trailer, base64. Its trailers come alone or, with late, after a head. */
  | { status: number; text?: string; details?: string; metadata?: Record<string, string>; late?: boolean }
  /** The stream ends with this HTTP/2 error code. */
  | { reset: number }
  | 'cut'
  | 'hang'

export class GrpcServer {
  readonly seen: GrpcSeen[] = []
  /** Calls whose stream the client closed before an answer. */
  cancelled = 0
  /** HTTP/2 pings the client sent. */
  pings = 0
  readonly #server: Http2Server
  readonly #sessions = new Set<ServerHttp2Session>()
  readonly #reply: (call: GrpcSeen) => GrpcReply | Promise<GrpcReply>

  /** streams: how many calls at once a connection may hold. */
  constructor(reply: (call: GrpcSeen) => GrpcReply | Promise<GrpcReply>, streams = 100) {
    this.#reply = reply
    this.#server = createServer({ settings: { maxConcurrentStreams: streams } })
    let connections = 0
    this.#server.on('session', (session) => {
      const connection = ++connections
      this.#sessions.add(session)
      session.on('error', () => undefined).on('close', () => this.#sessions.delete(session)).on('ping', () => this.pings++)
      session.on('stream', (stream, headers) => {
        const chunks: Buffer[] = []
        stream.on('error', () => undefined)
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', async () => {
          const call: GrpcSeen = { path: headers[':path'] ?? '', headers, message: new Uint8Array(Buffer.concat(chunks).subarray(5)), connection }
          this.seen.push(call)
          const r = await this.#reply(call)
          const head = { ':status': 200, 'content-type': 'application/grpc+proto' }
          if (r === 'hang') return void stream.on('close', () => this.cancelled++)
          if (r === 'cut') return session.destroy()
          if ('reset' in r) return stream.close(r.reset)
          if ('status' in r) {
            const trailers = { 'grpc-status': String(r.status), 'grpc-message': encodeURIComponent(r.text ?? ''), ...(r.details ? { 'grpc-status-details-bin': r.details } : {}), ...r.metadata }
            if (!r.late) return stream.respond({ ...head, ...trailers }, { endStream: true })
            stream.respond(head, { waitForTrailers: true })
            stream.on('wantTrailers', () => stream.sendTrailers(trailers))
            return void stream.end()
          }
          const frame = Buffer.alloc(5)
          frame.writeUInt32BE(r.message.length, 1)
          stream.respond({ ...head, ...r.metadata }, { waitForTrailers: true })
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
          stream.end(Buffer.concat([frame, r.message]))
        })
      })
    })
  }

  async start(port = 0): Promise<string> {
    await new Promise<void>((r) => this.#server.listen(port, '127.0.0.1', r))
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    for (const s of this.#sessions) s.destroy()
    await new Promise<void>((r) => this.#server.close(() => r()))
  }
}
