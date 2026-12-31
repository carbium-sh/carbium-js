export type KeyScope = 'rpc' | 'ws' | 'grpc' | 'quote' | 'das'
export type KeyStatus = 'active' | 'suspended' | 'revoked' | 'disabled' | (string & {})
export type MethodClass = 'o1_cached' | 'bounded_read' | 'bounded_slot' | 'write_send' | 'compute' | 'bounded_disk' | 'range' | 'scan' | 'gpa' | 'das'

export interface ServiceKey {
  key_id: number
  prefix: string | null
  name: string | null
  tier: string
  scope: KeyScope[]
  status: KeyStatus
  per_method_caps: MethodCapView[]
  max_connections: number | null
  max_inflight: number | null
  ip_allow: string[]
  /** Why the service changed the key's status, or null. */
  status_reason?: string | null
  created_at: string | null
  rotated_at: string | null
  revoked_at: string | null
  [extra: string]: unknown
}
/** A per-method-class cap to set; the whole list is replaced. */
export interface MethodCap {
  method_class: MethodClass
  rps_ceiling?: number
  allow?: boolean
}
/** A per-method-class cap as stored. */
export interface MethodCapView {
  method_class: string
  rps_ceiling: number
  allow: boolean
}
/** Connection and in-flight limits; 0 or left out is the plan's own number, and both are replaced together. Stored on the key, not enforced: the doors apply the account's plan caps. */
export interface KeyLimits {
  max_connections?: number | null
  max_inflight?: number | null
}
export interface KeyLimitsView {
  max_connections: number | null
  max_inflight: number | null
}
/** The raw key is shown once: store it. */
export interface CreatedKey {
  key_id: number
  prefix: string
  raw_key: string
  name: string | null
}
export interface RotatedKey {
  prefix: string
  raw_key: string
}

export type WebhookStatus = 'active' | 'paused' | 'disabled'
export interface Webhook {
  webhook_id: number
  key_id: number | null
  name: string | null
  url: string
  status: WebhookStatus
  status_reason: string | null
  tx_status: 'all' | 'success' | 'failed'
  address_count: number
  /** Present on a single read only. */
  addresses?: string[]
  secret_hint: string
  has_auth_header: boolean
  consecutive_failures: number
  last_success_at: string | null
  last_failure_at: string | null
  created_at: string
  updated_at: string
  [extra: string]: unknown
}
export interface CreateWebhookRequest {
  /** The service key whose credits pay the deliveries. */
  key_id: number
  /** https on port 443 at a public host name, at most 2048 characters. */
  url: string
  /** Base58 addresses to watch. */
  addresses: string[]
  name?: string
  tx_status?: 'all' | 'success' | 'failed'
  /** Sent as the Authorization header of every delivery. At most 512 characters. */
  auth_header?: string
}
export interface UpdateWebhookRequest extends Partial<CreateWebhookRequest> {
  status?: 'paused' | 'active'
}
/** The secret is shown once: store it. */
export interface CreatedWebhook {
  webhook: Webhook
  secret: string
}
export interface RotatedWebhookSecret {
  secret: string
  secret_hint: string
  /** Until when the previous secret still signs, about a day. */
  previous_valid_until: string
}
export interface WebhookDelivery {
  ts: number
  event_id: string
  slot: number
  kind: 'delivery' | 'test'
  attempt: number
  outcome: 'delivered' | 'failed' | 'dropped' | 'refused'
  http_status: number
  reason: string
  latency_ms: number
  cursor: string
}
export interface WebhookTestResult {
  event_id: string
  ts: number
  /** delivered, failed or refused; read this, not the HTTP status. */
  outcome: 'delivered' | 'failed' | 'refused' | (string & {})
  http_status: number
  reason: string
  latency_ms: number
  /** credits, rate, plan, key, secret, host or refused, when outcome is refused. */
  refusal: string | null
  [extra: string]: unknown
}

