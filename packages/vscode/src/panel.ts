import { CarbiumAccount, type Webhook } from '@carbium/sdk'
import * as vscode from 'vscode'
import { field } from './exact.ts'
import type { Keys } from './keys.ts'
import { call, explain, redactor } from './service.ts'

class Row extends vscode.TreeItem {
  readonly children: (() => Promise<Row[]>) | undefined
  constructor(label: string, description = '', icon?: string, children?: () => Promise<Row[]>) {
    super(redactor.text(label), children ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None)
    this.description = redactor.text(description)
    this.tooltip = redactor.text(description ? `${label}: ${description}` : label)
    if (icon) this.iconPath = new vscode.ThemeIcon(icon)
    this.children = children
  }
  runs(command: string): this {
    this.command = { command: command.includes('.') ? command : `carbium.${command}`, title: String(this.label) }
    return this
  }
}

/** The plan names the site uses; the wire has its own. */
const PLANS: Record<string, string> = { free: 'Free', dev: 'DEV', buss: 'BUSINESS', pro: 'PRO' }
const n = (v: number): string => v.toLocaleString('en-US')
/** Rows, or the reason there are none as one row that leads to the fix. */
const orReason = (what: string, rows: () => Promise<Row[]>) => async (): Promise<Row[]> => {
  try {
    return await rows()
  } catch (e) {
    const refusal = explain(e, what)
    const row = new Row(refusal.text, '', 'warning')
    return [refusal.actions.includes('keys') ? row.runs('setKeys') : row]
  }
}

/** Service state, then usage, balance and webhooks of the account: reads only, asked for when a row is opened or refreshed. */
export class Panel implements vscode.TreeDataProvider<Row> {
  readonly #changed = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.#changed.event
  readonly #keys: Keys
  /** The rows that need the network: the last ones read, until newer ones are in. */
  #service = [new Row('Service', 'checking', 'loading~spin')]
  #account = [new Row('Account', 'reading', 'loading~spin')]
  #reading = 0
  constructor(keys: Keys) {
    this.#keys = keys
  }

  /** Reads both parts again, each shown as soon as it is in: a service that hangs never holds the panel back. */
  refresh(): void {
    const reading = ++this.#reading
    const show = (put: (rows: Row[]) => void) => (rows: Row[]): void => {
      if (reading !== this.#reading) return
      put(rows)
      this.#changed.fire()
    }
    void this.#readService().then(show((rows) => (this.#service = rows)))
    void this.#readAccount().then(show((rows) => (this.#account = rows)))
  }
  getTreeItem(row: Row): Row {
    return row
  }
  async getChildren(row?: Row): Promise<Row[]> {
    if (row) return row.children?.() ?? []
    if (!this.#reading) this.refresh()
    return [
      new Row('Open a sample request file', 'no key needed', 'play').runs('newRequestFile'),
      new Row('Inspect an address or signature', (await this.#keys.get('service')) ? '' : 'needs a service key', 'search').runs('inspect'),
      new Row('Search the docs', '', 'book').runs('searchDocs'),
      ...this.#service,
      ...this.#account,
    ]
  }

  #readService(): Promise<Row[]> {
    return orReason('Service', async () => {
      const h = await call('health', undefined, undefined, { retry: false, timeoutMs: 10_000 })
      return [new Row('Service', field(h, 'ok') === 'true' ? `quotes ready, ${n(Number(field(h, 'priced')))} tokens priced` : 'quotes are not ready right now', field(h, 'ok') === 'true' ? 'pass' : 'warning')]
    })()
  }

  async #readAccount(): Promise<Row[]> {
    if (!vscode.workspace.isTrusted) return [new Row('Trust this folder to see usage and webhooks', '', 'lock').runs('workbench.trust.manage')]
    const apiKey = await this.#keys.get('account')
    if (!apiKey) return [new Row('Usage and webhooks need a Read only account key', 'set it here', 'key').runs('setKeys')]
    const api = new CarbiumAccount({ apiKey })
    const usage = async (): Promise<Row[]> => {
      const [balance, perKey] = await Promise.all([api.account.balance(), api.usage.perKey()])
      return [
        new Row('Credits left', balance.unlimited ? 'unlimited' : `${n(balance.remaining)} of ${n(balance.granted)}`),
        new Row('Credits used', n(balance.used)),
        ...perKey.keys.map((k) => new Row(`Key ${k.key_id}`, `${n(k.credits)} credits, ${n(k.calls)} calls this period`)),
      ]
    }
    const deliveries = (hook: Webhook) => async (): Promise<Row[]> => {
      const log = await api.webhooks.deliveries(hook.webhook_id, { limit: 20 })
      if (!log.length) return [new Row('No deliveries yet')]
      return log.map((d) => new Row(`${new Date(d.ts).toISOString().slice(0, 19)}Z`, `${d.outcome}${d.http_status ? `, HTTP ${d.http_status}` : ''}, ${n(d.latency_ms)} ms, slot ${d.slot}${d.reason ? `, ${d.reason}` : ''}`, d.outcome === 'delivered' ? 'pass' : 'warning'))
    }
    const webhooks = async (): Promise<Row[]> => {
      const hooks = await api.webhooks.list()
      if (!hooks.length) return [new Row('No webhooks yet', 'the Free plan has none; make one on carbium.sh from the DEV plan up')]
      return hooks.map((h) => new Row(h.name ?? h.url, `${h.status}, ${n(h.address_count)} addresses`, 'radio-tower', orReason('Deliveries', deliveries(h))))
    }
    return orReason('Account', async () => {
      const account = await api.account.get()
      return [new Row('Plan', `${PLANS[account.tier.toLowerCase()] ?? account.tier}, ${account.status}`, 'account'), new Row('Usage', '', 'graph', orReason('Usage', usage)), new Row('Webhooks', '', 'radio-tower', orReason('Webhooks', webhooks))]
    })()
  }
}
