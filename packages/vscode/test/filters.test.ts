import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRequest } from '@carbium/sdk/stream'
import { exactNumber } from '../src/exact.ts'
import { checkFilters, STREAM_PARAMS } from '../src/filters.ts'
import geyser from '../src/geyser.json' with { type: 'json' }
import { parseRequests } from '../src/requests.ts'
import { costQuestion, needsKey } from '../src/service.ts'
import { SOL } from './helpers/fake.ts'

const mine = { account: [SOL] }

test('a filter that would be dropped, bent or left open is refused in one line', () => {
  for (const [params, why] of [
    [{ acounts: { mine } }, /^Not sent: params has no field acounts\. Did you mean accounts\?$/],
    [{ blocks_meta: { b: {} } }, /Did you mean blocksMeta\?/],
    [{ accounts: { mine: { acount: [SOL] } } }, /accounts\.mine has no field acount\. Did you mean account\?/],
    [{ transactions: { t: { accountsInclude: [SOL], vote: false } } }, /transactions\.t has no field accountsInclude\. Did you mean accountInclude\?/],
    [{ transactions: { t: { account_include: [SOL] } } }, /Did you mean accountInclude\?/],
    [{ transactions: { t: { accountInclude: [SOL], tokenAccounts: 0 } } }, /has no field tokenAccounts\. It takes accountInclude, /],
    [{ entry: { e: { includeUpdateParent: true } } }, /entry\.e has no field includeUpdateParent\. It takes none\./],
    [{ slots: { s: {} }, toString: 1 }, /has no field toString/],
    [{ accounts: { mine: { account: SOL } } }, /accounts\.mine\.account must be a list/],
    [{ accounts: { mine: { account: [1] } } }, /accounts\.mine\.account\[0\] must be text in quotes/],
    [{ accounts: [mine] }, /accounts must be an object/],
    [{ accounts: { mine: SOL } }, /accounts\.mine must be an object/],
    [{ accounts: { mine: null } }, /accounts\.mine must be an object/],
    [{ accounts: { mine: { account: [] } } }, /accounts\.mine names no account and no owner/],
    [{ accounts: { mine: { ...mine, filters: [{ datasize: 1, tokenAccountState: true }] } } }, /filters\[0\] must hold exactly one of memcmp, datasize/],
    [{ accounts: { mine: { ...mine, filters: [{}] } } }, /filters\[0\] must hold exactly one of memcmp, datasize/],
    [{ accounts: { mine: { ...mine, filters: [{ lamports: {} }] } } }, /lamports must hold exactly one of eq, ne, lt, gt/],
    [{ transactionsStatus: { t: {} } }, /^Not sent: transactionsStatus\.t names no account and no signature: a status stream needs accountInclude, accountRequired or signature\.$/],
    [{ transactionsStatus: { t: { vote: false, accountInclude: [] } } }, /transactionsStatus\.t names no account and no signature/],
    [{ accounts: { mine }, transactionsStatus: { ok: { signature: '5' }, t: { accountExclude: [SOL], failed: false } } }, /transactionsStatus\.t names no account and no signature/],
    [{ transactions: { t: { accountExclude: [SOL] } } }, /^Not sent: transactions\.t is a bare transaction filter: name accountInclude, accountRequired or signature, or set vote or failed\.$/],
    [{ slots: { s: {} }, transactions: { t: {} } }, /transactions\.t is a bare transaction filter/],
    [{ transactions: { t: { vote: 'false', accountInclude: [SOL] } } }, /transactions\.t\.vote must be true or false, without quotes/],
    [{ slots: { s: {} }, commitment: 'confirm' }, /commitment must be one of processed, confirmed, finalized, 0, 1, 2/],
    [{ slots: { s: {} }, fromSlot: 'abc' }, /fromSlot must be a whole number/],
    [{ slots: { s: {} }, fromSlot: -1 }, /fromSlot must be a whole number/],
    [{ slots: { s: {} }, fromSlot: '18446744073709551616' }, /fromSlot must be a whole number/],
    [{ slots: { s: {} }, fromSlot: exactNumber('18446744073709551615') }, /in quotes when it is past 9007199254740991/],
    [[], /params must be an object/], [null, /params must be an object/],
    [{}, /needs a filter/], [undefined, /needs a filter/], [{ accounts: {}, fromSlot: 5 }, /needs a filter/],
  ] as const) {
    const said = checkFilters(params)
    assert.match(said ?? 'sent', why, JSON.stringify(params))
    assert.match(said!, /^Not sent: [^\n]*$/)
  }
})

