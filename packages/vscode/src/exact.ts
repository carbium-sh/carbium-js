const json = JSON as unknown as { rawJSON(text: string): unknown; parse(text: string, reviver: (key: string, value: unknown, context: { source: string }) => unknown): unknown }

/** A JSON number as written: a plain number when that prints the same text, else the text itself (a u64 past 2^53, 1.000000). */
export const exactNumber = (source: string): unknown => (String(Number(source)) === source ? Number(source) : json.rawJSON(source))

/** JSON.parse that keeps every number as the text had it, so JSON.stringify writes it back unchanged. */
export const parseExact = (text: string): unknown => json.parse(text, (_key, value, context) => (typeof value === 'number' ? exactNumber(context.source) : value))

export const pretty = (value: unknown): string => JSON.stringify(value, null, 2) ?? 'null'

/** Own field of an answer as text: a string, or a number as written. */
export function field(value: unknown, ...path: Array<string | number>): string | undefined {
  for (const key of path) value = typeof value === 'object' && value !== null ? (value as Record<string | number, unknown>)[key] : undefined
  if (typeof value === 'string') return value
  return value === undefined || value === null || (typeof value === 'object' && !('rawJSON' in value)) ? undefined : JSON.stringify(value)
}
