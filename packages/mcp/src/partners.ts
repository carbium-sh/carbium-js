// A partner request as the person who sends it reads it, made from the site's own questions: the one home of this text for
// the MCP server and the command line (which bundles this file).
import { createHash } from 'node:crypto'
import { redactSecrets, type PartnerField, type PartnerQuestions, type PartnerRequest } from '@carbium/sdk'
import { HIDDEN } from './guard.ts'

/** One answer cleaned once: what is shown, what is sent and what its id is made from are this same value. Anything but texts is refused, as it could not be shown. */
function texts(f: PartnerField, v: unknown): string[] {
  const all: unknown[] = v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]
  if (!all.every((x) => typeof x === 'string' || typeof x === 'number')) throw new Error(`${f.id}: a text or a list of texts is needed`)
  const clean = all.map((x) => { const s = String(x).replace(HIDDEN, ''); return (f.type === 'long' ? s : s.replace(/\s+/g, ' ')).trim() }).filter(Boolean)
  if (clean.some((s) => redactSecrets(s) !== s)) throw new Error(`${f.id}: holds a key, or a link with a token in it. Leave that part out, a request is read by people`)
  return clean
}

function kindOf(q: PartnerQuestions, id: unknown): PartnerQuestions['kinds'][number] {
  const kind = q.kinds.find((k) => k.id === id)
  if (!kind) throw new Error(`kind is one of ${q.kinds.map((k) => k.id).join(', ')}`)
  return kind
}

/** The whole text that goes out, the request in the order of the form, and the questions still open. An answer nobody asked for is refused: it would go out unseen. */
export function partnerText(q: PartnerQuestions, given: Record<string, unknown>, source: string): { text: string; request: PartnerRequest; open: string[] } {
  const kind = kindOf(q, given['kind'])
  const lines = ['A partner request to Carbium, in your name', `Kind: ${kind.name}`], open: string[] = []
  const read = (fields: PartnerField[], answers: unknown, more: string[] = []): Record<string, string | string[]> => {
    if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new Error('the answers are one object, by the id of each question')
    const stray = Object.keys(answers).find((k) => !more.includes(k) && !fields.some((f) => f.id === k))
    if (stray !== undefined) throw new Error(`${JSON.stringify(stray)} is no question for this kind`)
    const said = new Map(fields.map((f) => [f.id, texts(f, (answers as Record<string, unknown>)[f.id])]))
    return Object.fromEntries(fields.flatMap((f) => {
      const own = said.get(f.id) as string[]
      if (own.length) lines.push(`${f.label}: ${own.map((x) => f.choices?.find((c) => c.id === x)?.label ?? x).join(', ')}`)
      else if (f.required && !f.optional_for?.includes(kind.id) && (!f.when || said.get(f.when.field)?.some((x) => f.when?.is.includes(x)))) open.push(`${f.id} (${f.label})`)
      return own.length ? [[f.id, Array.isArray((answers as Record<string, unknown>)[f.id]) ? own : (own[0] as string)]] : []
    }))
  }
  const common = read(q.common, given, ['kind', 'details']), details = read(kind.fields, given['details'] ?? {})
  lines.push(`Sent with: ${source}`)
  // the same answers make the same id, so a second try after a lost answer makes no second request
  const h = createHash('sha256').update(JSON.stringify([kind.id, common, details])).digest('hex')
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
  return { text: lines.join('\n'), open, request: { id, kind: kind.id, ...common, details, source } as unknown as PartnerRequest }
}

/** What to ask: the kinds and the common questions, or with a kind its own questions too. */
export function partnerAsk(q: PartnerQuestions, id?: string): Record<string, unknown> {
  if (id === undefined) return { kinds: q.kinds.map((k) => ({ id: k.id, name: k.name })), common: q.common }
  const kind = kindOf(q, id)
  return { kind: kind.id, common: q.common.map((f) => (f.optional_for?.includes(kind.id) ? { ...f, required: false } : f)), details: kind.fields }
}
