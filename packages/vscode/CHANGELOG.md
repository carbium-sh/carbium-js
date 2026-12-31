# Changelog

## 0.2.6

- **The store's page says in one sentence what the extension does** and links the guide on GitHub.

## 0.2.5

- **The guide in nine languages:** the links stand at the top of this extension's page.

## 0.2.4

- **Your agent can ask Carbium for a partnership.** The MCP server in this version asks you the questions of [carbium.sh/partners](https://carbium.sh/partners), shows you the whole text and sends it when you accept.

## 0.2.3

- **The router fee stands in every quote**, also when it is none, as between USDC and USDT.
- **Quotes of the month:** when they are used up, the editor says so and links your quote plan.
- **The stream client it writes** names the Node version it needs.

## 0.2.2

- **A Carbon Stream filter says what it lacks.** A status filter names an account or a signature. One that names neither is held back, and the line under it lists the three fields that fix it.
- **A refused quote shows why:** the exchange labels that work, the reason there is no route, the largest amount a launch curve takes.
- **Look up what a wallet was paid without a question.** `getTransactionsForAddress` with only `tokenAccounts` costs 1 credit a page, so the editor runs it at once.

## 0.2.1

- **Inspect says who gave and who got.** A transaction opens with a line for each balance that changed, up to six: the coin, the amount, the wallet.
- **Ctrl+Enter runs the request at the cursor** (Cmd+Enter on a Mac). Request files also have a run button in their title bar.
- **Inspect from anywhere:** select an address or a signature in any file and choose it from the menu of the right mouse button.
- **Get started with Carbium:** a tour in five steps. The first two need no key.
- The page of the extension shows it at work, in moving pictures.
- A live view with a single message says "1 message".

<img src="https://raw.githubusercontent.com/carbium-sh/carbium-js/b7cbf514eead44c02fdd3936fd9a87e45374dadf/packages/vscode/images/scene-4-inspect.webp" width="880" alt="The signature of a payment, selected in a log file. A right click, Inspect Address or Signature, and the payment opens beside it, with who gave and who got.">

## 0.2.0

- Carbon Stream in the editor: a `carbonStream` request completes and is checked as you type, and **Run live** opens a view that counts messages, bytes and credits. It works on every system, with nothing to install.
- The list of bundled packages now also has the licences of @modelcontextprotocol/core and of six packages that come inside @modelcontextprotocol/server.

## 0.1.0

First version: request files with exact answers, readable quotes, live subscription views, address and signature inspection, docs search, the account panel, a Carbon Stream client template and the Carbium MCP server.
