import { CarbiumAccount, isCarbiumError } from '@carbium/sdk'
import type { SecretStorage } from 'vscode'
import { call, explain, missingScope, redactor, type Refusal } from './service.ts'

export type Kind = 'service' | 'account'
export const SHAPE: Record<Kind, RegExp> = { service: /^c_serv_[A-Za-z0-9]+$/, account: /^c_acct_[A-Za-z0-9]+$/ }
const slot = (kind: Kind): string => `carbium.${kind}`

/** The two keys, in the editor's secret storage and nowhere else. */
export class Keys {
  readonly #secrets: SecretStorage
  constructor(secrets: SecretStorage) {
    this.#secrets = secrets
  }
  async get(kind: Kind): Promise<string | undefined> {
    const key = await this.#secrets.get(slot(kind))
    redactor.add(key)
    return key
  }
  async set(kind: Kind, key: string): Promise<void> {
    redactor.add(key)
    await this.#secrets.store(slot(kind), key)
  }
  async remove(kind: Kind): Promise<void> {
    await this.#secrets.delete(slot(kind))
  }
}

/** Asks the service about a key before it is stored. `store: false` is a key that must not be kept. */
export async function checkKey(kind: Kind, key: string): Promise<Refusal & { store: boolean }> {
  redactor.add(key)
  if (kind === 'account') {
    try {
      const self = await new CarbiumAccount({ apiKey: key }).self()
      if (self.access === 'read') return { store: true, text: 'Account key saved. Usage and webhooks are in the panel.', actions: [] }
      return { store: false, text: 'Not saved: this account key can change your account. Make a Read only one on carbium.sh.', actions: ['account'] }
    } catch (e) {
      const refusal = explain(e, 'The account key check')
      return { ...refusal, store: false, text: `Not saved. ${refusal.text}` }
    }
  }
  try {
    await call('health', undefined, key)
    return { store: true, text: 'Service key saved.', actions: [] }
  } catch (e) {
    const refusal = explain(e, 'Quoting')
    const quoteOnly = isCarbiumError(e) && (e.code === -32050 || missingScope(e) === 'quote')
    if (quoteOnly) return { ...refusal, store: true, text: `Service key saved. ${refusal.text}` }
    if (isCarbiumError(e) && e.kind === 'auth') {
      if (e.reason === 'UNKNOWN_KEY') return { store: false, text: 'Not saved: the service refused this key. Copy the full key from carbium.sh and try again.', actions: ['keys', 'service-keys'] }
      return { store: false, text: `Not saved: ${redactor.text(e.message)}`, actions: ['service-keys'] }
    }
    return { store: true, text: 'Service key saved, but the service could not check it just now.', actions: [] }
  }
}
