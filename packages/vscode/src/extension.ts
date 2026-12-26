import { DEFAULT_DOCS_URLS, DocsIndex } from '@carbium/mcp'
import { isCarbiumError } from '@carbium/sdk'
import * as vscode from 'vscode'
import { checkFilters } from './filters.ts'
import { checkKey, Keys, SHAPE, type Kind } from './keys.ts'
import { registerMcp } from './mcp.ts'
import { Panel } from './panel.ts'
import { answer, inspected, liveText, summary } from './render.ts'
import { parseRequests, requestAt, SAMPLE, STREAM_CLIENT, type Request } from './requests.ts'
import { call, costQuestion, explain, isLive, LiveView, needsKey, notOffered, redactor, type Action, type Refusal } from './service.ts'
import type { View } from './view.ts'

const SCHEME = 'carbium'
const FILES: vscode.DocumentSelector = { pattern: '**/*.carbium.jsonc' }
const TRUST = 'workbench.trust.manage'
const MAX_ANSWER = 50 * 1024 * 1024 // the editor hands no larger document to an extension
const LINKS: Record<Exclude<Action, 'keys' | 'trust'>, [label: string, url: string]> = {
  'free-key': ['Get a Free Key', 'https://carbium.sh'],
  'service-keys': ['Open Keys', 'https://carbium.sh'],
  modules: ['Open Modules', 'https://carbium.sh/modules'],
  account: ['Open Account', 'https://carbium.sh/account'],
  plans: ['Open Billing', 'https://carbium.sh/billing'],
}

/** Text for a message. The editor turns [text](command:...) there into a link that runs the command, and some of it comes from a file. */
const plain = (text: string): string => redactor.text(text).replace(/\]\(/g, '] (')

