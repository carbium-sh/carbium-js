import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath } from '@vscode/test-electron'
import { chromium, type Locator, type Page } from 'playwright-core'

const VSIX = fileURLToPath(new URL('../../carbium.vsix', import.meta.url))
const WAIT = 60_000
/** Without the variables of an editor this may be started from: with them its command line installs into that real editor. And with no proxy: the doors are local. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VSCODE|ELECTRON|XDG)_|^(grpc|https?)_proxy$/i.test(k)))

/** A fresh profile with the .vsix installed by the editor's own command line, its public hosts pointed at the local doors. */
export async function install(version: string, port: number, streamPort: number): Promise<{ exe: string; root: string }> {
  const exe = await downloadAndUnzipVSCode({ version, cachePath: fileURLToPath(new URL('../../.vscode-test', import.meta.url)) })
  const root = mkdtempSync(join(tmpdir(), 'carbium-e2e-'))
  for (const d of ['user/User', 'extensions', 'work']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, 'user/User/settings.json'), JSON.stringify({ 'workbench.startupEditor': 'none', 'window.dialogStyle': 'custom', 'window.restoreWindows': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'security.workspace.trust.startupPrompt': 'never', 'security.workspace.trust.banner': 'never', 'editor.minimap.enabled': false, 'editor.accessibilitySupport': 'off', 'window.confirmBeforeClose': 'never', 'chat.commandCenter.enabled': false, 'workbench.secondarySideBar.defaultVisibility': 'hidden' }))
  execFileSync(resolveCliPathFromVSCodeExecutablePath(exe), ['--install-extension', VSIX, '--user-data-dir', join(root, 'user'), '--extensions-dir', join(root, 'extensions')], { stdio: 'pipe', env: { ...ENV, HOME: root } })
  const dist = join(root, 'extensions', readdirSync(join(root, 'extensions')).find((d) => d.startsWith('carbium.carbium-'))!, 'dist')
  for (const file of readdirSync(dist).filter((f) => /\.[cm]js$/.test(f))) {
    const code = readFileSync(join(dist, file), 'utf8')
    const local = code.replace(/(https:\/\/)?services\.carbium\.sh:9443/g, `localhost:${streamPort}`).replace(/(http|ws)s:\/\/(services\.)?carbium\.sh(?=[`'"/])/g, `$1://127.0.0.1:${port}`)
    // a test that dials the real service would spend, and could pass for the wrong reason
    if (local === code && /^(extension|stream|mcp)\./.test(file)) throw new Error(`no address to point at the local door in ${file}`)
    if (/services\.carbium\.sh:|:\/\/services\.carbium\.sh/.test(local)) throw new Error(`${file} still names the real service`)
    writeFileSync(join(dist, file), local)
  }
  return { exe, root }
}

export class Editor {
  readonly page: Page
  readonly quit: () => Promise<void>
  constructor(page: Page, quit: () => Promise<void>) {
    this.page = page
    this.quit = quit
  }

  static async open(at: { exe: string; root: string }, folder: string | undefined, args: string[] = ['--disable-workspace-trust'], extra: Record<string, string> = {}): Promise<Editor> {
    const user = join(at.root, 'user')
    const ports = join(user, 'DevToolsActivePort')
    if (existsSync(ports)) writeFileSync(ports, '')
    const env = { ...ENV, ...extra, HOME: at.root, TMPDIR: at.root }
    const child = spawn(at.exe, ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--remote-debugging-port=0', `--user-data-dir=${user}`, `--extensions-dir=${join(at.root, 'extensions')}`, ...args, ...(folder ? [folder] : [])], { stdio: 'ignore', env, detached: true })
    const gone = new Promise<void>((r) => child.once('exit', () => r()))
    const port = await until('the debugging port', () => (existsSync(ports) ? readFileSync(ports, 'utf8').split('\n')[0] : undefined))
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    const page = await until('the window', async () => browser.contexts()[0]!.pages().find((p) => p.url().includes('workbench')))
    page.setDefaultTimeout(WAIT)
    await page.locator('.monaco-workbench .activitybar').waitFor()
    return new Editor(page, async () => {
      await page.keyboard.press('Control+q').catch(() => undefined)
      await Promise.race([gone, new Promise((r) => setTimeout(r, 15_000))])
      try { process.kill(-child.pid!, 'SIGKILL') } catch { /* it left by itself */ }
      await browser.close().catch(() => undefined)
    })
  }

  async type(text: string): Promise<void> {
    const input = this.page.locator('.quick-input-widget:visible .quick-input-filter input, .quick-input-widget:visible .quick-input-box input').first()
    await input.fill(text)
  }
  /** Opens the quick input with this key and fills it. The key is pressed again when a box still closing swallowed it. */
  async quick(key: string, text: string): Promise<void> {
    await until(`the box of ${key}`, async () => {
      await this.page.keyboard.press('Escape')
      await this.page.locator('.quick-input-widget').waitFor({ state: 'hidden', timeout: 2000 }).catch(() => undefined)
      await this.page.keyboard.press(key)
      return this.page.locator('.quick-input-widget').waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => undefined)
    })
    await this.type(text)
  }
  async command(title: string): Promise<void> {
    await this.quick('F1', `>${title}`)
    await this.page.locator('.quick-input-list .monaco-list-row').filter({ hasText: title.replace(/^.*?: /, '') }).first().waitFor()
    await this.page.keyboard.press('Enter')
  }
  async answer(title: string, text: string): Promise<void> {
    await this.page.locator('.quick-input-title', { hasText: title }).waitFor()
    await this.type(text)
    await this.page.keyboard.press('Enter')
  }
  async pick(title: string, row: string): Promise<void> {
    await this.page.locator('.quick-input-title', { hasText: title }).waitFor()
    await this.page.locator('.quick-input-list .monaco-list-row', { hasText: row }).first().click()
  }
  /** Runs the request with this position in the file through its link. */
  async run(index: number): Promise<void> {
    await this.page.locator('.codelens-decoration a', { hasText: /^\s*Run/ }).nth(index).click()
  }
  /** Waits until the text of an open editor matches. */
  async sees(pattern: RegExp): Promise<string> {
    return until(`an editor with ${pattern}`, async () => (await this.texts()).find((t) => pattern.test(t)))
  }
  async texts(): Promise<string[]> {
    return this.page.locator('.editor-instance .view-lines').evaluateAll((all) => all.map((lines) => [...lines.children].sort((a, b) => parseFloat((a as HTMLElement).style.top) - parseFloat((b as HTMLElement).style.top)).map((l) => l.textContent).join('\n').replace(/\u00a0/g, ' ')))
  }
  /** A notification in the list behind the bell, which keeps it until it is cleared. A toast fades, and the editor never shows a fourth one within 800 ms. */
  async notice(text: string | RegExp): Promise<Locator> {
    const notice = this.page.locator('.notifications-center .notification-list-item', { hasText: text }).first()
    return until(`a notification with ${text}`, async () => {
      if (await notice.isVisible()) return notice
      // opened again if it closed: a dialog that just went gives the focus back to the editor, which closes the list
      if (!(await this.page.locator('.notifications-center').isVisible())) await this.page.locator('[id="status.notifications"] a').click()
    })
  }
  /** Waits for a notification, returns its buttons, and dismisses it. */
  async told(text: RegExp, press?: string): Promise<string[]> {
    const notice = await this.notice(text)
    const buttons = (await notice.locator('.monaco-button').allTextContents()).map((s) => s.trim()).filter(Boolean)
    if (press) await notice.locator('.monaco-button', { hasText: press }).click()
    else await this.page.locator('.notifications-center .codicon-notifications-clear-all').click()
    await notice.waitFor({ state: 'hidden' })
    return buttons
  }
  row(text: string): Locator {
    return this.page.locator('.pane-body .monaco-list-row', { hasText: text }).first()
  }
  async panel(): Promise<void> {
    await this.page.locator('.activitybar .action-item a[aria-label^="Carbium"]').click()
    // the view moves while a new window lays itself out: a click would land on another row
    let last = ''
    await until('the panel to stand still', async () => {
      const now = JSON.stringify(await this.row('Search the docs').boundingBox({ timeout: 1000 }).catch(() => undefined))
      await new Promise((r) => setTimeout(r, 500))
      return now !== undefined && now === last ? true : void (last = now ?? '')
    })
  }
  tab(name: string): Locator {
    return this.page.locator('.tabs-container .tab', { hasText: name }).first()
  }
}

export async function until<T>(what: string, look: () => T | undefined | Promise<T | undefined>, ms = WAIT): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await look()
    if (v) return v
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}`)
    await new Promise((r) => setTimeout(r, 150))
  }
}
