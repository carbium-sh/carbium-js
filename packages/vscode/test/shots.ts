// Films the real extension in the real editor for the pictures of its page: node test/shots.ts <folder> [scene ...]
// Each scene leaves <folder>/<scene>/f0001.png ..., frames.json with every frame's file and time in ms, and still.png.
// It installs carbium.vsix (pnpm package) as it is, into a fresh profile, and talks to the real service. The panel alone meets the stand-in of the tests, whose numbers are nobody's.
// Scenes 3 and 4 need a service key: SHOTS_KEY_FILE names a file that holds one. It is set before the camera runs. SHOTS_FONTS names a folder with fonts to use; run it under xvfb-run -s '-screen 0 2400x1500x24'.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath } from '@vscode/test-electron'
import type { CDPSession, Page } from 'playwright-core'
import { Editor, install as installOnDoors, until } from './helpers/editor.ts'
import { ACCOUNT, fake, SERVICE } from './helpers/fake.ts'

const [out, ...wanted] = process.argv.slice(2)
if (!out) throw new Error('usage: node test/shots.ts <folder> [scene ...]')
const WIDTH = 960
const HEIGHT = 600
const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const SETTINGS = {
  'workbench.colorTheme': 'Default Dark Modern', 'workbench.startupEditor': 'none', 'workbench.tips.enabled': false, 'workbench.layoutControl.enabled': false, 'workbench.editor.empty.hint': 'hidden',
  'workbench.secondarySideBar.defaultVisibility': 'hidden', 'window.dialogStyle': 'custom', 'window.restoreWindows': 'none', 'window.titleBarStyle': 'native', 'window.customTitleBarVisibility': 'never', 'window.menuBarVisibility': 'hidden', 'window.commandCenter': false, 'window.menuStyle': 'custom', 'window.confirmBeforeClose': 'never',
  'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'extensions.ignoreRecommendations': true, 'security.workspace.trust.startupPrompt': 'never', 'security.workspace.trust.banner': 'never',
  'chat.disableAIFeatures': true, 'chat.commandCenter.enabled': false, 'breadcrumbs.enabled': false, 'git.enabled': false,
  'editor.fontFamily': "'JetBrains Mono', monospace", 'editor.fontSize': 16, 'editor.lineHeight': 24, 'editor.codeLensFontSize': 14, 'editor.minimap.enabled': false, 'editor.cursorBlinking': 'solid', 'editor.renderLineHighlight': 'none',
  'editor.occurrencesHighlight': 'off', 'editor.stickyScroll.enabled': false, 'editor.folding': false, 'editor.glyphMargin': false, 'editor.lineNumbers': 'off', 'editor.guides.indentation': false, 'editor.accessibilitySupport': 'off', 'editor.scrollbar.vertical': 'hidden',
  'editor.scrollbar.horizontal': 'hidden', 'editor.overviewRulerBorder': false, 'editor.hideCursorInOverviewRuler': true, 'editor.padding.top': 10, 'editor.hover.enabled': 'off', 'workbench.hover.delay': 600_000, 'editor.selectionHighlight': false, 'editor.unicodeHighlight.ambiguousCharacters': false, 'editor.detectIndentation': false, 'editor.tabSize': 2, 'editor.overviewRulerLanes': 0, 'editor.matchBrackets': 'never', 'problems.decorations.enabled': false,
}

/** A fresh profile with the .vsix as it ships, its addresses untouched. */
async function install(): Promise<{ exe: string; root: string; work: string }> {
  const exe = await downloadAndUnzipVSCode({ version: process.env['SHOTS_VERSION'] ?? 'stable', cachePath: fileURLToPath(new URL('../.vscode-test', import.meta.url)) })
  const root = mkdtempSync(join(tmpdir(), 'carbium-shots-'))
  const work = join(root, 'demo')
  for (const d of ['user/User', 'extensions', 'demo']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, 'user/User/settings.json'), JSON.stringify(SETTINGS))
  execFileSync(resolveCliPathFromVSCodeExecutablePath(exe), ['--install-extension', process.env['SHOTS_VSIX'] ?? fileURLToPath(new URL('../carbium.vsix', import.meta.url)), '--user-data-dir', join(root, 'user'), '--extensions-dir', join(root, 'extensions')], { stdio: 'pipe', env: { PATH: process.env['PATH'], HOME: root } })
  return { exe, root, work }
}

