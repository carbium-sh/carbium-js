import { DAS_METHODS, RPC_METHODS } from '@carbium/mcp'
import { SUBSCRIPTIONS } from '@carbium/sdk'
import { STREAM_PARAMS } from './filters.ts'

/** Everything a request file can run. sendTransaction is left out by RPC_METHODS. */
export const OFFERED: readonly string[] = [...RPC_METHODS, ...DAS_METHODS, 'quote', 'swap', 'prices', 'health', ...SUBSCRIPTIONS, 'carbonStream']

type Json = Record<string, unknown>
interface Param { name: string; required?: boolean; schema: Json }
interface Method { name: string; tags: Array<{ name: string }>; paramStructure: string; params: Param[]; examples?: Array<{ params: Array<{ name: string; value: unknown }> }> }
export interface OpenRpc { methods: Method[]; components: { schemas: Record<string, Json> } }

const REF = '#/components/schemas/'
const LABEL: Record<string, string> = { rpc: 'Solana RPC', das: 'DAS', quote: 'Quote and router', websocket: 'Live over WebSocket', stream: 'Carbon Stream' }
/** Without it these three refuse a version 1 transaction. */
const VERSIONED = new Set(['getTransaction', 'getBlock', 'blockSubscribe'])

/** Not in the OpenRPC document: it is a gRPC call, and its name is this extension's own. */
const CARBON_STREAM: Method = {
  name: 'carbonStream',
  tags: [{ name: 'stream' }],
  paramStructure: 'by-name',
  params: Object.entries(STREAM_PARAMS.properties!).map(([name, schema]) => ({ name, schema })),
  examples: [{ params: [{ name: 'accounts', value: { mine: { account: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'] } } }] }],
}

/** The JSON schema of a request file, from the public OpenRPC document. */
export function requestSchema(spec: OpenRpc): Json {
  const definitions: Json = {}
  const local = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(local)
    if (typeof node !== 'object' || node === null) return node
    return Object.fromEntries(Object.entries(node).map(([key, v]) => {
      if (key !== '$ref') return [key, local(v)]
      const name = (v as string).slice(REF.length)
      if (!(name in definitions)) {
        definitions[name] = true
        definitions[name] = local(spec.components.schemas[name])
      }
      return [key, `#/definitions/${name}`]
    }))
  }
  const methods = OFFERED.map((name) => {
    const m = [...spec.methods, CARBON_STREAM].find((x) => x.name === name)
    if (!m) throw new Error(`openrpc.json lacks ${name}`)
    return m
  })
  const params = (m: Method): unknown => {
    const required = m.params.filter((p) => p.required)
    if (m.paramStructure === 'by-name') return { type: 'object', properties: Object.fromEntries(m.params.map((p) => [p.name, local(p.schema)])), required: required.map((p) => p.name), additionalProperties: false }
    return { type: 'array', items: m.params.map((p) => ({ title: p.name, ...(local(p.schema) as Json) })), additionalItems: false, minItems: required.length }
  }
  const snippet = (m: Method): unknown => {
    let stop = 0
    const tab = (v: unknown): unknown => {
      if (typeof v === 'string') return /^<.*>$/.test(v) ? `\${${++stop}:${v}}` : v
      if (Array.isArray(v)) return v.map(tab)
      return typeof v === 'object' && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tab(x)])) : v
    }
    const given = (m.examples?.[0]?.params ?? []).map((p) => ({ ...p }))
    if (VERSIONED.has(m.name)) {
      const config = given.find((p) => p.name === 'config') ?? (given.push({ name: 'config', value: {} }), given.at(-1)!)
      config.value = { ...(config.value as Json), maxSupportedTransactionVersion: 1 }
    }
    const body = m.paramStructure === 'by-name' ? Object.fromEntries(given.map((p) => [p.name, tab(p.value)])) : given.map((p) => tab(p.value))
    return { label: m.name, description: LABEL[m.tags[0]!.name], body: { method: m.name, ...(given.length ? { params: body } : {}) } }
  }
  const request = {
    type: 'object',
    required: ['method'],
    additionalProperties: false,
    properties: { method: { description: 'A method Carbium serves.', enum: methods.map((m) => m.name) }, params: { description: 'The params of the method, sent as written.', type: ['array', 'object'] } },
    allOf: methods.map((m) => ({ if: { properties: { method: { const: m.name } }, required: ['method'] }, then: { properties: { params: params(m) }, ...(m.params.some((p) => p.required) ? { required: ['params'] } : {}) } })),
    defaultSnippets: methods.map(snippet),
  }
  return { $schema: 'http://json-schema.org/draft-07/schema#', title: 'Carbium requests', type: 'array', items: request, definitions }
}