export function activate(context: vscode.ExtensionContext): void {
  const keys = new Keys(context.secrets)
  const panel = new Panel(keys)
  const docs = new DocsIndex({ urls: DEFAULT_DOCS_URLS.filter((url) => url.startsWith('https://carbium.sh/')) })
  const texts = new Map<string, string>()
  const views = new Map<string, View>()
  const textChanged = new vscode.EventEmitter<vscode.Uri>()
  const lensesChanged = new vscode.EventEmitter<void>()
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left)
  status.command = 'carbium.stopLiveView'

  /** The key for a request: none in a folder that is not trusted. */
  const serviceKey = async (): Promise<string | undefined> => (vscode.workspace.isTrusted ? keys.get('service') : undefined)

  async function refuse(refusal: Refusal): Promise<void> {
    const links = refusal.actions.flatMap((a) => (a === 'keys' || a === 'trust' ? [] : [LINKS[a]]))
    const buttons = [...(refusal.actions.includes('keys') ? ['Set Keys'] : []), ...(refusal.actions.includes('trust') ? ['Manage Trust'] : []), ...links.map(([label]) => label)]
    const picked = await vscode.window.showWarningMessage(plain(refusal.text), ...buttons)
    if (picked === 'Set Keys') await setKeys()
    if (picked === 'Manage Trust') await vscode.commands.executeCommand(TRUST)
    const link = links.find(([label]) => label === picked)
    if (link) await vscode.env.openExternal(vscode.Uri.parse(link[1]))
  }
  const missingKey = (what: string): Refusal => (vscode.workspace.isTrusted ? needsKey(what) : { text: `${what} needs your key, and keys are not used in a folder you have not trusted.`, actions: ['trust'] })

  function put(uri: vscode.Uri, text: string): void {
    // one block of a live stream can be tens of MiB
    texts.set(uri.toString(), text.length > MAX_ANSWER ? `${/^(\/\/.*\n)*/.exec(text)![0]}// These messages are too large to show here: a narrower filter makes them smaller.\n` : text)
    textChanged.fire(uri)
  }
  /** Shows a read only document beside the editor, in the column earlier answers use. */
  async function show(name: string, id: string, text: string): Promise<vscode.Uri> {
    if (text.length > MAX_ANSWER) throw new Error('The answer is too large to show here: narrow the request with filters or dataSlice.')
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${name}`, query: id })
    put(uri, text)
    const column = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === SCHEME))?.viewColumn
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { viewColumn: column ?? vscode.ViewColumn.Beside, preserveFocus: true, preview: false })
    return uri
  }
  /** Ticks steps of the tour, which does not count a run by a link: that has arguments. On and off again: a state that is on before the tour is first opened is never counted. */
  async function done(...steps: Array<'ran' | 'quoted' | 'watched'>): Promise<void> {
    for (const step of steps) for (const on of [true, false]) await vscode.commands.executeCommand('setContext', `carbium.${step}`, on)
  }
  const busy = <T>(title: string, work: () => Promise<T>): Thenable<T> => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Carbium: ${title}` }, work)

  async function live(method: LiveView['method'] | 'carbonStream', params: unknown, id: string): Promise<void> {
    // loaded on its first use, and before the key is read: a key replaced during the load would miss this view
    const StreamView = method === 'carbonStream' ? (await import('./stream.ts')).StreamView : undefined
    const apiKey = await serviceKey()
    if (!apiKey) return refuse(missingKey(method))
    const key = vscode.Uri.from({ scheme: SCHEME, path: `/${method}.jsonc`, query: id }).toString()
    views.get(key)?.stop()
    let timer: ReturnType<typeof setTimeout> | undefined
    let uri: vscode.Uri | undefined
    let told = false
    const draw = (): void => {
      timer = undefined
      if (uri && view && views.get(key) === view) put(uri, liveText(view))
      const open = [...views.values()].filter((v) => v.ended === undefined)
      const count = open.reduce((sum, v) => sum + v.messages, 0)
      if (view?.messages && !told) {
        told = true
        void done('ran', 'watched')
      }
      status.text = `$(circle-slash) ${open.length === 1 ? open[0]!.method : `${open.length} live views`}: ${count} ${count === 1 ? 'message' : 'messages'}`
      status.tooltip = 'Carbium: stop the live view'
      if (open.length) status.show()
      else status.hide()
    }
    let view: View | undefined // the socket reports its state before the constructor returns
    const changed = (): void => {
      if (view?.ended !== undefined) lensesChanged.fire()
      timer ??= setTimeout(draw, 250)
    }
    const refused = (refusal: Refusal): void => void refuse(refusal)
    view = method === 'carbonStream' ? new StreamView!(params, apiKey, changed, refused) : new LiveView(method, params, apiKey, changed, refused)
    views.set(key, view)
    try {
      uri = await show(`${method}.jsonc`, id, liveText(view))
    } catch (e) {
      view.stop() // no tab, so nothing else would end it
      views.delete(key)
      await refuse(explain(e, method))
    }
    draw()
  }

  async function run(request: Request, id: string): Promise<void> {
    const { method, params } = request
    const refused = notOffered(method) ?? (method === 'carbonStream' ? checkFilters(params) : undefined)
    if (refused) return refuse({ text: refused, actions: [] })
    const question = costQuestion(method, params)
    if (question && (await vscode.window.showWarningMessage(plain(question), { modal: true }, 'Run')) !== 'Run') return
    if (isLive(method)) return live(method, params, id)
    try {
      const result = await busy(method, async () => call(method, params, await serviceKey()))
      await show(`${method}.jsonc`, id, answer(summary(method, result, params), result))
      void done('ran', ...(method === 'quote' ? ['quoted' as const] : []))
    } catch (e) {
      const refusal = explain(e, method)
      await refuse(!vscode.workspace.isTrusted && isCarbiumError(e) && e.reason === 'KEY_REQUIRED' && (await keys.get('service')) ? missingKey(method) : refusal)
    }
  }

  /** What the keys or the button last ran, and when: a key held down comes again and again, and each call can spend credits. */
  let last = { id: '', at: 0 }
  /** Run links give the request's start. The button in the title bar gives its group instead: then, as with the keys, the cursor says which. */
  async function runAt(uri?: vscode.Uri, start?: unknown): Promise<void> {
    // the one in front first: a file open in two groups has a cursor in each
    const shows = (e?: vscode.TextEditor): boolean => e?.document.uri.toString() === uri?.toString()
    const editor = !uri || shows(vscode.window.activeTextEditor) ? vscode.window.activeTextEditor : vscode.window.visibleTextEditors.find(shows)
    const document = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document
    if (!document || !vscode.languages.match(FILES, document)) return void vscode.window.showInformationMessage('Open a .carbium.jsonc file and put the cursor in a request. New Request File makes one.')
    const { requests, errorAt } = parseRequests(document.getText())
    if (errorAt !== undefined) return refuse({ text: `Not run: fix the JSON on line ${document.positionAt(errorAt).line + 1} first.`, actions: [] })
    const link = typeof start === 'number'
    const index = link ? requests.findIndex((r) => r.start === start) : requestAt(document.getText(), editor ? document.offsetAt(editor.selection.active) : 0)
    if (index < 0) return void vscode.window.showInformationMessage('Put the cursor in a request first.')
    const id = `${index + 1} ${document.uri.toString()}`
    if (!link) {
      const held = last.id === id && Date.now() - last.at < 700
      last = { id, at: Date.now() }
      if (held) return
    }
    await run(requests[index]!, id)
  }

  async function newFile(name: string, extension: string, content: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri
    for (let i = 1; ; i++) {
      const file = `${name}${i > 1 ? `-${i}` : ''}${extension}`
      const target = folder && vscode.Uri.joinPath(folder, file)
      const uri = target ? target.with({ scheme: 'untitled' }) : vscode.Uri.from({ scheme: 'untitled', path: file })
      const taken = vscode.workspace.textDocuments.some((d) => d.uri.path === uri.path) || (target && (await vscode.workspace.fs.stat(target).then(() => true, () => false)))
      if (taken) continue
      const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false })
      await editor.edit((e) => e.insert(new vscode.Position(0, 0), content))
      editor.selection = new vscode.Selection(0, 0, 0, 0)
      return
    }
  }

  async function inspect(): Promise<void> {
    const apiKey = await serviceKey()
    if (!apiKey) return refuse(missingKey('Inspect'))
    const editor = vscode.window.activeTextEditor
    const range = editor && (editor.selection.isEmpty ? editor.document.getWordRangeAtPosition(editor.selection.active, /[1-9A-HJ-NP-Za-km-z]{32,88}/) : editor.selection)
    const valid = (s: string): boolean => /^([1-9A-HJ-NP-Za-km-z]{32,44}|[1-9A-HJ-NP-Za-km-z]{64,88})$/.test(s.trim())
    const near = range ? editor.document.getText(range).trim() : ''
    const typed = await vscode.window.showInputBox({ title: 'Inspect Address or Signature', placeHolder: 'A Solana account address or a transaction signature', value: valid(near) ? near : '', validateInput: (s) => (!s || valid(s) ? undefined : 'Not a Solana address or signature') })
    const value = typed?.trim()
    if (!value || !valid(value)) return
    const method = value.length >= 64 ? 'getTransaction' : 'getAccountInfo'
    try {
      const result = await busy('inspect', () => call(method, [value, { encoding: 'jsonParsed', ...(method === 'getTransaction' ? { maxSupportedTransactionVersion: 1 } : {}) }], apiKey))
      await show(`${value.slice(0, 8)}.jsonc`, value, answer(inspected(value, result), result))
    } catch (e) {
      await refuse(explain(e, 'Inspect'))
    }
  }

  async function searchDocs(): Promise<void> {
    const query = await vscode.window.showInputBox({ title: 'Search Carbium Docs', placeHolder: 'A method, an error code, a limit' })
    if (!query || query.trim().length < 2) return
    try {
      const { sections } = await busy('search docs', () => docs.search(query, 6))
      if (!sections.length) return void vscode.window.showInformationMessage(`Nothing in the docs for "${plain(query)}". Try a method name or an error code.`)
      const picked = await vscode.window.showQuickPick(sections.map((s) => ({ label: s.trail.split(' > ').at(-1)!, description: s.source, detail: s.text.replace(/\s+/g, ' ').slice(0, 140), section: s })), { title: `Carbium docs: ${redactor.text(query)}`, matchOnDetail: true })
      if (picked) await show(`${picked.label.replace(/[^\w. -]+/g, ' ').trim().slice(0, 60)}.md`, picked.section.trail, redactor.text(`# ${picked.label}\n\nFrom https://carbium.sh/${picked.section.source}\n\n${picked.section.text}\n`))
    } catch (e) {
      await refuse(explain(e, 'Search Docs'))
    }
  }

  async function setKeys(): Promise<void> {
    if (!vscode.workspace.isTrusted) return refuse({ text: 'Trust this folder first: keys are not used in a folder you have not trusted.', actions: ['trust'] })
    const held = { service: await keys.get('service'), account: await keys.get('account') }
    const items: Array<vscode.QuickPickItem & { kind_: Kind; remove?: true }> = [
      { label: held.service ? 'Replace the service key' : 'Set a service key', detail: 'Starts with c_serv_. For all RPC and DAS reads, live views, and quotes at your plan\'s rate. Its calls spend the account\'s credits.', kind_: 'service' },
      { label: held.account ? 'Replace the account key' : 'Set a Read only account key', detail: 'Starts with c_acct_. For the usage and webhooks in the panel.', kind_: 'account' },
      ...(['service', 'account'] as const).filter((k) => held[k]).map((k) => ({ label: `Remove the ${k} key`, kind_: k, remove: true as const })),
    ]
    const picked = await vscode.window.showQuickPick(items, { title: 'Carbium Keys', placeHolder: 'Free keys come from https://carbium.sh' })
    if (!picked) return
    const kind = picked.kind_
    if (picked.remove) {
      await keys.remove(kind)
      return void vscode.window.showInformationMessage(`The ${kind} key is removed from this editor.`)
    }
    const key = (await vscode.window.showInputBox({ title: picked.label, password: true, ignoreFocusOut: true, prompt: 'Kept in the editor\'s secret storage', validateInput: (s) => (!s || SHAPE[kind].test(s.trim()) ? undefined : `A full ${kind} key starts with ${kind === 'service' ? 'c_serv_' : 'c_acct_'} and has only letters and digits after it`) }))?.trim()
    if (!key || !SHAPE[kind].test(key)) return
    const check = await busy('check the key', () => checkKey(kind, key))
    if (check.store) await keys.set(kind, key)
    if (check.store && !check.actions.length) void vscode.window.showInformationMessage(check.text)
    else await refuse(check)
  }

  const stopViews = (which: (uri: string) => boolean): void => {
    for (const [uri, view] of views) if (which(uri)) view.stop()
  }
  const commands: Record<string, (...args: never[]) => unknown> = {
    newRequestFile: () => newFile('requests', '.carbium.jsonc', SAMPLE),
    runRequest: runAt,
    inspect,
    searchDocs,
    newStreamClient: () => newFile('carbon-stream', '.ts', STREAM_CLIENT),
    setKeys,
    stopLiveView: (uri?: string) => stopViews((u) => uri === undefined || u === uri),
    refresh: () => panel.refresh(),
  }

  context.subscriptions.push(
    ...Object.entries(commands).map(([name, fn]) => vscode.commands.registerCommand(`carbium.${name}`, fn)),
    vscode.window.registerTreeDataProvider('carbium.panel', panel),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: textChanged.event, provideTextDocumentContent: (uri) => texts.get(uri.toString()) ?? '// Answers are not kept when the window closes. Run the request again.\n' }),
    vscode.languages.registerCodeLensProvider(FILES, {
      provideCodeLenses: (document) => {
        const lens = (r: Request, title: string): vscode.CodeLens => new vscode.CodeLens(new vscode.Range(document.positionAt(r.start), document.positionAt(r.start)), { title, command: 'carbium.runRequest', arguments: [document.uri, r.start] })
        return parseRequests(document.getText()).requests.map((r) => lens(r, isLive(r.method) ? '$(play) Run live' : '$(play) Run'))
      },
    }),
    vscode.languages.registerCodeLensProvider({ scheme: SCHEME }, {
      onDidChangeCodeLenses: lensesChanged.event,
      provideCodeLenses: (document) => (views.get(document.uri.toString())?.ended === undefined && views.has(document.uri.toString()) ? [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { title: '$(circle-slash) Stop', command: 'carbium.stopLiveView', arguments: [document.uri.toString()] })] : []),
    }),
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of e.closed) {
        if (!(tab.input instanceof vscode.TabInputText) || tab.input.uri.scheme !== SCHEME) continue
        const uri = tab.input.uri.toString()
        if (vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri))) continue // moved, not closed
        stopViews((u) => u === uri)
        views.delete(uri)
        texts.delete(uri)
      }
    }),
    context.secrets.onDidChange((e) => {
      if (e.key === 'carbium.service') stopViews(() => true) // they run on the key of before
      panel.refresh()
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => panel.refresh()),
    { dispose: () => stopViews(() => true) },
    status,
    textChanged,
    lensesChanged,
  )
  registerMcp(context, keys)
}
