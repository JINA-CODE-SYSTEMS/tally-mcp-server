# Claudally for Tally Prime: Microsoft Store app guide

This guide is for the version of Claudally installed from the Microsoft Store. If you installed
Claudally with the `Claudally-Setup` installer, see [installer.md](installer.md) instead.

Claudally lets an AI app such as Claude Desktop read and update your Tally Prime books when you ask
it to, in plain language. It runs on the same PC as Tally Prime.

## What you need

- Windows 10 (version 22H2) or Windows 11, 64-bit.
- Tally Prime installed on this PC.
- An AI app that supports MCP. This guide uses Claude Desktop; Cursor, Windsurf, LM Studio and
  VS Code work the same way.

## Set up, once

1. **Install Claudally** from the Microsoft Store and open it from the Start menu. An orange icon
   appears near the clock and the Claudally window opens.
2. **Open Tally Prime** and load your company.
3. **Open your AI app once and close it**, if you have never used it on this PC. Claudally can only
   connect to an app that has already created its own settings.
4. In the Claudally window, press **Connect your AI assistant to Tally**.
5. **Quit the AI app completely and open it again.** For Claude Desktop, right-click its icon near
   the clock and choose Quit; closing the window is not enough.

## Check that it works

**In the Claudally window**, the Status section should show three green rows:

| Row | Should say | If it does not |
|---|---|---|
| Mode | On this computer | Nothing to do; this row is information |
| Tally | Running | Open Tally Prime. If Tally is open and this is not green, see "Tally is open but not answering" below |
| AI assistant | Connected | Press **Connect your AI assistant to Tally**, then quit and reopen the AI app |

**In Claude Desktop**, open Settings, then Desktop app, then Extensions, and look under
"Local MCP servers". **Tally Prime** should be listed as **Running**, with a command ending in
`claudally-mcp.exe`.

**Then ask it something.** In a new chat, type:

> Use the Tally Prime status tool and show me the result.

The first time, Claude asks whether it may use the Tally Prime tools. Allow it.

## Things to ask

- "Show my trial balance for this financial year."
- "What were my sales from 1 April to 31 October, by customer?"
- "Show me the ledger for Sharma Traders since April."
- "Who owes me money, and how much?"
- "Record a receipt of 25,000 rupees from Sharma Traders by bank, dated today."

AI assistants can make mistakes. Read what the assistant says it has entered, and check it in Tally.

## The Claudally window

| Button | What it does |
|---|---|
| Connect your AI assistant to Tally | Adds Claudally to the AI apps found on this PC. Safe to press again |
| Start Tally | Opens Tally Prime |
| Manage Companies… | Lists your Tally companies and lets you give them short names for the assistant to use |
| Open logs | Opens the folder with Claudally's diagnostic logs |
| Assistant GUI control… | Turns on or off the assistant's ability to see the Tally window and press keys in it |
| Show posted vouchers… | Chooses whether Tally shows each voucher on screen after the assistant posts it |
| Tally on another PC… | Points Claudally at a Tally Prime running on another computer on your network |

Closing the window leaves Claudally running. To bring the window back, click the orange icon near
the clock or open Claudally from the Start menu.

## If something is wrong

**Tally is open but not answering.** Tally Prime has a setting that lets other programs talk to it,
and it is off in a new installation. The Claudally window offers to switch it on for you. To do it
by hand in Tally: press F1, then Settings, then Connectivity, then Client/Server configuration; set
"TallyPrime acts as" to Both and the port to 9000; then close and reopen Tally.

**The assistant has no Tally tools.** Quit the AI app completely and open it again. If they are
still missing, press **Connect your AI assistant to Tally** once more and restart the app again.

**Claudally says to open the AI app once first.** The AI app has never been run on this PC, so it
has no settings yet. Open it, close it, then press Connect again.

**Figures look incomplete, or the assistant says Tally is in Educational mode.** A Tally Prime
without an activated licence accepts only the 1st, 2nd and 31st of each month, for entries and for
report periods. Activate your Tally licence to remove the limit.

**You want the assistant to look but never change anything.** Press **Open logs**, go up one folder
to the `Claudally` folder, open the file named `.env` in Notepad, change the line
`READONLY_MODE=false` to `READONLY_MODE=true`, save, and restart your AI app.

## Your data

Claudally sends nothing to us: no account, no analytics, no tracking. Whatever your AI app asks
Claudally for is passed to that app, and most AI apps send it on to their provider to produce an
answer. See the [privacy policy](privacy.md).

## Removing Claudally

Uninstall "Claudally for Tally Prime" from Windows Settings, under Apps. Its settings and logs stay
in the `Claudally` folder inside your local application data folder; delete that folder if you no
longer want them. Your AI app may still list "Tally Prime" as a server that fails to start; remove
that entry in the AI app's settings.

## Help

Questions and problems: https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/issues