export interface DailyUsageRow {
  utc_day: string
  method: string
  method_class: string
  call_count: number
  credits_charged: number
  /** With group=key; null for calls made before a key was rotated or by a key since deleted. */
  key_id?: number | null
}
export interface KeysUsage {
  period_start: string
  period_end: string
  account_credits: number | null
  keys: Array<{ key_id: number; credits: number; calls: number }>
}
export interface KeyLoad {
  key_id: number
  /** Calls a second over 20 s, up to 6 s ago. */
  rps_current: number
  class_rps: Record<string, number>
}
export interface HourlyUsageRow {
  hour: string
  key_id: number | null
  method_class: string
  calls: number
  credits_charged: number
  errors: number
  resp_bytes: number
}
export interface LatencyRow {
  hour: string
  key_id: number | null
  method_class: string
  calls: number
  p50_ms: number | null
  p95_ms: number | null
  p99_ms: number | null
}
/** One kind of quote, swap, prices or health call over the range; with group: 'key', of one day and one service key. */
export interface QuoteUsageLine {
  method: string
  /** The method's own route (cquote for quote, swap, prices), cquote_usd (a quote in USD), swap_gasless (a gasless swap),
   * cq1 (the old GET quote path), prices_stream (the price stream), or "" for a call stopped before it reached a route. */
  upstream: 'cquote' | 'cquote_usd' | 'cq1' | 'swap' | 'swap_gasless' | 'prices' | 'prices_stream' | '' | (string & {})
  calls: number
  /** Answered but not ok; a call is never counted in both failed and refused. */
  failed: number
  /** Failed calls by reason, for example { lamports_short: 19 }; temporary is any 5xx answer. Calls from before 2026-12-26 name none, so it can sum to less than failed. */
  failed_by?: Record<string, number>
  /** Stopped at the door, counted on the method's "" line; null on a line where none is counted. */
  refused: number | null
  /** Refusals by reason, for example { rate: 3 }; none are named before 2026-12-10. */
  refused_by?: Record<string, number>
  credits_charged: number
  resp_bytes?: number
  /** Milliseconds over answered calls; null when there are none. */
  p50_ms: number | null
  p99_ms: number | null
  /** With group: 'key' only: the UTC day, YYYY-MM-DD. */
  utc_day?: string
  /** With group: 'key' only: null for a key rotated or deleted since. Each such key keeps its own lines, so two can be alike. */
  key_id?: number | null
}
/** Hours not counted yet, the current hour among them. */
export interface QuoteUsageGap {
  from: string
  to: string
}
/** The account's busiest second of quote, swap and prices calls, which share the plan's rate. */
export interface QuoteUsagePeak {
  rps: number
  /** When; null when nothing was served. */
  at: string | null
  tried_rps: number
  by_method: Record<string, number>
}
export interface QuoteUsagePlan {
  name: string
  rps: number | null
}
/** The quote and prices calls of this calendar month (UTC) of all keys together, against the quote plan's number; swap calls are not counted. */
export interface QuoteUsageMonth {
  used: number
  /** null when the plan has no number. */
  limit: number | null
  /** Bought quotes that are left: used after the plan's number, kept from month to month. */
  added_left: number
  resets_at: string
  /** The day the number begins to count; null once it does. */
  applies_from: string | null
}
export interface QuoteUsage {
  hours_span: number
  hours_known: number
  /** Hours not counted yet: read these before taking a line as a full count (a number is never 0 for not known). */
  unknown: QuoteUsageGap[]
  lines: QuoteUsageLine[]
  /** The busiest second, or null. A peak up to twice plan.rps is the burst; "rate" refusals mean the limit. */
  peak?: QuoteUsagePeak | null
  plan?: QuoteUsagePlan | null
  month?: QuoteUsageMonth | null
}
export interface AccountTerm {
  tier: string
  status: string
  period_start: string
  period_end: string
  cancel_at_period_end: boolean
  auto_renew: boolean
  contract: boolean
  linked: boolean
}
export interface Account {
  account_id: number
  email: string | null
  wallet: string | null
  status: string
  created_at: string
  tier: string
  /** The language of the account's emails and dashboard, for example es; null when none is chosen. */
  lang?: string | null
  term: AccountTerm | null
  payments: Payment[]
  [extra: string]: unknown
}
export interface Balance {
  granted: number
  used: number
  remaining: number
  /** How long the remaining credits last at the last 24 hours' use, in seconds; null with no use in 24 hours or when the use could not be read. */
  runway_secs: number | null
  unlimited?: boolean
}
export interface Invoice {
  period_start: string | null
  period_end: string | null
  granted: number
  used: number
  current: boolean
}
export interface Payment {
  id: number
  amount_minor: number
  currency: string
  status: string
  method: string
  tier: string | null
  module: string | null
  plan: string | null
  months: number | null
  credits_granted: number | null
  /** True for a credits block, which has no months. */
  credits?: boolean
  /** The quotes a quotes block added; it has no months either. */
  quotes?: number
  reference: string
  payer: string | null
  mint: string | null
  received_at: string
  paid_at: string
  /** Whether GET /v1/payments/{id}/document has a PDF (a session call). */
  document: boolean
  [extra: string]: unknown
}
/** A plan of a module (the quote plane): price in US cents a month and its rate. */
export interface ModulePlan {
  plan: string
  amount_minor: number
  currency: string
  sellable: boolean
  recurring: boolean
  card: boolean
  rps: number
  rpm: number
  /** Quotes a calendar month, from 1 January 2027. */
  quotes_month?: number
}
/** A module with its plans and what the account holds. */
export interface ModuleInfo {
  module: string
  label: string
  blurb: string
  available: boolean
  enabled: boolean
  plan: string | null
  plans: ModulePlan[]
  status: string | null
  cancel_at_period_end: boolean | null
  period_start: string | null
  period_end: string | null
  auto_renew: boolean
  contract: boolean
  linked: boolean
  [extra: string]: unknown
}
/** An RPC tier: price in US cents a month and its credit grant. */
export interface Plan {
  tier: string
  amount_minor: number
  currency: string
  period: string
  sellable: boolean
  recurring: boolean
  card: boolean
  credit_grant: number | null
}
export interface Plans {
  plans: Plan[]
  quote: ModulePlan[]
  /** The credits blocks a running paid plan can add: 1, 2 or 5 times its monthly credits at as many times its price. */
  credit_blocks: number[]
}
/** What an account key sends to buy credits on its running paid plan (POST /v1/billing/crypto-intent). */
export interface CreditsIntentRequest {
  /** The running paid plan's name. */
  credits: string
  /** 1, 2 or 5 times the plan's monthly credits, at as many times its price; 1 when left out. */
  blocks?: 1 | 2 | 5
  /** The USDC or USDT mint; USDC when left out. */
  mint?: string
  /** The wallet that will sign: with it the answer carries tx. */
  payer?: string
}
/** A crypto payment intent (USDC or USDT on Solana): a session makes one for a plan or module, an account key for credits. */
export interface CryptoIntent {
  intent_id: number
  status: 'open' | 'paid' | 'held' | 'expired'
  recipient: string
  mint: string
  decimals: number
  amount: number
  amount_ui: string
  reference: string
  expiry: string
  expiry_unix: number
  months: number
  amount_minor: number
  currency: string
  solana_pay_url: string
  refused: Array<{ signature: string; reason: string }>
  tier?: string
  module?: string
  plan?: string
  term?: Record<string, unknown>
  /** A credits block: the running plan's name and how many blocks. */
  credits?: string
  /** A quotes block: the running quote plan's name. */
  quotes?: string
  blocks?: number
  signature?: string
  tx?: string
  payer_account?: string
  payer_balance?: number
  sim_error?: string
  [extra: string]: unknown
}
export interface AccountApiKey {
  api_key_id: number
  name: string | null
  prefix: string
  access: 'full' | 'read'
  scopes: string[]
  ip_allow: string[]
  created_at: string
  expires_at: string | null
  last_used_at: string | null
}
export interface AccountApiKeyActivity {
  ts: number
  action: string
  request_id: string | null
  detail: unknown
}
/** One question of the partner form (GET /v1/partners). */
export interface PartnerField {
  id: string
  label: string
  /** short, long, email, url (https), one (a choice), many (choices), address, addresses, date (YYYY-MM-DD) or amount; more may come. */
  type: string
  required: boolean
  /** The kinds that may leave it out. */
  optional_for?: string[]
  /** Least and most characters. */
  min?: number
  max?: number
  max_items?: number
  /** Asked only while that earlier answer is one of these. */
  when?: { field: string; is: string[] }
  choices?: Array<{ id: string; label: string }>
  /** The choice that goes with no other. */
  alone?: string
  last?: boolean
}
export interface PartnerKind {
  id: string
  name: string
  heading: string
  fields: PartnerField[]
}
/** The questions of carbium.sh/partners: the common ones, and those of each kind of partner. */
export interface PartnerQuestions {
  version: number
  common: PartnerField[]
  kinds: PartnerKind[]
}
/** A partner request (POST /v1/partners): the answers to the questions, in the sender's own name. */
export interface PartnerRequest {
  /** A UUID you make, for example crypto.randomUUID(): the same id sent again answers as the first time and makes no second request. */
  id: string
  /** The id of one of the kinds. */
  kind: string
  name: string
  email: string
  company: string
  website?: string
  handle?: string
  /** yes asks for a sponsored plan; the three answers below go with it. The choices come from GET /v1/partners and may change. */
  sponsor?: string
  /** The plan, for example dev. */
  sponsor_plan?: string
  /** For how many months, as a text, for example '2'. */
  sponsor_months?: string
  /** What the plan is for, up to 300 characters. */
  sponsor_use?: string
  message: string
  /** The answers to the fields of the kind, by their id: a text, or a list of texts for many and addresses. */
  details?: Record<string, string | number | string[]>
  /** What sent it, up to 40 characters. */
  source?: string
}
export interface PartnerRequestAccepted {
  id: string
  /** Names the request to support. */
  reference: string
  kind: string
}
