// The filters of a carbonStream request: what the editor completes and checks, and the same check again before anything is sent.
type Shape = { readonly [key: string]: unknown; type?: string | readonly string[]; enum?: readonly unknown[]; properties?: Readonly<Record<string, Shape>>; additionalProperties?: Shape | false; items?: Shape; maxProperties?: number }

const fields = (properties: Record<string, Shape>, rest: Partial<Shape> = {}): Shape => ({ type: 'object', properties, additionalProperties: false, ...rest })
const named = (description: string, filter: Shape): Shape => ({ description: `${description} The names are yours: each update says which filter it matched.`, type: 'object', additionalProperties: filter })
const list = (description: string): Shape => ({ description, type: 'array', items: { type: 'string' } })
const yes = (description: string): Shape => ({ description, type: 'boolean' })
/** A 64-bit number. Past 2^53 it only survives as text. */
const U64: Shape = { type: ['integer', 'string'], minimum: 0, pattern: '^[0-9]+$' }
const TRANSACTIONS = fields({
  accountInclude: list('Transactions that touch any of these accounts.'),
  accountRequired: list('Transactions that touch all of these accounts.'),
  accountExclude: list('No transaction that touches one of these accounts.'),
  signature: { description: 'One transaction.', type: 'string' },
  vote: yes('false leaves vote transactions out.'),
  failed: yes('false leaves failed transactions out, true sends only those.'),
})
const HEAVY = '10 credits to start, and it needs the BUSINESS plan.'

/** The params of carbonStream: the fields the service serves, and no other. */
export const STREAM_PARAMS = fields({
  accounts: named('Account changes.', fields({
    account: list('Account addresses.'),
    owner: list(`Every account of these programs. ${HEAVY} With account it narrows that list.`),
    filters: { description: 'All of them must match.', type: 'array', items: fields({ memcmp: fields({ offset: U64, base58: { type: 'string' }, base64: { type: 'string' } }), datasize: U64, tokenAccountState: { type: 'boolean' }, lamports: fields({ eq: U64, ne: U64, lt: U64, gt: U64 }, { minProperties: 1, maxProperties: 1 }) }, { minProperties: 1, maxProperties: 1 }) },
    nonemptyTxnSignature: yes('true sends only changes made by a transaction.'),
  })),
  slots: named('Slot progress.', fields({ filterByCommitment: yes('Only the commitment of this request.'), interslotUpdates: yes('Also the steps within a slot.') })),
  transactions: named('Transactions. With no signature, accountInclude or accountRequired it is a heavy filter.', TRANSACTIONS),
  transactionsStatus: named('The status of transactions, without their content. It needs accountInclude, accountRequired or signature.', TRANSACTIONS),
  blocks: named(`Blocks. ${HEAVY}`, fields({ accountInclude: list('Only transactions that touch any of these accounts.'), includeTransactions: { type: 'boolean' } })),
  blocksMeta: named('Block hash, height, time and rewards. 10 credits to start.', fields({})),
  entry: named(`Every entry. ${HEAVY}`, fields({})),
  commitment: { description: 'processed when left out.', enum: ['processed', 'confirmed', 'finalized', 0, 1, 2] },
  accountsDataSlice: { description: 'Only these parts of the account data.', type: 'array', items: fields({ offset: U64, length: U64 }) },
  fromSlot: { ...U64, description: 'Replay from this slot, at processed commitment.' },
})

type Filters = Record<string, Record<string, Record<string, unknown[] | undefined>> | undefined>
const each = (params: unknown, kind: string): Array<[string, Record<string, unknown[] | undefined>]> => Object.entries((params as Filters | undefined)?.[kind] ?? {})
const KINDS = ['accounts', 'slots', 'transactions', 'transactionsStatus', 'blocks', 'blocksMeta', 'entry']

