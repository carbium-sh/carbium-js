import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPackageDefinition, Server, ServerCredentials, type ServerDuplexStream } from '@grpc/grpc-js'
import { fromJSON } from '@grpc/proto-loader'
import geyser from '../../src/geyser.json' with { type: 'json' }

type Request = Record<string, any>
export type Call = ServerDuplexStream<Request, object>
export interface Seen { key: unknown; request: Request; cancelled: boolean; call: Call; at: number }
export type Step = (call: Call, request: Request) => void

/** A stand-in for Carbon Stream: a real gRPC server that speaks the public Yellowstone messages. Each Subscribe runs the next step of the script, the last one again and again. */
export async function streamDoor(script: Step[] = [], secret?: { key: string; cert: string }) {
  const seen: Seen[] = []
  const door = { port: 0, target: '', seen, script, floor: '100', replayInfos: 0, close: (): void => server.forceShutdown() }
  const server = new Server({ 'grpc.max_send_message_length': -1 })
  const { Geyser } = (loadPackageDefinition(fromJSON(geyser as never, { longs: String })) as any).geyser
  server.addService(Geyser.service, {
    Subscribe(call: Call) {
      call.once('data', (request: Request) => {
        const s: Seen = { key: call.metadata.get('x-token')[0], request, cancelled: false, call, at: performance.now() }
        seen.push(s)
        call.on('cancelled', () => (s.cancelled = true))
        door.script[Math.min(seen.length, door.script.length) - 1]?.(call, request)
      })
    },
    SubscribeReplayInfo: (_: unknown, done: (e: null, a: object) => void) => (door.replayInfos++, done(null, { firstAvailable: door.floor })),
  })
  const as = secret ? ServerCredentials.createSsl(null, [{ private_key: Buffer.from(secret.key), cert_chain: Buffer.from(secret.cert) }]) : ServerCredentials.createInsecure()
  door.port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', as, (e, p) => (e ? reject(e) : resolve(p))))
  door.target = `${secret ? 'localhost' : '127.0.0.1'}:${door.port}`
  return door
}
export type StreamDoor = Awaited<ReturnType<typeof streamDoor>>

export const refuse = (code: number, details: string) => (call: Call): void => void call.emit('error', { code, details })
/** As the service sends it: a field that is 0, like the status of a processed slot, is left off the wire. */
export const slot = (n: number): object => ({ filters: ['s'], slot: { slot: String(n) } })
export const account = (bytes: number): object => ({ filters: ['mine'], account: { slot: '1', account: { pubkey: Buffer.alloc(32, 1), lamports: '18446744073709551615', data: Buffer.alloc(bytes, 7) } } })

/** A throwaway certificate for one host name, made on the spot so that no key file stands in the repo. */
export function certificate(folder: string, host: string): { key: string; cert: string; file: string } {
  const at = (kind: string): string => join(folder, `${host}-${kind}`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', at('key'), '-out', at('cert')], { stdio: 'pipe' })
  return { key: readFileSync(at('key'), 'utf8'), cert: readFileSync(at('cert'), 'utf8'), file: at('cert') }
}