/** The service key for the live scenes, from a file, so that no editor inherits it in its environment. */
function serviceKey(): string {
  const key = readFileSync(process.env['SHOTS_KEY_FILE'] ?? '', 'utf8').match(/c_serv_\w{16,}/)?.[0]
  if (!key) throw new Error('SHOTS_KEY_FILE holds no service key')
  return key
}
async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const answer = await fetch('https://services.carbium.sh', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': serviceKey() }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return ((await answer.json()) as { result?: unknown }).result
}
/** A plain payment in USDC of the last seconds: its answer is short, and every line of it means something. */
async function freshPayment(): Promise<string> {
  const exchange = 'DeqZejBFrRwWraY4g4besYmibTY1QcV1Fcg6VfoEvn4T'
  for (const s of (await rpc('getSignaturesForAddress', [exchange, { limit: 40 }])) as { signature: string; err: unknown }[]) {
    if (s.err) continue
    const tx = (await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }])) as { meta: { innerInstructions: unknown[] }; transaction: { message: { instructions: unknown[] } } } | null
    if (tx && !tx.meta.innerInstructions.length && tx.transaction.message.instructions.length <= 4) return s.signature
    await new Promise((r) => setTimeout(r, 1500))
  }
  throw new Error('no plain payment found')
}

type Point = { x: number; y: number }

/** The camera and the hand: every picture taken gets the time it is shown for, so the film runs evenly however long a screenshot takes. */
class Film {
  readonly page: Page
  private readonly cdp: CDPSession
  private readonly dir: string
  private readonly frames: { file: string; ms: number }[] = []
  private last: Buffer | undefined
  private at: Point = { x: 560, y: 420 }
  private constructor(page: Page, cdp: CDPSession, dir: string) {
    this.page = page
    this.cdp = cdp
    this.dir = dir
  }

