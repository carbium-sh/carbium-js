import * as vscode from 'vscode'
import type { Keys } from './keys.ts'

interface CursorMcp {
  registerServer(config: { name: string; server: { command: string; args: string[]; env: Record<string, string> } }): void
  unregisterServer(name: string): void
}

/** The server inherits the editor's environment: what a shell set there must not switch writes on, name another host or bring a key. */
const ENV = { ELECTRON_RUN_AS_NODE: '1', CARBIUM_KEY: '', CARBIUM_ACCOUNT_KEY: '', CARBIUM_MCP_ALLOW_WRITES: '', CARBIUM_ENDPOINT: '', CARBIUM_DASHBOARD_URL: '', CARBIUM_DCA_URL: '', CARBIUM_TOKENS_URL: '', CARBIUM_DOCS_URLS: '' }

/**
 * Offers the bundled MCP server to the editor's AI chat. The server listed holds no key, because the editor keeps the
 * list on disk: the keys join only when the editor starts the server, and without them it answers the keyless calls.
 */
export function registerMcp(context: vscode.ExtensionContext, keys: Keys): void {
  const setting = (): string | undefined => vscode.workspace.getConfiguration('carbium').get<string>('mcp.enabled')
  const args = [vscode.Uri.joinPath(context.extensionUri, 'dist', 'mcp.mjs').fsPath, '--carbium-sh-only']
  const changed = new vscode.EventEmitter<void>()
  context.subscriptions.push(changed, vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('carbium.mcp') && changed.fire()))

  const own = (vscode as unknown as { cursor?: { mcp?: CursorMcp } }).cursor?.mcp
  if (own) {
    // Such an editor may carry Carbium's own plugin with the same server: only an explicit yes adds this one. It has no
    // step at the start of a server, and does not say where it keeps what it is given, so it is given no key.
    let listed = false
    const publish = (on: boolean): void => {
      if (listed) own.unregisterServer('carbium')
      listed = on
      if (listed) own.registerServer({ name: 'carbium', server: { command: process.execPath, args, env: ENV } })
    }
    context.subscriptions.push(changed.event(() => publish(setting() === 'on')), { dispose: () => publish(false) })
    publish(setting() === 'on')
    return
  }
  if (!vscode.lm?.registerMcpServerDefinitionProvider) return
  // A running server still holds the keys of before. Another version makes the editor drop it; an older editor keeps it
  // until the server leaves the list, so it leaves for a moment.
  let round = 0
  let away: ReturnType<typeof setTimeout> | undefined
  const back = (): void => {
    away = undefined
    changed.fire()
  }
  const again = (): void => {
    round++
    clearTimeout(away)
    away = setTimeout(back, 2000)
    changed.fire()
  }
  context.subscriptions.push(context.secrets.onDidChange(again), vscode.workspace.onDidGrantWorkspaceTrust(again), vscode.lm.registerMcpServerDefinitionProvider('carbium', {
    onDidChangeMcpServerDefinitions: changed.event,
    provideMcpServerDefinitions: () => (setting() === 'off' || away ? [] : [new vscode.McpStdioServerDefinition('Carbium', process.execPath, args, ENV, `${context.extension.packageJSON.version}+${round}`)]),
    resolveMcpServerDefinition: async (server) => {
      const [service, account] = vscode.workspace.isTrusted ? await Promise.all([keys.get('service'), keys.get('account')]) : []
      ;(server as vscode.McpStdioServerDefinition).env = { ...ENV, CARBIUM_KEY: service ?? '', CARBIUM_ACCOUNT_KEY: account ?? '' }
      return server
    },
  }))
}