/** Why these params are not sent, in one line, or undefined. A field the client does not know would be dropped, and the stream would be a wider one. */
export function checkFilters(params: unknown): string | undefined {
  const bad = wrong(STREAM_PARAMS, params === undefined ? {} : params, '')
  if (bad) return `Not sent: ${bad}`
  if (!KINDS.some((kind) => each(params, kind).length)) return 'Not sent: carbonStream needs a filter, for example "accounts": { "mine": { "account": ["<address>"] } }.'
  const all = each(params, 'accounts').find(([, f]) => !f['account']?.length && !f['owner']?.length)
  if (all) return `Not sent: accounts.${all[0]} names no account and no owner.`
  const status = each(params, 'transactionsStatus').find(([, f]) => !narrow(f))
  if (status) return `Not sent: transactionsStatus.${status[0]} names no account and no signature: a status stream needs accountInclude, accountRequired or signature.`
  const bare = each(params, 'transactions').find(([, f]) => !narrow(f) && f['vote'] === undefined && f['failed'] === undefined)
  return bare && `Not sent: transactions.${bare[0]} is a bare transaction filter: name accountInclude, accountRequired or signature, or set vote or failed.`
}
/** A transaction filter that names an account or a signature. */
const narrow = (f: Record<string, unknown[] | undefined>): boolean => !!(f['signature']?.length || f['accountInclude']?.length || f['accountRequired']?.length)

function wrong(shape: Shape, value: unknown, at: string): string | undefined {
  const name = at || 'params'
  if (shape.enum) return shape.enum.includes(value) ? undefined : `${name} must be one of ${shape.enum.join(', ')}.`
  if (Array.isArray(shape.type)) return (typeof value === 'string' ? /^\d{1,20}$/.test(value) && BigInt(value) < 1n << 64n : Number.isSafeInteger(value) && (value as number) >= 0) ? undefined : `${name} must be a whole number, in quotes when it is past 9007199254740991.`
  if (shape.items) return Array.isArray(value) ? value.map((v, i) => wrong(shape.items!, v, `${name}[${i}]`)).find(Boolean) : `${name} must be a list, in square brackets.`
  if (shape.type !== 'object') return typeof value === shape.type ? undefined : `${name} must be ${shape.type === 'boolean' ? 'true or false, without quotes' : 'text in quotes'}.`
  if (typeof value !== 'object' || value === null || Array.isArray(value) || 'rawJSON' in value) return `${name} must be an object, in curly brackets.`
  const known = shape.properties ?? {}
  const keys = Object.keys(value)
  for (const key of keys) {
    const inner = Object.hasOwn(known, key) ? known[key] : shape.additionalProperties
    const why = inner ? wrong(inner, (value as Record<string, unknown>)[key], at ? `${at}.${key}` : key) : `${name} has no field ${key}.${meant(key, Object.keys(known))}`
    if (why) return why
  }
  return shape.maxProperties && keys.length !== 1 ? `${name} must hold exactly one of ${Object.keys(known).join(', ')}.` : undefined
}

/** The real name nearest to a misspelt one, else every name there is. */
function meant(key: string, names: string[]): string {
  const near = names.map((n) => ({ n, d: distance(key.replace(/_/g, '').toLowerCase(), n.toLowerCase()) })).sort((a, b) => a.d - b.d)[0]
  if (near && near.d <= 2) return ` Did you mean ${near.n}?`
  return names.length ? ` It takes ${names.join(', ')}.` : ' It takes none.'
}
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((next, up, j) => [...next, j ? Math.min(up + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1])) : i], [])
  return row[b.length]!
}

/** A stream that costs 10 credits to start: a program's accounts, blocks, entries, or transactions of no one account. */
export function costly(params: unknown): boolean {
  return ['blocks', 'blocksMeta', 'entry'].some((kind) => each(params, kind).length) ||
    each(params, 'accounts').some(([, f]) => f['owner']?.length) ||
    each(params, 'transactions').some(([, f]) => !narrow(f))
}