  static async open(page: Page, dir: string, { width, height } = { width: WIDTH, height: HEIGHT }): Promise<Film> {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: (2 * WIDTH) / width, mobile: false })
    // the empty half of a split shows the editor's own mark: it stays out of our pictures
    await page.addStyleTag({ content: '.notifications-toasts,.decorationsOverviewRuler,.action-item:has(>[aria-label^="Unmaximize"]),.activitybar .action-item:has(>[aria-label^="Accounts"]),.activitybar .action-item:has(>[aria-label^="Manage"]),.editor-group-watermark,.editor-group-container.empty>.editor-group-container-toolbar{display:none!important} .monaco-workbench{font-family:Inter,system-ui,sans-serif!important} .no-caret .cursors-layer{display:none!important} .monaco-sash::before,.monaco-sash::after{display:none!important}' })
    await page.evaluate(() => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.id = 'pointer'
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('style', 'position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;overflow:visible;transform-origin:0 0;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))')
      // an arrow, and over a link the pointing hand, its fingertip where the arrow's tip is
      for (const [name, d, move] of [['arrow', 'M1 1 L1 18.2 L5.4 14.3 L8.3 20.9 L11.5 19.5 L8.7 13.1 L14.6 12.6 Z', ''], ['hand', 'M9 1.5c-.9 0-1.6.7-1.6 1.6v9.1l-1.6-1.9c-.6-.7-1.6-.8-2.3-.3-.7.5-.9 1.5-.4 2.3l4 6.2c.8 1.3 2.2 2 3.7 2h3.3c2.5 0 4.5-2 4.5-4.5V10.4c0-.8-.6-1.4-1.4-1.4-.5 0-1 .3-1.2.7-.1-.8-.7-1.3-1.5-1.3-.6 0-1.1.3-1.3.8-.2-.7-.8-1.1-1.4-1.1-.5 0-.9.2-1.2.6V3.1c0-.9-.7-1.6-1.6-1.6z', 'translate(-8.6 -1)']] as const) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        for (const [k, v] of Object.entries({ class: name, d, transform: move, fill: '#fff', stroke: '#111', 'stroke-width': '1.3', 'stroke-linejoin': 'round' })) path.setAttribute(k, v)
        svg.append(path)
      }
      document.body.append(svg)
    })
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    return new Film(page, cdp, dir)
  }
  /** The pointer to its place, and a moment for the editor to come to rest. */
  async ready(at?: Point): Promise<void> {
    await this.put(at ?? this.at)
    await new Promise((r) => setTimeout(r, 3000))
  }

  /** A menu lives in a shadow tree of its own, which the style of the page does not reach. */
  async typeface(): Promise<void> {
    await this.page.evaluate(() => {
      for (const host of document.querySelectorAll('*')) if (host.shadowRoot) host.shadowRoot.append(Object.assign(document.createElement('style'), { textContent: '*:not(.codicon):not([class*=codicon-]){font-family:Inter,sans-serif!important}' }))
    })
    await new Promise((r) => setTimeout(r, 300))
  }
  private async put(p: Point, press = 1): Promise<void> {
    this.at = p
    await this.page.mouse.move(p.x, p.y)
    await this.page.evaluate(([x, y, s]) => {
      const svg = document.getElementById('pointer') as unknown as SVGElement
      svg.style.transform = `translate(${x}px,${y}px) scale(${s})`
      const link = getComputedStyle(document.elementFromPoint(x, y)!).cursor === 'pointer'
      for (const path of svg.querySelectorAll('path')) path.style.display = (path.classList.contains('hand') === link) ? '' : 'none'
    }, [p.x, p.y, press] as const)
  }

  /** One picture, shown for this long. The same picture again only lengthens the one before. */
  async shoot(ms: number): Promise<void> {
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })
    const png = Buffer.from(data, 'base64')
    if (this.last?.equals(png)) {
      this.frames.at(-1)!.ms += ms
      return
    }
    const file = `f${String(this.frames.length + 1).padStart(4, '0')}.png`
    writeFileSync(join(this.dir, file), png)
    this.frames.push({ file, ms })
    this.last = png
  }
  async still(name = 'still'): Promise<void> {
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(this.dir, `${name}.png`), Buffer.from(data, 'base64'))
  }

  /** Moves as a hand does: slow at both ends, on a slight curve, and it takes longer for a longer way. */
  async move(to: Point): Promise<void> {
    const from = this.at
    const way = Math.hypot(to.x - from.x, to.y - from.y)
    const steps = Math.max(10, Math.round(14 + way / 32))
    const bend = { x: -(to.y - from.y) * 0.13, y: (to.x - from.x) * 0.13 }
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const s = t * t * t * (10 - 15 * t + 6 * t * t)
      const curve = 4 * s * (1 - s)
      await this.put({ x: from.x + (to.x - from.x) * s + bend.x * curve * 0.5, y: from.y + (to.y - from.y) * s + bend.y * curve * 0.5 })
      await this.shoot(33)
    }
  }
  /** The same way while the page moves by itself: every picture stands for as long as it took, so what is live keeps its true pace. */
  async moveLive(to: Point, ms = 900): Promise<void> {
    const from = this.at
    const start = Date.now()
    for (let before = start; ; ) {
      const t = Math.min(1, (Date.now() - start) / ms)
      const s = t * t * t * (10 - 15 * t + 6 * t * t)
      const curve = 4 * s * (1 - s) * 0.065
      await this.put({ x: from.x + (to.x - from.x) * s - (to.y - from.y) * curve, y: from.y + (to.y - from.y) * s + (to.x - from.x) * curve })
      await this.shoot(1)
      const now = Date.now()
      this.frames.at(-1)!.ms += now - before - 1
      before = now
      if (t === 1) return
    }
  }
  async click(button: 'left' | 'right' = 'left', count = 1): Promise<void> {
    for (let n = 1; n <= count; n++) {
      await this.put(this.at, 0.86)
      await this.page.mouse.down({ button, clickCount: n })
      await this.shoot(90)
      await this.page.mouse.up({ button, clickCount: n })
      await this.put(this.at, 1)
      if (n < count) await this.shoot(60)
    }
  }
  /** Films what happens by itself, at the pace it happens, until this is true. */
  async watch(done: () => Promise<boolean>, max = 20_000): Promise<void> {
    const start = Date.now()
    for (let before = start; ; ) {
      const over = await done()
      await this.shoot(1)
      const now = Date.now()
      this.frames.at(-1)!.ms += now - before - 1
      before = now
      if (over) return
      if (now - start > max) throw new Error('nothing came')
    }
  }
  /** Types as a hand does: one key, one picture, the time between two keys never quite the same. */
  async type(text: string, ms = 85): Promise<void> {
    for (const [i, c] of [...text].entries()) {
      await this.page.keyboard.type(c)
      await new Promise((r) => setTimeout(r, 120)) // the list follows a moment after the key
      await this.shoot(ms + ((i * 37) % 5) * 14)
    }
  }
  async press(key: string, ms: number, settle = 350): Promise<void> {
    await this.page.keyboard.press(key)
    await new Promise((r) => setTimeout(r, settle))
    await this.shoot(ms)
  }
  end(): void {
    writeFileSync(join(this.dir, 'frames.json'), JSON.stringify(this.frames.map((f) => ({ file: f.file, ms: Math.round(f.ms) })), null, 1))
    console.log(this.dir, this.frames.length, 'pictures,', (this.frames.reduce((sum, f) => sum + f.ms, 0) / 1000).toFixed(1), 's')
  }
}

