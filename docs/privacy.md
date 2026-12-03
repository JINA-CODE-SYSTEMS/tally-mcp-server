# Claudally privacy policy

Last updated: 3 December 2026

Claudally is published by JINA CODE SYSTEMS LLP ("we"). This policy covers the Claudally software:
the Windows installer, the Microsoft Store app "Claudally for Tally Prime", and the Claude Desktop
extension.

## The short version

Claudally runs on your own computer. We do not receive your accounting data, we do not ask you to
create an account with us, and the software contains no analytics, advertising or tracking.

## What Claudally does with your data

Claudally connects an AI app you choose (for example Claude Desktop) to the Tally Prime on your
computer.

- **Tally data.** When your AI app asks a question, Claudally reads the answer from Tally Prime and
  passes it to that AI app. When you ask for an entry to be made, Claudally writes it to Tally Prime.
- **Screen pictures.** If screen control is switched on, Claudally can take a picture of the Tally
  window and pass it to your AI app, and can press keys in Tally at the AI app's request. You can
  switch this off in Claudally's menu.
- **Settings and logs.** Claudally keeps its settings, a record of recent requests (used to avoid
  posting the same entry twice) and diagnostic logs in files on your computer. These stay on your
  computer.
- **AI app settings.** When you press Connect, Claudally adds one entry to the settings file of the
  AI app you chose, so that app can start Claudally. It makes a backup first.

## What we receive

Nothing. Claudally does not send your Tally data, screen pictures, settings or logs to JINA CODE
SYSTEMS LLP or to anyone acting for us.

## What your AI app receives

Everything your AI app asks Claudally for is passed to that app, and most AI apps send it on to
their provider's servers to produce an answer. That includes figures, party names and, if screen
control is on, pictures of the Tally window. This is governed by the privacy policy and terms of
the AI app you use, not by this policy. Choose an AI app you are content to share your books with,
and check its settings for how long it keeps your conversations.

## Network connections Claudally makes

- To Tally Prime, normally on the same computer.
- **Installer version only:** once a day it may ask GitHub whether a newer release exists. This
  request carries no accounting data. You can turn it off with `UPDATE_CHECK=false` in the settings
  file. The Microsoft Store app does not make this check; the Store updates it.
- **Installer version, only if you set up remote access:** you may choose to make Claudally
  reachable from another computer, for example through a Cloudflare tunnel. In that case your data
  travels through the service you configured, under that service's terms. This is off unless you
  set it up, and is not part of the Microsoft Store app.

## Children

Claudally is business software and is not directed at children.

## Your choices

- Use read-only mode if the AI app should never change your books.
- Switch off screen control if the AI app should never see or operate the Tally window.
- Disconnect an AI app from Claudally's window at any time.
- Uninstall Claudally to remove it. Its settings and logs are in the `Claudally` folder under your
  local application data folder and can be deleted.

## Changes to this policy

If this policy changes, the new version will be published at this address with a new date.

## Contact

Questions about this policy: open an issue at
https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/issues or write to the address shown on our
GitHub organisation page, https://github.com/JINA-CODE-SYSTEMS.
