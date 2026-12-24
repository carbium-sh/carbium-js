import { checkEndpoint } from '@carbium/sdk'

/** A keyless search over Carbium's own guide (its index, its area files, llms.txt and the DCA guide), fetched on first use and split by heading. */
export interface DocSection {
  source: string
  trail: string
  text: string
}

export interface DocsSearchResult {
  sections: Array<DocSection & { score: number; truncated?: true }>
  fetchedAt: string
  indexed: number
  /** The guide files that could not be read, only when there are any: a miss may be in one of them. */
  unread?: string[]
}

export const DEFAULT_DOCS_URLS: readonly string[] = [
  'https://carbium.sh/skill.md',
  ...['rpc', 'das', 'quote', 'stream', 'websocket', 'webhooks', 'account'].map((area) => `https://carbium.sh/skill/${area}.md`),
  'https://carbium.sh/llms.txt',
  'https://carbium.io/docs/dca/skill.md',
]
const SECTION_MAX_CHARS = 4000
const REFRESH_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 60_000

/** One guide file as sections: a heading opens one (a # line inside a code block does not), and a long one is kept in parts cut at line breaks. */
function split(text: string, source: string): DocSection[] {
  const sections: DocSection[] = []
  const trail: string[] = []
  let heading = source
  let buf: string[] = []
  let code = false
  const flush = (): void => {
    let rest = buf.join('\n').trim()
    buf = []
    const path = [...trail, heading].filter((t, i, a) => t && a.indexOf(t) === i).join(' > ')
    while (rest) {
      const at = rest.length > SECTION_MAX_CHARS ? rest.lastIndexOf('\n', SECTION_MAX_CHARS) : rest.length
      const end = at > 0 ? at : SECTION_MAX_CHARS
      sections.push({ source, trail: path, text: rest.slice(0, end) })
      rest = rest.slice(end).replace(/^\n/, '')
    }
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) code = !code
    const m = code ? null : /^(#{1,4})\s+(.*)$/.exec(line)
    if (m) {
      flush()
      const level = m[1]!.length
      trail.splice(level - 1)
      heading = m[2]!.trim()
      trail[level - 1] = heading
    } else buf.push(line)
  }
  flush()
  return sections
}

export class DocsIndex {
  readonly #urls: readonly string[]
  readonly #fetch: typeof fetch
  readonly #files = new Map<string, { sections: DocSection[]; at: number }>()
  #retryAt = 0
  #loading: Promise<void> | undefined

  constructor(options: { urls?: readonly string[]; fetch?: typeof fetch } = {}) {
    this.#urls = options.urls ?? DEFAULT_DOCS_URLS
    for (const url of this.#urls) checkEndpoint(url, 'a documentation URL')
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  /** Reads each file named; one that fails keeps the copy held, if any, and is asked again after a minute. */
  async #load(urls: readonly string[]): Promise<void> {
    const read = await Promise.allSettled(urls.map(async (url) => {
      const res = await this.#fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'text/markdown, text/plain' } })
      if (!res.ok) throw new Error(`${url} answered ${res.status}`)
      const sections = split(await res.text(), new URL(url).pathname.replace(/^\//, ''))
      if (!sections.length) throw new Error(`${url} answered no text`)
      this.#files.set(url, { sections, at: Date.now() })
    }))
    const failed = read.find((r) => r.status === 'rejected')
    if (failed) this.#retryAt = Date.now() + RETRY_MS
    if (failed && !this.#files.size) throw failed.reason
  }

  async ensure(): Promise<void> {
    const now = Date.now()
    const due = this.#urls.filter((url) => now - (this.#files.get(url)?.at ?? -Infinity) >= REFRESH_MS)
    if (!due.length || (this.#files.size && now < this.#retryAt)) return
    this.#loading ??= this.#load(due).finally(() => (this.#loading = undefined))
    await this.#loading
  }

  async search(query: string, limit = 3): Promise<DocsSearchResult> {
    await this.ensure()
    const terms = query.toLowerCase().split(/[^a-z0-9_.-]+/i).filter((t) => t.length > 1)
    const phrase = query.toLowerCase().trim()
    const exact = /^[A-Za-z][A-Za-z0-9_]{3,}$/.test(query.trim()) ? query.trim() : undefined
    const files = [...this.#files.values()]
    const unread = this.#urls.filter((url) => !this.#files.has(url))
    const sections = this.#urls.flatMap((url) => this.#files.get(url)?.sections ?? [])
    const scored = sections
      .map((s) => {
        const lower = s.text.toLowerCase()
        const trail = s.trail.toLowerCase()
        let score = 0
        for (const t of terms) {
          if (trail.includes(t)) score += 5
          const hits = lower.split(t).length - 1
          score += Math.min(5, hits)
        }
        if (phrase && lower.includes(phrase)) score += 5
        if (exact && (s.text.includes(exact) || s.trail.includes(exact))) score += 8
        return { s, score }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(6, limit)))
    return {
      sections: scored.map(({ s, score }) => ({ ...s, score })),
      fetchedAt: new Date(Math.min(Date.now(), ...files.map((f) => f.at))).toISOString(),
      indexed: sections.length,
      ...(unread.length ? { unread } : {}),
    }
  }
}