/** Runs the command with exactly this name: the first hit of the search can be another one. */
async function command(ed: Editor, name: string, asks = false): Promise<void> {
  await ed.quick('F1', `>${name}`)
  await ed.page.locator(`.quick-input-list .monaco-list-row[aria-label^="${name}"]`).first().click()
  if (!asks) await ed.page.locator('.quick-input-widget').waitFor({ state: 'hidden' })
}

/** Pulls a border between two parts of the window to this place. */
async function drag(page: Page, border: string, to: number): Promise<void> {
  const box = await until('the border', async () => (await page.locator(border).first().boundingBox().catch(() => null)) ?? undefined)
  await page.mouse.move(box.x + box.width / 2, 300)
  await page.mouse.down()
  await page.mouse.move(to, 300, { steps: 6 })
  await page.mouse.up()
}

/** Two groups side by side, the left one this wide, and the left one maximized: the file fills the window until an answer opens beside it. */
async function split(ed: Editor, left: number): Promise<void> {
  await command(ed, 'View: Two Columns Editor Layout')
  await drag(ed.page, '.part.editor .monaco-sash.vertical:not(.disabled)', left)
  await ed.page.keyboard.press('Control+1')
  await command(ed, 'View: Toggle Maximize Editor Group')
}

const middle = async (page: Page, selector: string, text?: RegExp): Promise<Point> => {
  const box = (await page.locator(selector, text ? { hasText: text } : {}).first().boundingBox())!
  return { x: Math.round(box.x + box.width * 0.55), y: Math.round(box.y + box.height * 0.6) }
}

const QUOTE_FILE = `// 1 SOL to USDC
[
  {
    "method": "quote",
    "params": {
      "src_mint": "${SOL}",
      "dst_mint": "${USDC}",
      "amount_in": "1000000000",
      "slippage_bps": 50,
      "usd": true
    }
  },

  { "method": "health" },

  { "method": "slotSubscribe" }
]
`

