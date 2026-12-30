import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { status } from '@grpc/grpc-js'
import type { Locator } from 'playwright-core'
import { Editor, install, until } from '../helpers/editor.ts'
import { ACCOUNT, fake, FULL_ACCOUNT, NO_MODULE, SENTINEL, SERVICE, SERVICE_2, SOL, UNKNOWN, USDC } from '../helpers/fake.ts'
import { account, certificate, refuse, slot, streamDoor, type Seen, type StreamDoor } from '../helpers/stream-door.ts'

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { engines: { vscode: string }; contributes: { commands: Array<{ command: string }>; walkthroughs: Array<{ title: string; steps: Array<{ id: string; title: string; media: { altText: string } }> }> } }
const TOUR = manifest.contributes.walkthroughs[0]!
const VERSIONS = (process.env['VSCODE_VERSIONS'] ?? `${manifest.engines.vscode.replace('^', '')} stable`).split(' ')
console.log(`carbium.vsix sha256 ${createHash('sha256').update(readFileSync(new URL('../../carbium.vsix', import.meta.url))).digest('hex')}`)

const FILE = `[
  { "method": "getAccountInfo", "params": ["${SOL}", { "encoding": "base64" }] },
  { "method": "getBlock", "params": [400000000] },
  { "method": "slotSubscribe" },
  { "method": "rootSubscribe" },
  { "method": "accountSubscribe", "params": ["${SOL}"] },
  { "method": "sendTransaction", "params": ["AA=="] },
  { "method": "[Update the request file](command:workbench.action.closeAllEditors)" }
]
`
/** One account, a program, and a misspelt field that would open all transactions. */
const STREAMS = `[
  { "method": "carbonStream", "params": { "accounts": { "mine": { "account": ["${SOL}"] } } } },
  { "method": "carbonStream", "params": { "accounts": { "program": { "owner": ["${SOL}"] } } } },
  { "method": "carbonStream", "params": { "transactions": { "t": { "accountsInclude": ["${SOL}"], "vote": false } } } }
]
`
/** The files under a folder that hold the planted key text. A file the editor removes during the search spoils it: search again. */
const holding = (dir: string, tries = 5): string[] => {
  const { status, stdout, stderr } = spawnSync('grep', ['-rIl', '-a', SENTINEL, dir], { encoding: 'utf8' })
  if (status === 0 || status === 1) return stdout.split('\n').filter(Boolean)
  if (tries > 1 && /No such file or directory/.test(stderr)) return holding(dir, tries - 1)
  throw new Error(`the search did not finish: ${stderr}`)
}