test('the editor and the SDK give one verdict on a transaction filter, in the same words, whatever it sets', () => {
  const lists = [undefined, [], [SOL]], flags = [undefined, false, true], verdicts = new Set<string>()
  for (const kind of ['transactions', 'transactionsStatus']) for (const signature of [undefined, '', '5'])
    for (const accountInclude of lists) for (const accountRequired of lists) for (const accountExclude of lists)
      for (const vote of flags) for (const failed of flags) {
        const t = Object.fromEntries(Object.entries({ signature, accountInclude, accountRequired, accountExclude, vote, failed }).filter(([, v]) => v !== undefined))
        let sdk: string | undefined
        try { buildRequest({ [kind]: { t } }) } catch (e) { sdk = `Not sent: ${(e as Error).message}.` }
        assert.equal(checkFilters({ [kind]: { t } }), sdk, JSON.stringify({ [kind]: t }))
        verdicts.add(sdk ?? `${kind} sent`)
      }
  assert.equal(verdicts.size, 4, 'each kind is sent in one case and refused in another')
})

test('every served filter passes, from a file with comments too', () => {
  const { requests } = parseRequests(`{ "method": "carbonStream", "params": {
    "accounts": { "mine": { "account": ["${SOL}"], "owner": [], "nonemptyTxnSignature": true, "filters": [{ "memcmp": { "offset": 0, "base58": "3" } }, { "datasize": 165 }, { "tokenAccountState": true }, { "lamports": { "gt": "18446744073709551615" } }] } }, // one
    "slots": { "s": { "filterByCommitment": true, "interslotUpdates": false } },
    "transactions": { "t": { "accountInclude": ["${SOL}"], "accountExclude": [], "accountRequired": [], "vote": false, "failed": false } },
    "transactionsStatus": { "x": { "signature": "5" } }, "blocks": { "b": { "accountInclude": [], "includeTransactions": true } }, "blocksMeta": { "m": {} }, "entry": { "e": {} },
    "commitment": "confirmed", "accountsDataSlice": [{ "offset": 0, "length": "8" }], "fromSlot": 400000000, } }`)
  assert.equal(checkFilters(requests[0]!.params), undefined)
  for (const t of [{ vote: false }, { failed: true, accountExclude: [SOL] }, { accountRequired: [SOL] }]) assert.equal(checkFilters({ transactions: { t }, transactionsStatus: { s: { accountRequired: [SOL], vote: false } } }), undefined)
  for (const commitment of ['processed', 'finalized', 0, 1, 2]) assert.equal(checkFilters({ slots: { s: {} }, commitment }), undefined)
})

test('the editor offers the fields of the stream\'s messages, less the ones the service refuses', () => {
  type Shape = NonNullable<typeof STREAM_PARAMS>
  const types = (geyser as any).nested.geyser.nested as Record<string, { fields: Record<string, { type: string; keyType?: string }> }>
  const refused = ['ping', 'blockFooter', 'bytes', 'cuckooAccountsFilter', 'cuckooAccountInclude', 'tokenAccounts', 'includeAccounts', 'includeEntries', 'includeUpdateParent']
  const compare = (type: string, shape: Shape): void => {
    const { fields } = types[type]!
    assert.deepEqual(Object.keys(shape.properties!).sort(), Object.keys(fields).filter((f) => !refused.includes(f)).sort(), type)
    for (const [name, inner] of Object.entries(shape.properties!)) {
      const at = inner.items ?? (inner.additionalProperties || inner)
      if (at.properties) compare(fields[name]!.type, at)
    }
  }
  compare('SubscribeRequest', STREAM_PARAMS)
})

test('a stream that starts at 10 credits asks first, a narrow one does not', () => {
  for (const params of [
    { accounts: { p: { owner: [SOL] } } }, { accounts: { p: { owner: [SOL], account: [SOL] } } }, { blocks: { b: {} } }, { blocksMeta: { b: {} } }, { entry: { e: {} } },
    { transactions: { t: { vote: false } } }, { transactions: { t: { failed: true } } }, { transactions: { t: { accountExclude: [SOL], vote: false } } },
    { accounts: { mine }, transactions: { ok: { accountInclude: [SOL] }, all: { vote: false } } },
  ]) assert.match(costQuestion('carbonStream', params) ?? 'not asked', /10 credits to start, then 20 for each MiB received\. .*BUSINESS/, JSON.stringify(params))
  for (const params of [{ accounts: { mine } }, { slots: { s: {} } }, { transactions: { t: { signature: '5' } } }, { transactions: { t: { accountInclude: [SOL], vote: false } } }, { transactionsStatus: { t: { accountRequired: [SOL] } } }]) assert.equal(costQuestion('carbonStream', params), undefined, JSON.stringify(params))
})

test('with no key it names the scope and the plan', () => {
  assert.deepEqual(needsKey('carbonStream'), { text: 'carbonStream needs a service key with the grpc scope, on the DEV plan or above.', actions: ['keys', 'plans'] })
})