interface Scene { size?: { width: number; height: number }; file: string; text: string | (() => Promise<string>); settings?: object; start?: Point; key?: true; doors?: true; bar?: true; before?: (ed: Editor) => Promise<void>; caret?: boolean; play: (ed: Editor, film: Film) => Promise<void> }
const SCENES: Record<string, Scene> = {
  'scene-1-quote': {
    file: 'swap.carbium.jsonc',
    text: QUOTE_FILE,
    before: (ed) => split(ed, 384),
    async play(ed, film) {
      await film.shoot(900)
      await film.move(await middle(film.page, '.codelens-decoration a', /Run/))
      await film.shoot(260)
      await film.click()
      await film.watch(async () => (await ed.texts()).some((t) => /Amount out/.test(t)))
      await film.shoot(450)
      await film.move({ x: 752, y: 181 })
      await film.shoot(3600)
      await film.still()
    },
  },
  'scene-2-complete': {
    file: 'wallet.carbium.jsonc',
    text: '// What does this wallet hold?\n[\n  \n]\n',
    caret: true,
    start: { x: 700, y: 500 },
    // a word half typed is not valid JSON yet: no red under it
    settings: { 'json.validate.enable': false, 'editor.tokenColorCustomizations': { textMateRules: [{ scope: 'invalid.illegal', settings: { foreground: '#d4d4d4' } }] } },
    before: async (ed) => {
      for (const key of ['Control+1', 'Control+Home', 'ArrowDown', 'ArrowDown', 'End']) await ed.page.keyboard.press(key)
    },
    async play(ed, film) {
      await film.shoot(700)
      await film.press('Control+Space', 1500, 900)
      await film.type('owner')
      await film.shoot(900)
      await film.press('Enter', 60, 600)
      await film.watch(async () => (await film.page.locator('.codelens-decoration a', { hasText: /Run/ }).count()) > 0)
      await film.shoot(900)
      await film.move(await middle(film.page, '.codelens-decoration a', /Run/))
      await film.shoot(2600)
      await film.still()
    },
  },
  'scene-3-live': {
    file: 'live.carbium.jsonc',
    text: '// Every new slot, as it happens\n[\n  { "method": "slotSubscribe" }\n]\n',
    key: true,
    before: (ed) => split(ed, 384),
    async play(ed, film) {
      await film.shoot(1100)
      await film.move(await middle(film.page, '.codelens-decoration a', /Run live/))
      await film.shoot(650)
      await film.click()
      await film.watch(async () => (await ed.texts()).some((t) => /slotSubscribe: live/.test(t)))
      await film.moveLive({ x: 770, y: 420 })
      const start = Date.now()
      await film.watch(async () => Date.now() - start > 4200)
      await film.moveLive(await middle(film.page, '.codelens-decoration a', /Stop/))
      const there = Date.now()
      await film.watch(async () => Date.now() - there > 700)
      await film.click()
      await film.watch(async () => (await ed.texts()).some((t) => /are kept below/.test(t)))
      await film.shoot(350)
      await film.move({ x: 800, y: 330 })
      await film.shoot(2400)
      await film.still()
    },
  },
  'scene-4-inspect': {
    file: 'payments.log',
    text: async () => `invoice 1042: payment sent\n${process.env['SHOTS_SIGNATURE'] ?? (await freshPayment())}\n`,
    key: true,
    before: (ed) => split(ed, 292),
    async play(ed, film) {
      await film.shoot(800)
      await film.move({ x: 172, y: 86 })
      await film.click('left', 2)
      await film.shoot(420)
      await film.click('right')
      await film.page.locator('.monaco-menu .action-item', { hasText: 'Inspect' }).first().waitFor()
      await film.typeface()
      await film.shoot(700)
      await film.move(await middle(film.page, '.monaco-menu .action-item', /Inspect Address or Signature/))
      await film.shoot(420)
      await film.click()
      await film.page.locator('.quick-input-title', { hasText: 'Inspect Address or Signature' }).waitFor()
      await new Promise((r) => setTimeout(r, 400))
      await film.shoot(1300)
      await film.press('Enter', 60, 0)
      await film.watch(async () => (await ed.texts()).some((t) => /Slot \d+/.test(t)))
      await film.shoot(500)
      await film.move({ x: 780, y: 236 })
      await film.shoot(3800)
      await film.still()
    },
  },
  'scene-5-panel': {
    file: 'swap.carbium.jsonc',
    text: QUOTE_FILE,
    doors: true,
    bar: true,
    // the panel's type is small: a smaller window shown larger makes it read
    size: { width: 800, height: 500 },
    settings: { 'editor.fontSize': 14, 'editor.lineHeight': 21, 'editor.codeLensFontSize': 12 },
    start: { x: 640, y: 440 },
    async before(ed) {
      await ed.panel()
      await drag(ed.page, '.monaco-sash.vertical:not(.disabled)', 546)
    },
    async play(ed, film) {
      await film.shoot(900)
      for (const row of ['Usage', 'Webhooks', 'payments']) {
        const at = (await film.page.locator('.pane-body .monaco-list-row', { hasText: new RegExp(`^${row}`) }).first().boundingBox())!
        await film.move({ x: 62 + (row === 'payments' ? 8 : 0), y: Math.round(at.y + at.height * 0.55) })
        await film.shoot(160)
        await film.click()
        await new Promise((r) => setTimeout(r, 600))
        await film.shoot(700)
      }
      await film.move({ x: 300, y: 400 })
      await film.shoot(3400)
      await film.still()
    },
  },
}