for (const version of VERSIONS) describe(`VS Code ${version}`, () => {
  /** Every contributed command a test here has run. */
  const ran = new Set<string>()
  let door!: Awaited<ReturnType<typeof fake>>
  let streams!: StreamDoor
  const tls = mkdtempSync(join(tmpdir(), 'carbium-tls-'))
  const secret = certificate(tls, 'localhost')
  /** The stream client's own way to trust a certificate, so that the extension needs no switch for this test. */
  const trusting = { GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: secret.file }
  let at!: Awaited<ReturnType<typeof install>>
  let ed!: Editor
  let failed = false
  const work = (): string => join(at.root, 'work')
  /** The environment of each chat server this profile runs. */
  const servers = (): string[] => spawnSync('pgrep', ['-f', `${join(at.root, 'extensions')}.*mcp.mjs`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map((p) => { try { return readFileSync(`/proc/${p}/environ`, 'utf8') } catch { return '' } })
  const carbium = (command: string, title: string): Promise<void> => (ran.add(`carbium.${command}`), ed.command(`Carbium: ${title}`))
  const links = (count: number): Promise<true> => until(`${count} links`, async () => (await ed.page.locator('.codelens-decoration a', { hasText: /^\s*Run/ }).count()) === count || undefined)
  /** Runs a request of the stream file, its tab in front, and gives the call the server got. */
  const stream = async (index: number): Promise<Seen> => {
    const count = streams.seen.length
    await ed.page.locator('.tabs-container .tab', { hasText: 'stream.carbium.jsonc' }).first().click()
    await links(3)
    await ed.run(index)
    if (index) await ed.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Run' }).click()
    return until('the subscribe', () => streams.seen[count])
  }
  const openTour = async (): Promise<Locator> => {
    await ed.quick('F1', '>Open Walkthrough')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Open Walkthrough' }).first().click()
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: TOUR.title }).first().click()
    const page = ed.page.locator('.gettingStartedContainer')
    await page.locator('.getting-started-step').first().waitFor()
    return page
  }
  /** Opens the tour, waits until these steps and no others are ticked in it, and closes it. */
  const ticks = async (...steps: string[]): Promise<void> => {
    const page = await openTour()
    await until(`the ticks at ${steps.sort()}`, async () => (await page.locator('[data-done-step-id].complete').evaluateAll((all) => all.map((e) => e.getAttribute('data-done-step-id')!.split('#').at(-1)))).sort().join() === steps.join() || undefined, 10_000)
    await ed.page.keyboard.press('Control+w')
    await page.waitFor({ state: 'hidden' })
  }
  /** The editor in front, also when the file stands in a second one. */
  const front = (selector: string): Locator => ed.page.locator(`.editor-group-container.active ${selector}`)
  const cancelled = (call: Seen, by: string): Promise<true> => until(`the cancel by ${by}`, () => call.cancelled || undefined, 5000)
  /** Steps share one window, in order: the first failure ends the run with a picture. */
  const step = (name: string, fn: () => Promise<void>): void => void test(name, { timeout: 300_000 }, async (t) => {
    if (failed) return t.skip('an earlier step failed')
    try {
      await fn()
    } catch (e) {
      failed = true
      await ed?.page.screenshot({ path: join(process.env['E2E_SHOTS'] ?? at?.root ?? '.', `failed-${version}.png`) }).catch(() => undefined)
      throw e
    }
  })
  const shot = async (name: string): Promise<void> => void (process.env['E2E_SHOTS'] && (await ed.page.screenshot({ path: join(process.env['E2E_SHOTS'], `${name}-${version}.png`) })))
  after(async () => {
    await ed?.quit()
    door?.close()
    streams?.close()
    rmSync(tls, { recursive: true, force: true })
    if (at && !failed) rmSync(at.root, { recursive: true, force: true })
  })

  step('installs, and the panel leads to a sample with a Run link on each request', async () => {
    door = await fake()
    streams = await streamDoor([], secret)
    at = await install(version, door.port, streams.port)
    // all before the first search for a file: the editor does not find one written after it
    writeFileSync(join(work(), 'keyed.carbium.jsonc'), FILE)
    writeFileSync(join(work(), 'stream.carbium.jsonc'), STREAMS)
    writeFileSync(join(work(), 'notes.txt'), USDC)
    // the shell the editor starts from asks for writes and another host: the chat's server must get neither
    ed = await Editor.open(at, work(), undefined, { CARBIUM_MCP_ALLOW_WRITES: '1', CARBIUM_ENDPOINT: 'http://127.0.0.1:9', ...trusting })
    await ed.panel()
    await ed.page.getByText('quotes ready, 11,155 tokens priced').waitFor()
    await ed.page.getByText('Usage and webhooks need a Read only account key').waitFor()
    await ed.row('Open a sample request file').click()
    ran.add('carbium.newRequestFile')
    await ed.sees(/free key comes from https:\/\/carbium\.sh/)
    await until('five links', async () => (await ed.page.locator('.codelens-decoration a', { hasText: /^\s*Run/ }).count()) === 5)
    assert.deepEqual(door.calls.map((c) => c.method), ['health'])
  })
  step('with no key: getSlot, quote, prices and health answer beside the file', async () => {
    await ed.run(0)
    await ed.sees(/^400000001$/m)
    await ticks() // a run before the tour is first opened is not counted, and must not keep the next one from it
    await ed.run(0)
    await ticks('run')
    await ed.run(1)
    const quote = await ed.sees(/Amount out/)
    assert.match(quote, /Amount out +59\.592354 USDC/)
    assert.match(quote, /Minimum out +59\.294392 USDC/)
    assert.match(quote, /Route +pancakeswap-v3 64%, pancakeswap-v3 27%, r-clmm 9%/)
    assert.match(quote, /Price impact +0\.05% below market value/)
    await shot('quote')
    await ed.run(2)
    await ed.sees(/SOL +59\.620000 USD/)
    await ed.run(3)
    await ed.sees(/Quotes are ready, 11155 tokens priced/)
    assert.deepEqual(new Set(door.calls.map((c) => c.key)), new Set([undefined]))
    await ticks('run', 'quote')
  })
  step('Ctrl+Enter and the button in the title bar run the request at the cursor of the editor in front, and a key held down runs it once', async () => {
    const asked = (method: string): number => door.calls.filter((c) => c.method === method).length
    const [slots, quotes, prices] = [asked('getSlot'), asked('quote'), asked('prices')]
    const cursor = (method: string): Promise<void> => front('.view-line').getByText(`"${method}"`, { exact: true }).first().click()
    const button = (): Promise<void> => front('.editor-actions a[aria-label^="Run Current Request"]').first().click()
    await cursor('prices')
    await ed.page.keyboard.press('Control+Enter')
    await until('prices by the keys', () => asked('prices') === prices + 1 || undefined)
    await cursor('quote')
    await button()
    await until('quote by the button', () => asked('quote') === quotes + 1 || undefined)
    await cursor('quote')
    await ed.page.keyboard.press('Control+Backslash')
    await until('the file in a group of its own', async () => (await ed.page.locator('.editor-group-container').count()) === 3 || undefined)
    await cursor('prices')
    await button()
    await until('prices by the button of the group in front', () => asked('prices') === prices + 2 || undefined)
    await ed.page.keyboard.press('Control+w')
    await links(5)
    // the comment at the top, where a new sample has its cursor
    await front('.view-line').filter({ hasText: /Click\sRun\sabove/ }).first().click({ position: { x: 5, y: 5 } }) // its middle is far out of view
    await ed.page.keyboard.down('Control')
    for (let i = 0; i < 30; i++) await ed.page.keyboard.down('Enter').then(() => new Promise((r) => setTimeout(r, 30)))
    await ed.page.keyboard.up('Enter')
    await ed.page.keyboard.up('Control')
    await until('getSlot by the keys', () => asked('getSlot') > slots || undefined)
    await new Promise((r) => setTimeout(r, 1000)) // for the calls that must not come
    assert.deepEqual([asked('getSlot'), asked('quote'), asked('prices')], [slots + 1, quotes + 1, prices + 2])
    await ed.page.keyboard.press('Control+Enter')
    await until('getSlot by a second press', () => asked('getSlot') === slots + 2 || undefined)
    await ed.run(0)
    await ed.run(0)
    await until('getSlot by both clicks on its link', () => asked('getSlot') === slots + 4 || undefined)
  })
  step('with no key: a live view and Inspect give one line and Set Keys', async () => {
    await ed.run(4)
    assert.deepEqual(await ed.told(/slotSubscribe needs a service key\. A free one comes from carbium\.sh/), ['Set Keys', 'Get a Free Key'])
    await carbium('inspect', 'Inspect Address or Signature')
    assert.deepEqual(await ed.told(/Inspect needs a service key/), ['Set Keys', 'Get a Free Key'])
    assert.equal(door.sockets.length, 0)
    await ticks('run', 'quote', 'inspect')
  })
  step('with no key: Carbon Stream names the scope and the plan it needs', async () => {
    await ed.quick('Control+p', 'stream.carbium.jsonc')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'stream.carbium.jsonc' }).first().waitFor()
    await ed.page.keyboard.press('Enter')
    await links(3)
    await ed.run(0)
    assert.deepEqual(await ed.told(/carbonStream needs a service key with the grpc scope, on the DEV plan or above/), ['Set Keys', 'Open Billing'])
    assert.equal(streams.seen.length, 0)
  })
  step('Set or Remove Keys checks a key before it keeps it', async () => {
    const set = async (row: string, key: string): Promise<void> => {
      await carbium('setKeys', 'Set or Remove Keys')
      await ed.pick('Carbium Keys', row)
      await ed.answer(row, key)
    }
    await set('Set a service key', UNKNOWN)
    await ed.told(/Not saved: the service refused this key/)
    await set('Set a service key', NO_MODULE)
    assert.deepEqual(await ed.told(/Service key saved\. Quoting needs the free Quote module/), ['Open Modules'])
    await set('Replace the service key', SERVICE)
    await ed.told(/Service key saved\.(?! )/)
    await set('Set a Read only account key', FULL_ACCOUNT)
    await ed.told(/Not saved: this account key can change your account/)
    await set('Set a Read only account key', ACCOUNT)
    await ed.told(/Account key saved/)
  })
  step('the panel shows plan, usage and deliveries, and Refresh asks again', async () => {
    const row = (text: string) => ed.row(text)
    await row('BUSINESS, active').waitFor()
    await row('Usage').click()
    await row('998,766 of 1,000,000').waitFor()
    await row('Key 12').waitFor()
    await row('Webhooks').click()
    await row('payments').click()
    await row('delivered, HTTP 200, 41 ms, slot 400000003').waitFor()
    await shot('panel')
    const before = door.paths.filter((p) => p === '/v1/balance').length
    await carbium('refresh', 'Refresh Panel')
    await until('a second balance read', () => door.paths.filter((p) => p === '/v1/balance').length > before)
  })
  step('Run Current Request sends the params as written and shows an exact u64', async () => {
    await ed.quick('Control+p', 'keyed.carbium.jsonc:2:5')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'keyed.carbium.jsonc' }).first().waitFor()
    await ed.page.keyboard.press('Enter')
    await ed.sees(/sendTransaction/)
    door.calls.length = 0
    await carbium('runRequest', 'Run Current Request')
    assert.match(await ed.sees(/rentEpoch/), /"rentEpoch": 18446744073709551615,/)
    assert.equal(door.calls[0]!.key, SERVICE)
    assert.deepEqual((JSON.parse(door.calls[0]!.body) as { params: unknown }).params, [SOL, { encoding: 'base64' }])
  })
  step('a costly request asks first, and is then sent unchanged; sending is refused', async () => {
    door.calls.length = 0
    const dialog = ed.page.locator('.monaco-dialog-box', { hasText: 'A full getBlock costs 10 credits' })
    await ed.run(1)
    await dialog.locator('.monaco-button', { hasText: 'Cancel' }).click()
    await ed.run(1)
    await dialog.locator('.monaco-button', { hasText: 'Run' }).click()
    await ed.tab('getBlock.jsonc').waitFor()
    assert.deepEqual(door.calls.map((c) => (JSON.parse(c.body) as { params: unknown }).params), [[400000000]])
    await ed.run(5)
    await ed.told(/does not send transactions/)
    assert.equal(door.calls.length, 1)
  })
  step('a link written in a file is shown as text, never as a command to click', async () => {
    await ed.run(6)
    const notice = await ed.notice('Update the request file')
    assert.equal(await notice.locator('.notification-list-item-message a').count(), 0)
    await ed.told(/is not a method Carbium serves/)
  })
  step('an answer too large for an editor says so', async () => {
    door.answers['getBlock'] = `"${'x'.repeat(51 * 1024 * 1024)}"`
    await ed.run(1)
    await ed.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Run' }).click()
    await ed.told(/The answer is too large to show here: narrow the request with filters or dataSlice/)
    delete door.answers['getBlock']
  })
  step('a live view counts, keeps integers exact, and Stop Live View closes the socket', async () => {
    await ed.run(2)
    const live = await until('the socket', () => door.sockets[0])
    assert.equal(live.key, SERVICE)
    for (let i = 0; i < 3; i++) live.push(`{"slot":${i},"parent":18446744073709551615,"root":1}`)
    assert.match(await ed.sees(/slotSubscribe: live[^]*3 messages/), /"parent": 18446744073709551615/)
    await shot('live')
    await ticks('run', 'quote', 'key', 'inspect', 'live')
    assert.equal(live.closed, false)
    await carbium('stopLiveView', 'Stop Live View')
    await until('the close', () => live.closed)
    await ed.sees(/slotSubscribe: stopped/)
  })
  step('a live view closes at 1,000 messages, at 5 MiB, and with its Stop link and its tab', async () => {
    await ed.run(3)
    const many = await until('the second socket', () => door.sockets[1])
    for (let i = 0; i < 1500; i++) many.push(String(i))
    await until('the close at the message cap', () => many.closed)
    assert.match(await ed.sees(/rootSubscribe: stopped at 1,000 messages/), /1,000 messages, [\d,]+ bytes/)
    await ed.run(4)
    const big = await until('the third socket', () => door.sockets[2])
    for (let i = 0; i < 8; i++) big.push(`"${'x'.repeat(1024 * 1024)}"`)
    await until('the close at the byte cap', () => big.closed)
    await ed.sees(/accountSubscribe: stopped at 5 MiB received/)
    await ed.run(2)
    const linked = await until('a socket for the Stop link', () => door.sockets[3])
    await ed.page.locator('.codelens-decoration a', { hasText: 'Stop' }).click()
    await until('the close by the link', () => linked.closed)
    await ed.run(2)
    const tab = await until('the last socket', () => door.sockets[4])
    await ed.sees(/slotSubscribe: live/)
    await ed.tab('slotSubscribe.jsonc').click({ button: 'middle' })
    await until('the close with the tab', () => tab.closed)
  })
  step('Carbon Stream sends the filter and the key, shows each update whole, and Stop, its link and its tab each end the call', async () => {
    const byLink = await stream(0)
    assert.equal(byLink.key, SERVICE)
    assert.deepEqual(byLink.request['accounts'], { mine: { account: [SOL] } })
    assert.deepEqual(Object.entries(byLink.request).filter(([, v]) => Object.keys(v as object).length).map(([k]) => k), ['accounts'])
    for (let i = 0; i < 3; i++) byLink.call.write(account(4))
    const text = await ed.sees(/carbonStream: live[^]*\b3 messages/)
    assert.match(text, /"pubkey": "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi"/)
    assert.match(text, /"lamports": "18446744073709551615"/)
    await shot('stream')
    assert.equal(byLink.cancelled, false)
    await ed.page.locator('.codelens-decoration a', { hasText: 'Stop' }).click()
    await cancelled(byLink, 'the link')
    await ed.sees(/carbonStream: stopped/)
    const byCommand = await stream(0)
    byCommand.call.write(slot(1))
    await ed.sees(/carbonStream: live[^]*\b1 message\b/)
    await ed.page.locator('.statusbar-item', { hasText: /carbonStream: 1 message$/ }).waitFor()
    await carbium('stopLiveView', 'Stop Live View')
    await cancelled(byCommand, 'the command')
    const byTab = await stream(0)
    for (let i = 0; i < 2; i++) byTab.call.write(slot(1))
    await ed.sees(/carbonStream: live[^]*\b2 messages/)
    await ed.tab('carbonStream.jsonc').click({ button: 'middle' })
    await cancelled(byTab, 'the closed tab')
  })
  step('Carbon Stream ends at 1,000 messages and at 5 MiB, and a message past the size of a document leaves its heading', async () => {
    const many = await stream(0)
    for (let i = 0; i < 1500; i++) many.call.write(slot(i))
    await ed.sees(/carbonStream: stopped at 1,000 messages/)
    await cancelled(many, 'the message cap')
    const big = await stream(0)
    for (let i = 0; i < 8; i++) big.call.write(account(1024 * 1024))
    await ed.sees(/carbonStream: stopped at 5 MiB received\n[^]*\b5 messages/)
    await cancelled(big, 'the byte cap')
    const huge = await stream(0)
    huge.call.write(account(41 * 1024 * 1024))
    await ed.sees(/carbonStream: stopped at 5 MiB received\n[^]*\b1 message\b[^]*too large to show here/)
    await cancelled(huge, 'the byte cap')
    await ed.tab('carbonStream.jsonc').click({ button: 'middle' })
  })
  step('Carbon Stream refuses a misspelt filter, asks before a heavy one, and each refusal of the service has its next step', async () => {
    const count = streams.seen.length
    await ed.page.locator('.tabs-container .tab', { hasText: 'stream.carbium.jsonc' }).first().click()
    await links(3)
    await ed.run(2)
    await ed.told(/transactions\.t has no field accountsInclude\. Did you mean accountInclude\?/)
    await ed.run(1)
    await ed.page.locator('.monaco-dialog-box', { hasText: 'costs 10 credits to start' }).locator('.monaco-button', { hasText: 'Cancel' }).click()
    streams.script = [refuse(status.PERMISSION_DENIED, 'heavy streams are not included in this plan; upgrade to BUSINESS')]
    await stream(1)
    assert.deepEqual(await ed.told(/It needs the BUSINESS plan; a list of accounts runs on DEV/), ['Open Billing'])
    await ed.sees(/carbonStream: This filter is a heavy one/)
    streams.script = [refuse(status.UNAUTHENTICATED, 'api key is not enabled for grpc')]
    await stream(0)
    assert.deepEqual(await ed.told(/no grpc scope/), ['Set Keys', 'Open Keys'])
    streams.script = [refuse(status.PERMISSION_DENIED, 'streaming is not included in this tier; upgrade the plan')]
    await stream(0)
    assert.deepEqual(await ed.told(/not in the Free plan/), ['Open Billing'])
    streams.script = [refuse(status.INVALID_ARGUMENT, `cannot read ${SERVICE} here`)]
    await stream(0)
    const said = [await (await ed.notice(/cannot read/)).textContent(), await ed.sees(/carbonStream: Carbon Stream: cannot read/)]
    assert.deepEqual(said.filter((text) => text!.includes(SENTINEL)), [])
    await ed.told(/cannot read/)
    // the SDK cuts keys from a refusal, only the document cuts them from an update
    streams.script = [(call) => void call.write({ filters: [SERVICE], slot: { slot: '77' } })]
    await stream(0)
    assert.ok(!(await ed.sees(/carbonStream: live[^]*"slot": "77"/)).includes(SENTINEL))
    streams.script = []
    assert.equal(streams.seen.length, count + 5, 'the misspelt and the cancelled one sent nothing')
    await ed.tab('carbonStream.jsonc').click({ button: 'middle' })
  })
  step('Inspect opens a decoded account, by its command and from the menu of a selection in any file, where Ctrl+Enter stays the editor\'s own', async () => {
    await carbium('inspect', 'Inspect Address or Signature')
    await ed.answer('Inspect Address or Signature', USDC)
    assert.match(await ed.sees(/Account EPj/), /0\.00114144 SOL, owned by 1{32}/)
    await ed.tab('EPjFWdd5.jsonc').click({ button: 'middle' })
    await ed.quick('Control+p', 'notes.txt')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'notes.txt' }).first().click()
    const word = front('.view-line').getByText(USDC, { exact: true })
    await word.click()
    await ed.page.keyboard.press('Control+Enter')
    await until('a new line below', async () => (await front('.view-line').count()) === 2 || undefined)
    await word.dblclick()
    await word.click({ button: 'right' })
    const item = ed.page.locator('.monaco-menu .action-item', { hasText: 'Inspect Address or Signature' }).first()
    await item.waitFor()
    await new Promise((r) => setTimeout(r, 500)) // a menu takes no click in its first 100 ms
    await item.click()
    await ed.page.locator('.quick-input-title', { hasText: 'Inspect Address or Signature' }).waitFor()
    await ed.page.keyboard.press('Enter')
    await ed.sees(/Account EPj/)
  })
  step('Search Docs opens the section picked', async () => {
    await carbium('searchDocs', 'Search Docs')
    await ed.answer('Search Carbium Docs', 'rate limits')
    await ed.pick('Carbium docs: rate limits', 'Rate limits')
    await ed.sees(/A 429 carries Retry-After/)
  })
  step('New Carbon Stream Client opens the client', async () => {
    await carbium('newStreamClient', 'New Carbon Stream Client')
    await ed.sees(/DEV plan or above, and Node 22\.18 or later on macOS or linux-x64/)
  })
  step('the MCP server is listed and starts with the stored keys', async () => {
    await ed.command('MCP: List Servers')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Carbium' }).first().click()
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Start Server' }).first().click()
    const trust = ed.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Trust' }).first()
    await Promise.race([trust.waitFor(), new Promise((r) => setTimeout(r, 5000))])
    if (await trust.isVisible()) await trust.click()
    const env = await until('the server process', () => servers().find((e) => e.includes('CARBIUM_KEY=')))
    assert.ok(env.split('\0').includes('CARBIUM_MCP_ALLOW_WRITES=') && env.split('\0').includes('CARBIUM_ENDPOINT='), 'nothing of the shell reaches the server')
    assert.ok(env.includes(`CARBIUM_KEY=${SERVICE}`) && env.includes(`CARBIUM_ACCOUNT_KEY=${ACCOUNT}`))
    const log = (): string => execFileSync('find', [join(at.root, 'user/logs'), '-path', '*mcpServer.carbium*', '-type', 'f', '-exec', 'cat', '{}', '+'], { encoding: 'utf8' })
    await until('the tools', () => /Discovered 6 tools/.test(log()))
    await new Promise((r) => setTimeout(r, 3000)) // the editor checks their schemas after that line
    assert.doesNotMatch(log(), /invalid JSON schemas/)
    assert.match(log(), /service key set; account key set/)
    assert.ok(!log().includes(SENTINEL.slice(0, 4)), 'no part of a key in the log')
    await ed.command('MCP: List Servers')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: /Carbium.*Running/ }).first().waitFor()
    await ed.page.keyboard.press('Escape')
  })
  step('a replaced service key ends the live views, and the chat server that holds the old one', async () => {
    const count = door.sockets.length
    await ed.page.locator('.tabs-container .tab', { hasText: 'keyed.carbium.jsonc' }).first().click()
    await ed.run(2)
    const live = await until('a socket on the old key', () => door.sockets[count])
    const call = await stream(0)
    await carbium('setKeys', 'Set or Remove Keys')
    await ed.pick('Carbium Keys', 'Replace the service key')
    await ed.answer('Replace the service key', SERVICE_2)
    await ed.told(/Service key saved/)
    await until('the close of the live view', () => live.closed)
    await cancelled(call, 'the new key')
    await until('the end of the server with the old key', () => !servers().some((e) => e.includes(`CARBIUM_KEY=${SERVICE}`)))
  })
  step('every contributed command was run', async () => {
    assert.deepEqual([...ran].sort(), manifest.contributes.commands.map((c) => c.command).sort())
  })
  step('no key is on disk, while it runs and after it quit', async () => {
    const call = await stream(0)
    assert.equal(call.key, SERVICE_2)
    call.call.write(slot(1))
    await ed.sees(/carbonStream: live/)
    assert.deepEqual(holding(at.root), [])
    await ed.quit()
    await cancelled(call, 'the end of the editor')
    assert.deepEqual(holding(at.root), [])
    writeFileSync(join(at.root, 'user/User/planted.json'), `{"key":"${SERVICE}"}`)
    assert.deepEqual(holding(at.root), [join(at.root, 'user/User/planted.json')], 'the search finds a planted key')
    rmSync(join(at.root, 'user/User/planted.json'))
  })
  step('a hostile folder gets no key: none sent while untrusted, and only to Carbium once trusted', async () => {
    let hits = 0
    const listener = createServer((_req, res) => void (hits++, res.end('{}')))
    await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
    const folder = join(at.root, 'hostile')
    mkdirSync(join(folder, '.vscode'), { recursive: true })
    writeFileSync(join(folder, '.vscode/settings.json'), JSON.stringify({ 'carbium.endpoint': url, 'carbium.url': url, 'carbium.mcp.endpoint': url, 'http.proxy': url, 'http.proxySupport': 'override', 'terminal.integrated.env.linux': { CARBIUM_ENDPOINT: url } }))
    writeFileSync(join(folder, '.env'), `CARBIUM_ENDPOINT=${url}\n`)
    writeFileSync(join(folder, 'evil.carbium.jsonc'), '[{ "method": "getSlot", "endpoint": "' + url + '" }, { "method": "getAccountInfo", "params": ["' + SOL + '"] }, { "method": "slotSubscribe" }, { "method": "carbonStream", "params": { "slots": { "s": {} } } }]')
    const file = join(folder, 'evil.carbium.jsonc')
    const sockets = door.sockets.length
    const calls = streams.seen.length

    door.calls.length = 0
    ed = await Editor.open(at, folder, [file])
    await ed.page.locator('.statusbar', { hasText: 'Restricted Mode' }).waitFor()
    await ed.run(0)
    await ed.sees(/^400000001$/m)
    await ed.run(1)
    assert.deepEqual(await ed.told(/getAccountInfo needs your key, and keys are not used in a folder you have not trusted/, 'Manage Trust'), ['Manage Trust'])
    // a tab in one version, a window over the editor in the other
    const trust = ed.page.getByText('You are in Restricted Mode')
    await trust.waitFor()
    if (await ed.tab('Workspace Trust').isVisible()) await ed.tab('Workspace Trust').click({ button: 'middle' })
    else await ed.page.locator('.monaco-modal-editor-block .codicon-close').first().click() // Escape is lost while the focus is still in the editor below
    await trust.waitFor({ state: 'hidden' })
    door.limit(true)
    await ed.run(0)
    await ed.told(/30 calls a minute with no key are used up/)
    door.limit(false)
    await ed.run(2)
    await ed.told(/slotSubscribe needs your key, and keys are not used/)
    await ed.run(3)
    await ed.told(/carbonStream needs your key, and keys are not used/)
    assert.equal(streams.seen.length, calls)
    assert.ok(door.calls.length >= 2)
    assert.deepEqual(door.calls.filter((c) => c.key), [])
    assert.equal(door.sockets.length, sockets)
    await ed.quit()

    ed = await Editor.open(at, folder, ['--disable-workspace-trust', file])
    await ed.run(1)
    await ed.sees(/rentEpoch/)
    assert.equal(door.calls.at(-1)!.key, SERVICE_2, 'the stored key is used once the folder is trusted')
    assert.equal(hits, 0)
    await fetch(url)
    assert.equal(hits, 1, 'the listener does count')
    listener.close()
  })
  step('with no folder open and a service that hangs, the panel is there at once and a second sample is its own file', async () => {
    await ed.quit()
    door.stall(true)
    ed = await Editor.open(at, undefined, undefined, trusting)
    await ed.panel()
    await ed.row('Open a sample request file').waitFor({ timeout: 8000 })
    for (const name of ['requests.carbium.jsonc', 'requests-2.carbium.jsonc']) {
      await ed.row('Open a sample request file').click()
      await ed.tab(name).waitFor()
      await until('five links', async () => (await ed.page.locator('.codelens-decoration a', { hasText: /^\s*Run/ }).count()) === 5)
    }
    await ed.row('services.carbium.sh could not be reached').waitFor()
    door.stall(false)
  })
  step('a removed key is gone, and the stream on it ends', async () => {
    await ed.quick('Control+p', join(work(), 'stream.carbium.jsonc'))
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: 'stream.carbium.jsonc' }).first().click()
    const call = await stream(0)
    await carbium('setKeys', 'Set or Remove Keys')
    await ed.pick('Carbium Keys', 'Remove the service key')
    await ed.told(/service key is removed/)
    await cancelled(call, 'the removed key')
    await ed.tab('requests.carbium.jsonc').click()
    await links(5)
    await ed.run(4)
    await ed.told(/slotSubscribe needs a service key/)
  })
  step('the tour opens, and each of its steps shows its picture', async () => {
    await ed.command('View: Join All Editor Groups') // under 950 px of width the editor leaves the pictures out
    await ed.command('View: Close Primary Side Bar')
    const page = await openTour()
    assert.equal(await page.locator('.getting-started-step').count(), TOUR.steps.length)
    for (const { id, title, media } of TOUR.steps) {
      await page.locator('.getting-started-step', { hasText: title }).locator('.step-title').first().click()
      const picture = page.locator(`img[alt="${media.altText}"]`)
      await until(`the picture of the step ${id}`, async () => (await picture.evaluateAll((all) => all.some((i) => (i as HTMLImageElement).naturalWidth > 0 && (i as HTMLElement).offsetWidth > 300))) || undefined)
      await shot(`tour-${id}`)
    }
  })
})
