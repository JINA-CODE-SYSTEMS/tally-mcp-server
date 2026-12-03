# Microsoft Store listing: Claudally for Tally Prime

Draft text for Partner Center. Each heading below is a field on the listing or submission pages.
Nothing here is submitted until it has been reviewed.

## Product name

Claudally for Tally Prime

## Short description

Ask your AI assistant about your Tally Prime books in plain language. Claudally connects Claude and other AI apps to the Tally Prime on this PC. Your data stays on your computer.

## Description

Claudally lets you work with Tally Prime by asking, instead of clicking through menus.

Open your AI assistant, type a question such as "What were my sales last month?" or "Show me the ledger for Sharma Traders since April", and it answers from your own Tally company. You can also ask it to make entries for you, and to reverse or undo them if something is wrong.

WHAT YOU CAN DO

• Ask for reports: trial balance, profit and loss, balance sheet, outstanding receivables and payables, stock summary.
• Look things up: a party's ledger statement, a stock item's movement, a voucher by its number or reference.
• Create and correct entries: sales, purchase, receipt, payment, journal and contra vouchers, and masters such as ledgers and stock items.
• Bring in data from a spreadsheet and have the assistant turn it into vouchers.
• Let the assistant see the Tally screen and press keys for you, for the things Tally only offers on screen. You can switch this off.

HOW IT WORKS

Claudally runs quietly on the same PC as Tally Prime and sits in the notification area near the clock. Your AI app talks to Claudally, and Claudally talks to Tally. There is no account to create with us and nothing to host.

Setting up takes a few minutes:
1. Install Claudally and open it once.
2. Open Tally Prime with your company loaded.
3. In the Claudally window, press Connect next to your AI app, then restart that app.

Claudally can switch on Tally's connection setting for you if it is off.

WORKS WITH

Claude Desktop, Cursor, Windsurf, LM Studio and VS Code. Any other app that supports the Model Context Protocol (MCP) can be connected by hand.

YOUR DATA

Claudally itself does not send your accounting data to us or to anyone else. It has no analytics and no tracking. What your AI app does with the answers it receives is governed by that app's own terms, so choose an AI app you trust with your books.

A read-only mode is available if you want the assistant to look but never change anything.

WHAT YOU NEED

• Windows 10 (version 22H2) or Windows 11, 64-bit.
• Tally Prime (Silver or Gold) installed on the same PC, with a company open.
• An AI app that supports MCP, such as Claude Desktop.

GOOD TO KNOW

• Claudally is free and open source (AGPL-3.0). The source code is public.
• AI assistants can make mistakes. Check the entries they make; you remain responsible for your books.
• Claudally is an independent project by JINA CODE SYSTEMS LLP. It is not affiliated with, endorsed by or sponsored by Tally Solutions Pvt. Ltd. or Anthropic. "Tally" and "TallyPrime" are trademarks of Tally Solutions Pvt. Ltd. "Claude" is a trademark of Anthropic, PBC.

## What's new in this version

First release on the Microsoft Store.

## Product features (one per line in Partner Center)

- Ask about your Tally Prime books in plain language
- Reports on request: trial balance, profit and loss, balance sheet, outstandings, stock
- Ledger and stock statements for any party or item
- Create, correct, reverse and undo vouchers; create ledgers and stock items
- Turn a spreadsheet into Tally entries
- Optional screen control for tasks Tally only offers on screen
- Read-only mode when you only want answers
- Works with Claude Desktop, Cursor, Windsurf, LM Studio and VS Code
- Runs on your own PC; no account, no analytics, no tracking
- Free and open source

## Search terms (seven at most)

tally, tally prime, accounting, AI assistant, MCP, claude, bookkeeping

## Category

Business. Subcategory: Accounting and finance.

## Pricing and availability

- Price: Free.
- Markets: all markets. The listing is in English only. The GST tools apply to India; everything else works wherever Tally Prime is used.
- Visibility for the first submission: available by direct link only, not discoverable in the Store.

## Website, support and privacy

- Website: https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server
- Support contact: https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/issues
- Privacy policy URL: https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/blob/main/docs/privacy.md

The privacy address works only after docs/privacy.md is on the public repository's main branch.

## Copyright and trademark info

Copyright (c) 2026 JINA CODE SYSTEMS LLP. Licensed under AGPL-3.0-or-later.

## Additional license terms

This software is licensed under the GNU Affero General Public License, version 3 or later. The full text is at https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/blob/main/LICENSE

## System requirements

- Minimum: Windows 10 version 22H2 (build 19045), x64. Keyboard and mouse.
- Other software required: Tally Prime, and an AI app that supports MCP.

## Restricted capability: why the app needs runFullTrust

(Submission options page, "Why do you need the runFullTrust capability?")

Claudally is a packaged desktop (Win32) application, not a UWP app. It needs runFullTrust for three reasons, all on the user's own PC and all started by the user:

1. It runs a local helper program (a bundled Node.js runtime) that an AI app such as Claude Desktop starts through an app execution alias and talks to over standard input and output. A helper started this way must be a full-trust process.
2. It talks to the Tally Prime accounting program installed on the same PC, over Tally's own local connection on 127.0.0.1, and at the user's request it can take a picture of the Tally window and send key presses to it. Working with another desktop program's window is not possible from a sandboxed app.
3. When the user presses Connect, it adds one entry to the settings file of the AI app they chose (for example Claude Desktop's configuration file in the user's profile), so that app can find Claudally. It makes a backup first and changes only its own entry.

The app does not run at higher privileges, installs no service or driver, and makes no network connection of its own other than to Tally Prime on the local machine.

## Notes for certification (testers)

Claudally needs two other programs to show its main function: Tally Prime (a paid accounting product from Tally Solutions; it also runs in a free Educational mode without a licence) and an AI app that supports MCP, such as Claude Desktop (free account).

To see the app working without either:
1. Start "Claudally" from the Start menu. An icon appears in the notification area and a status window opens.
2. The window shows whether Tally Prime was found and which AI apps are installed. With neither present it reports them as not found. That is the expected result on a clean machine.

To see the full function:
1. Install Tally Prime, start it, choose Educational mode and create or open any company.
2. Install Claude Desktop, sign in and close it.
3. In the Claudally window press Connect next to Claude Desktop, then open Claude Desktop.
4. Ask: "Use the Tally Prime status tool and show me the result."

No sign-in to Claudally is needed and there are no in-app purchases.

## Age rating questionnaire

Answer "No" throughout: no violence, sexual content, gambling, user-to-user communication, sharing of location or purchases. Expected rating: suitable for all ages (3+).

## Screenshots to take (at least one; four recommended, 1366 x 768 or larger)

1. The Claudally status window with Tally found and Claude Desktop connected.
2. Claude Desktop answering "What were my sales last month?" from a sample company.
3. Claude Desktop showing a ledger statement for a party.
4. Claude Desktop creating a voucher, with the result shown.

Use a sample company. No real customer names, GST numbers or amounts should appear.