for (const [name, scene] of Object.entries(SCENES)) {
  if (wanted.length && !wanted.includes(name)) continue
  const door = scene.doors ? await fake() : undefined
  const at = door ? await installOnDoors('stable', door.port, door.port).then((x) => ({ ...x, work: join(x.root, 'work') })) : await install()
  if (door) writeFileSync(join(at.root, 'user/User/settings.json'), JSON.stringify({ ...SETTINGS, ...scene.settings }))
  let ed: Editor | undefined
  try {
    const text = typeof scene.text === 'string' ? scene.text : await scene.text()
    writeFileSync(join(at.work, scene.file), text)
    const fonts: Record<string, string> = {}
    if (process.env['SHOTS_FONTS']) {
      fonts['FONTCONFIG_FILE'] = join(at.root, 'fonts.conf')
      const alias = ['system-ui', 'sans-serif', 'Ubuntu', 'Droid Sans'].map((f) => `<match target="pattern"><test name="family"><string>${f}</string></test><edit name="family" mode="assign" binding="strong"><string>Inter</string></edit></match>`).join('')
      writeFileSync(fonts['FONTCONFIG_FILE'], `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>${process.env['SHOTS_FONTS']}</dir><dir>/usr/share/fonts</dir><cachedir>${join(at.root, 'fontcache')}</cachedir>${alias}<match target="font"><edit name="rgba" mode="assign"><const>none</const></edit><edit name="antialias" mode="assign"><bool>true</bool></edit><edit name="hintstyle" mode="assign"><const>hintnone</const></edit></match></fontconfig>`)
    }
    ed = await Editor.open(at, at.work, ['--disable-workspace-trust', join(at.work, scene.file)], fonts)
    if (/"method"/.test(text)) await until('the Run link', async () => (await ed!.page.locator('.codelens-decoration a', { hasText: /Run/ }).count()) > 0 || undefined)
    for (const [kind, key] of door ? [['Read only account', ACCOUNT], ['service', SERVICE]] as const : scene.key ? [['service', serviceKey()]] as const : []) {
      if (!/\.jsonc$/.test(scene.file)) await ed.panel() // wakes the extension
      await command(ed, 'Carbium: Set or Remove Keys', true)
      await ed.pick('Carbium Keys', `Set a ${kind} key`)
      await until('the box for the key', async () => (await ed!.page.locator('.quick-input-widget input[type=password]').isVisible()) || undefined)
      await ed.type(key)
      await ed.page.keyboard.press('Enter')
      await ed.page.locator('.quick-input-widget').waitFor({ state: 'hidden' })
      await new Promise((r) => setTimeout(r, 1500))
      await command(ed, 'Notifications: Clear All Notifications')
    }
    // hidden only now: Editor.open waits for the activity bar
    if (!scene.bar) writeFileSync(join(at.root, 'user/User/settings.json'), JSON.stringify({ ...SETTINGS, ...scene.settings, 'workbench.activityBar.location': 'hidden' }))
    if (!scene.bar) await ed.page.locator('.monaco-workbench .activitybar').waitFor({ state: 'hidden' })
    if (!scene.bar && await ed.page.locator('.part.sidebar').isVisible()) await ed.page.keyboard.press('Control+b')
    const film = await Film.open(ed.page, join(out, name), scene.size)
    if (!scene.caret) await ed.page.evaluate(() => document.body.classList.add('no-caret'))
    await scene.before?.(ed)
    await film.ready(scene.start)
    await scene.play(ed, film)
    film.end()
  } catch (e) {
    await ed?.page.screenshot({ path: join(out, `failed-${name}.png`) }).catch(() => undefined)
    throw e
  } finally {
    await ed?.quit()
    door?.close()
    rmSync(at.root, { recursive: true, force: true })
  }
}
process.exit()
