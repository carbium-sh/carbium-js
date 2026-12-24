import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { Editor, install, until } from '../helpers/editor.ts'
import { ACCOUNT, fake, FULL_ACCOUNT, NO_MODULE, SENTINEL, SERVICE, SERVICE_2, SOL, UNKNOWN, USDC } from '../helpers/fake.ts'

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { engines: { vscode: string }; contributes: { commands: Array<{ command: string }> } }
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
  let at!: Awaited<ReturnType<typeof install>>
  let ed!: Editor
  let failed = false
  const work = (): string => join(at.root, 'work')
  /** The environment of each chat server this profile runs. */
  const servers = (): string[] => spawnSync('pgrep', ['-f', `${join(at.root, 'extensions')}.*mcp.mjs`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map((p) => { try { return readFileSync(`/proc/${p}/environ`, 'utf8') } catch { return '' } })
  const carbium = (command: string, title: string): Promise<void> => (ran.add(`carbium.${command}`), ed.command(`Carbium: ${title}`))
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
    if (at && !failed) rmSync(at.root, { recursive: true, force: true })
  })

  step('installs, and the panel leads to a sample with a Run link on each request', async () => {
    door = await fake()
    at = await install(version, door.port)
    // the shell the editor starts from asks for writes and another host: the chat's server must get neither
    ed = await Editor.open(at, work(), undefined, { CARBIUM_MCP_ALLOW_WRITES: '1', CARBIUM_ENDPOINT: 'http://127.0.0.1:9' })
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
  })
  step('with no key: a live view and Inspect give one line and Set Keys', async () => {
    await ed.run(4)
    assert.deepEqual(await ed.told(/slotSubscribe needs a service key\. A free one comes from carbium\.sh/), ['Set Keys', 'Get a Free Key'])
    await carbium('inspect', 'Inspect Address or Signature')
    assert.deepEqual(await ed.told(/Inspect needs a service key/), ['Set Keys', 'Get a Free Key'])
    assert.equal(door.sockets.length, 0)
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
    writeFileSync(join(work(), 'keyed.carbium.jsonc'), FILE)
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
  step('Inspect opens a decoded account', async () => {
    await carbium('inspect', 'Inspect Address or Signature')
    await ed.answer('Inspect Address or Signature', USDC)
    assert.match(await ed.sees(/Account EPj/), /0\.00114144 SOL, owned by 1{32}/)
  })
  step('Search Docs opens the section picked', async () => {
    await carbium('searchDocs', 'Search Docs')
    await ed.answer('Search Carbium Docs', 'rate limits')
    await ed.pick('Carbium docs: rate limits', 'Rate limits')
    await ed.sees(/A 429 carries Retry-After/)
  })
  step('New Carbon Stream Client opens the client', async () => {
    await carbium('newStreamClient', 'New Carbon Stream Client')
    await ed.sees(/DEV plan or above, and Node on macOS or linux-x64/)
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
    await until('the tools', () => /Discovered 5 tools/.test(log()))
    await new Promise((r) => setTimeout(r, 3000)) // the editor checks their schemas after that line
    assert.doesNotMatch(log(), /invalid JSON schemas/)
    assert.match(log(), /service key set; account key set/)
    assert.ok(!log().includes(SENTINEL.slice(0, 4)), 'no part of a key in the log')
    await ed.command('MCP: List Servers')
    await ed.page.locator('.quick-input-list .monaco-list-row', { hasText: /Carbium.*Running/ }).first().waitFor()
    await ed.page.keyboard.press('Escape')
  })
  step('a replaced service key ends the live view, and the chat server that holds the old one', async () => {
    const count = door.sockets.length
    await ed.page.locator('.tabs-container .tab', { hasText: 'keyed.carbium.jsonc' }).first().click()
    await ed.run(2)
    const live = await until('a socket on the old key', () => door.sockets[count])
    await carbium('setKeys', 'Set or Remove Keys')
    await ed.pick('Carbium Keys', 'Replace the service key')
    await ed.answer('Replace the service key', SERVICE_2)
    await ed.told(/Service key saved/)
    await until('the close of the live view', () => live.closed)
    await until('the end of the server with the old key', () => !servers().some((e) => e.includes(`CARBIUM_KEY=${SERVICE}`)))
  })
  step('every contributed command was run', async () => {
    assert.deepEqual([...ran].sort(), manifest.contributes.commands.map((c) => c.command).sort())
  })
  step('no key is on disk, while it runs and after it quit', async () => {
    assert.deepEqual(holding(at.root), [])
    await ed.quit()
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
    writeFileSync(join(folder, 'evil.carbium.jsonc'), '[{ "method": "getSlot", "endpoint": "' + url + '" }, { "method": "getAccountInfo", "params": ["' + SOL + '"] }, { "method": "slotSubscribe" }]')
    const file = join(folder, 'evil.carbium.jsonc')
    const sockets = door.sockets.length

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
    ed = await Editor.open(at, undefined)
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
  step('a removed key is gone', async () => {
    await carbium('setKeys', 'Set or Remove Keys')
    await ed.pick('Carbium Keys', 'Remove the service key')
    await ed.told(/service key is removed/)
    await ed.run(4)
    await ed.told(/slotSubscribe needs a service key/)
  })
})
