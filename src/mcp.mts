import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import dotenv from 'dotenv';
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { cacheTable, executeSQL, validateSQL } from './database.mjs';
import { handlePull, handlePush, jsonToTSV, pingTally, postTallyXML, pushXml, resolveGSTLedgers } from './tally.mjs';
import { toolJson } from './tool-json.mjs';
import { educationalDateProblems, makeEducationalModeChecker, describeEducationalRefusal } from './educational-mode.mjs';
import { buildVoucherXml, buildCancelVoucherXml, buildDeleteVoucherXml, buildAlterVoucherXml, applyPatchToBlock, alterWouldBlankVoucher, blockHasLedgerEntries, deriveRemoteId, findRemoteIdCollisions, voucherBalance, orderEntries, type EntryOrder, isDateInOpenPeriod, findMissingMasters, canonicalizeVoucherMasters, masterKey, resolveMasterNames, referencedLedgers, decodeXmlEntities, escapeXml, xmlName, type VoucherEntry, type VoucherInput, type VoucherPatch } from './voucher.mjs';
import { MASTER_TAGS, MASTER_COLLECTION_TYPES, planMasterNameRepairs, buildRenameMasterXml, verifyRename, buildMasterNamesCollectionXml, parseMasterNamesFromCollection } from './master.mjs';
import type { ModelPushResponse } from './models.mjs';
import { FEEDING_INSTRUCTIONS_LINE, registerFeedingGuide } from './feeding-guide.mjs';
import { registerUpdateCheck } from './update-check.mjs';
import { makeIdempotencyStore, type IdempotencyStore } from './idempotency.mjs';
import { MachineBusyError, describeBusy, readLockHolder, runRestartCountdown, withActivity, withMachineLock, type LockHolder } from './coordination.mjs';
import { buildJournal, describeBatchBusy, executeUndo, findEarlierBatch, makeBatchJournalStore, NOT_SENT, OUTCOME_UNKNOWN, openJournalForResume, planUndo, runJournaledBatch, isValidBatchId, type BatchJournal, type BatchJournalStore, type BeforeSend, type JournaledBatchResult } from './batch-journal.mjs';
import { allowedImportRoots, checkImportPath, convertRows, importVouchersInputShape, loadImportTable, summarizeImport } from './import-vouchers.mjs';
import { describeExistingNumber, findManualNumberClash, inBatchNumberClashes, inBatchNumberRefusals, makeDuplicateNumberChecker, makeNumberingResolver, type DuplicateNumberChecker } from './voucher-numbering.mjs';
import { normalizePartyFields, validatePartyFields, planPartyUpdate, changesFromPlan, buildPartyAlterXml, verifyPartyFields, type PartyRow } from './party.mjs';
import { waitForInflightWrites } from './write-inflight.mjs';
import { stateRoot } from './state-dir.mjs';

// Load .env from the install directory by ABSOLUTE path (next to dist/), never relative to the
// process working directory. Under NSSM the service cwd happens to equal the install directory, so
// a bare dotenv.config() worked by accident. Under a stdio deployment the MCP client spawns this
// process and chooses its own cwd — typically not ours — so a cwd-relative load silently misses
// every Tally setting and the server falls back to defaults with no error. server.mts already
// anchors its own load for the same reason (issue #23); this makes both entrypoints agree.
// Captured BEFORE the .env load below, deliberately, and never re-read from process.env.
//
// This is the allowlist that constrains which executable resolveTallyExePath() will launch. It
// must not be settable from .env, because .env is precisely what the allowlist defends against:
// firstrun-config.ps1 grants the agent user Full Control over that file, so an allowlist read
// after the load would let an attacker widen their own trust boundary in the same write that
// poisons TALLY_EXE_PATH — the guard would then be checking a value against a rule the attacker
// just supplied. Setting this therefore requires the real process environment (a machine-level
// variable, or the service definition), which needs administrator rights to change.
const TRUSTED_EXE_ROOTS_AT_STARTUP = process.env.TALLY_ALLOWED_EXE_ROOTS;

// Our own install directory is inside %ProgramFiles%, but it is NOT a trusted place to launch
// from: tally-mcp.iss:144-145 grants Users modify rights on {app}logs and {app}data, so a
// non-admin can drop a payload there. Nothing legitimately launches Tally out of our install
// tree, so the whole subtree is excluded from the allowlist.
const MCP_INSTALL_ROOT = path.resolve(import.meta.dirname, '..');

// Where this install WRITES: the install folder, or the per-user folder a Store (MSIX) install's
// launcher names in CLAUDALLY_STATE_DIR, since that install's own folder is read-only (#53).
// Captured before the .env load for the same reason as the allowlist above: .env lives in this
// folder, so it must not be able to move it.
const STATE_ROOT = stateRoot();

dotenv.config({ path: path.join(STATE_ROOT, '.env'), override: true, quiet: true });

// Audit logging — logs every tool invocation
// 'handoff' is a distinct outcome from 'error': the server did everything it could and is
// transferring control of the Tally GUI to the caller. Auditing those as errors would make the
// trail read as though open-company fails routinely on password-protected companies.
function auditLog(toolName: string, args: Record<string, any>, status: 'success' | 'error' | 'denied' | 'dryrun' | 'handoff', durationMs?: number): void {
  const entry = {
    timestamp: new Date().toISOString(),
    tool: toolName,
    args: Object.fromEntries(
      Object.entries(args).filter(([k]) => !['password', 'secret', 'token', 'username', 'user', 'apikey', 'api_key'].includes(k.toLowerCase()))
    ),
    status,
    durationMs
  };
  // stderr, NEVER stdout. Under the stdio transport stdout IS the JSON-RPC channel, so an audit
  // line written there is injected straight into the stream the client is parsing. The HTTP
  // deployment is unaffected: NSSM redirects AppStdout and AppStderr to the same service.log.
  console.error(`[audit] ${JSON.stringify(entry)}`);
}

export function getOpenCompanyGuiTimeoutSeconds(rawValue: string | undefined = process.env.OPEN_COMPANY_GUI_TIMEOUT_SEC): number {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) return 180;
  if (parsed < 90) return 180;
  return Math.floor(parsed);
}

// ── Proving a GUI deletion hit the right voucher ────────────────────────────────────────────────
//
// On TallyPrime Edit Log builds Tally REFUSES the XML delete ("Cannot delete unnamed object:
// VOUCHER") for every envelope form, so the only way to remove a mis-booked voucher is the one a
// human would use: open it and press Alt+D. That means the delete is aimed by reading a screenshot,
// which is the same judgement that booked the wrong entry in the first place.
//
// So it is not trusted. The day's voucher ids are recorded immediately before the keystroke and
// again after, and the difference has to be EXACTLY the voucher that was asked for. A misnavigation
// is then caught in seconds - while the Edit Log still holds the deleted voucher's contents and it
// can be re-entered - instead of at month-end when nobody can say what was lost.
export type GuiDeleteOutcome = {
  status: 'deleted' | 'nothing-happened' | 'wrong-voucher' | 'collateral';
  removed: string[];
  unexpectedlyRemoved: string[];
  targetRemoved: boolean;
};

export function classifyGuiDeleteOutcome(
  targetMasterId: string,
  before: string[],
  after: string[]
): GuiDeleteOutcome {
  const afterSet = new Set(after.map(String));
  const removed = before.map(String).filter(id => !afterSet.has(id));
  const targetRemoved = removed.includes(String(targetMasterId));
  const unexpectedlyRemoved = removed.filter(id => id !== String(targetMasterId));

  if (targetRemoved && unexpectedlyRemoved.length === 0) return { status: 'deleted', removed, unexpectedlyRemoved, targetRemoved };
  // The target went, but so did something else. Alt+D on a screen holding more than one selected
  // row, or a stray confirm, can do this. Loudest possible outcome.
  if (targetRemoved) return { status: 'collateral', removed, unexpectedlyRemoved, targetRemoved };
  // Something vanished and it was NOT what was asked for: the navigation landed elsewhere.
  if (removed.length > 0) return { status: 'wrong-voucher', removed, unexpectedlyRemoved, targetRemoved };
  // Nothing moved. Usually Alt+D never reached a voucher screen, or a confirmation is still open.
  return { status: 'nothing-happened', removed, unexpectedlyRemoved, targetRemoved };
}

// ── WHICH TALLY? ────────────────────────────────────────────────────────────────────────────────
//
// A machine can carry several Tally installs (Prime 3.x, 4.x, Edit Log) and run several of them at
// once — accountants do this routinely to keep an old financial year openable. That broke this
// server in a way that looked like flakiness rather than a bug, because the two channels into Tally
// chose their target INDEPENDENTLY:
//
//   * every data read goes to whichever instance owns the XML port (only one process can bind it);
//   * every keystroke went to `Get-Process -Name tally | Select-Object -First 1`, i.e. whichever
//     one Windows happened to enumerate first.
//
// When those disagree, Claude reads company A's ledger and then types into company B's window.
// Nothing errors. The user sees "erratic".
//
// The rule this code establishes: THE INSTANCE THAT OWNS THE XML PORT IS THE ONLY REAL ONE. It is
// the instance we already read from, so it is the only one we are entitled to keystroke into. When
// we cannot identify it, we refuse rather than guess — a wrong guess here means keys landing in a
// live voucher screen of a company nobody asked about.
//
// The parsers are split out from the process calls so they can be tested without a Windows box.

// Pulls the owning PID for a local TCP port out of `netstat -ano` output.
//
// Matches on the LOCAL port only, so an outbound connection *to* the port is never mistaken for
// the server. Deliberately does not require the literal word "LISTENING": that string is localised
// on non-English Windows, and a locale we did not anticipate must not silently degrade us to the
// "first process named tally" guess this whole module exists to remove. Listener rows (foreign
// address ":0") win over established ones when both are present.
export function parseListenerPid(netstatOutput: string, port: number): number | null {
  let fallback: number | null = null;
  for (const line of netstatOutput.split(/\r?\n/)) {
    // Proto, local address, foreign address, state, PID.
    const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    const [, local, foreign, , pidRaw] = m;
    // Last colon splits host from port and so handles IPv6 "[::]:9000" as well as "0.0.0.0:9000".
    const colon = local.lastIndexOf(':');
    if (colon < 0) continue;
    if (Number(local.slice(colon + 1)) !== port) continue;
    const pid = Number(pidRaw);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (/:0$/.test(foreign)) return pid;   // a listening socket — the authoritative answer
    if (fallback === null) fallback = pid;
  }
  return fallback;
}

// First column of one `tasklist /FO CSV /NH` row: the image name.
export function parseTasklistCsvImage(tasklistOutput: string): string | null {
  for (const line of tasklistOutput.split(/\r?\n/)) {
    const m = /^"([^"]+)"/.exec(line.trim());
    if (m) return m[1];
  }
  return null;
}

// Every PID in `tasklist /FO CSV /NH` output. Used to count running Tally instances when the port
// tells us nothing.
export function parseTasklistCsvPids(tasklistOutput: string): number[] {
  const pids: number[] = [];
  for (const line of tasklistOutput.split(/\r?\n/)) {
    const m = /^"[^"]*",\s*"(\d+)"/.exec(line.trim());
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

export type TallyInstance =
  | { ok: true; pid: number; image: string; via: 'port' | 'sole-process' }
  | { ok: false; reason: string; remedy: string };

function runCmd(cmd: string): string {
  try {
    return execSync(cmd, { timeout: 8000, windowsHide: true, encoding: 'utf-8' }) as unknown as string;
  } catch (err: any) {
    // tasklist exits non-zero when a filter matches nothing; that is an answer, not a failure.
    return String(err?.stdout ?? '');
  }
}

// Identifies the one Tally process this server is entitled to act on.
//
// Order matters. The port owner is checked FIRST because it is the instance our XML reads already
// talk to; falling back to "the only running tally.exe" is safe only when there is exactly one, and
// with two or more we stop. Refusing is the point of the function.
export function resolveTallyInstance(port: number = Number(process.env.TALLY_PORT) || 9000): TallyInstance {
  const owner = parseListenerPid(runCmd('netstat -ano -p TCP'), port);

  if (owner !== null) {
    const image = parseTasklistCsvImage(runCmd(`tasklist /FI "PID eq ${owner}" /FO CSV /NH`));
    if (image && /^tally/i.test(image)) return { ok: true, pid: owner, image, via: 'port' };
    if (image) {
      return {
        ok: false,
        reason: `Port ${port} is held by ${image} (pid ${owner}), which is not Tally.`,
        remedy: `Something other than Tally is using port ${port}. Close it, or point this server at Tally's real port with TALLY_PORT.`
      };
    }
    // A PID we cannot name (it exited between the two calls, or tasklist was blocked). Fall through.
  }

  // Nothing owns the port — Tally is closed, or its XML server is switched off. Fall back to
  // process enumeration, which is sound ONLY when the answer is unambiguous.
  const pids = parseTasklistCsvPids(runCmd('tasklist /FI "IMAGENAME eq tally.exe" /FO CSV /NH'));
  if (pids.length === 1) return { ok: true, pid: pids[0], image: 'tally.exe', via: 'sole-process' };
  if (pids.length === 0) {
    return {
      ok: false,
      reason: 'Tally is not running.',
      remedy: 'Start Tally Prime, then retry.'
    };
  }
  return {
    ok: false,
    reason: `${pids.length} Tally instances are running (pids ${pids.join(', ')}) and none is serving port ${port}, so there is no way to tell which one you mean.`,
    remedy: `Turn the XML server on in the instance you want this to act on — in Tally press F1 > Settings > Connectivity > Client/Server Configuration, set "TallyPrime acts as" to Server and Port to ${port} — or close the instances you are not using. Refusing to guess: keystrokes sent to the wrong instance land in a different company's window.`
  };
}

// ── "Tally is not reachable" — said so a non-technical user can act on it ───────────────────────
//
// Tally's XML server is OFF by default. Every first-time install therefore ends the same way: the
// wizard finishes, the user asks Claude a question, and gets back "Tally Prime is not reachable on
// its XML port. Ensure Tally Prime is running with the XML/HTTP server enabled" — which assumes the
// reader knows what an XML port is, and gives no way to tell "I configured this wrong" apart from
// "the product is broken".
//
// The exact click-path existed in the codebase, but only inside verify-deployment.ps1, a diagnostic
// script no first-time user will ever run. It now lives here, on the error they actually see.
//
// The three causes need different answers, and resolveTallyInstance() can already tell them apart,
// so say which one it is instead of listing possibilities.
export const TALLY_CONNECTIVITY_STEPS =
  "In Tally Prime press F1 (Help) > Settings > Connectivity > Client/Server Configuration. " +
  "Set 'TallyPrime acts as' to Server, and Port to 9000. Press Ctrl+A to accept. " +
  "Leave Tally open — this connection only works while Tally is running.";

export function describeTallyUnreachable(
  instance: TallyInstance = resolveTallyInstance()
): { message: string; remedy: string } {
  if (instance.ok) {
    // Tally is up and we know exactly which process it is, yet the port did not answer. Either the
    // connectivity setting is off, or Tally is blocked on a modal dialog (licence reminder, "Bad
    // formula", a period prompt) — it stops serving XML entirely while one is on screen, and the
    // user cannot see that from Claude's side.
    return {
      message: 'Tally Prime is running, but it is not answering on its data connection.',
      remedy:
        `Two things cause this. First, the connection may simply be switched off — it is off by ` +
        `default in a fresh Tally. ${TALLY_CONNECTIVITY_STEPS} ` +
        `Second, if it is already set to Server, look at the Tally window: a dialog waiting for an ` +
        `answer (a licence reminder, a message box) stops Tally responding until someone clears it.`
    };
  }
  if (/not running/i.test(instance.reason)) {
    return {
      message: 'Tally Prime is not open.',
      remedy: `Start Tally Prime and open your company, then try again — the Claudally icon in the Windows taskbar tray has a "Start Tally" option that does it in one click. If this is the first time: ${TALLY_CONNECTIVITY_STEPS}`
    };
  }
  // Several instances, or something else holding the port — resolveTallyInstance already wrote a
  // specific, actionable explanation for both.
  return { message: instance.reason, remedy: instance.remedy };
}

export function createGuiAgentCommandId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isMatchingGuiAgentCommand(result: any, commandId: string): boolean {
  return !!result && typeof result.commandId === 'string' && result.commandId === commandId;
}

// Tracks the last company successfully opened via open-company within this server session.
let activeCompany: string | null = null;

// Verifies that a company is currently loaded in Tally by probing SVCURRENTCOMPANY.
// Tally echoes the current company name back; a match confirms the company is accessible.
async function verifyCompanyLoaded(targetName: string): Promise<boolean> {
  try {
    const escaped = targetName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const xml = `<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>MCPVerifyCompanyReport</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escaped}</SVCURRENTCOMPANY></STATICVARIABLES><TDL><TDLMESSAGE><REPORT NAME="MCPVerifyCompanyReport"><FORMS>MCPVerifyForm</FORMS></REPORT><FORM NAME="MCPVerifyForm"><PARTS>MCPVerifyPart</PARTS><XMLTAG>DATA</XMLTAG></FORM><PART NAME="MCPVerifyPart"><LINES>MCPVerifyLine</LINES></PART><LINE NAME="MCPVerifyLine"><FIELDS>MCPVerifyField</FIELDS><XMLTAG>ROW</XMLTAG></LINE><FIELD NAME="MCPVerifyField"><SET>##SVCurrentCompany</SET><XMLTAG>NAME</XMLTAG></FIELD></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
    const resp = await postTallyXML(xml);
    return resp.toLowerCase().includes(`<name>${targetName.toLowerCase()}`);
  } catch {
    return false;
  }
}

// Returns the names of companies currently loaded in Tally's UI.
//
// Uses Tally's raw Collection query (TYPE=Collection) rather than the
// list-master TDL template. Empirically, the template projection (`$Name` on
// the Company collection) returns empty rows in several Tally Prime / Edit Log
// configurations, while the raw Collection query reliably returns each loaded
// company as `<COMPANY NAME="..." RESERVEDNAME="" />` — with the company name
// as an XML attribute. We pull the names with a regex rather than instantiating
// a new XML parser since attribute-form is the only thing we need.
async function listLoadedCompanies(): Promise<string[]> {
  const xml = `<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MCPLoadedCompaniesList</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="MCPLoadedCompaniesList"><TYPE>Company</TYPE></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  try {
    const resp = await postTallyXML(xml);
    const names: string[] = [];
    const re = /<COMPANY[^>]*\sNAME\s*=\s*"([^"]+)"/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(resp)) !== null) {
      // The same full decoder the identity report's names go through (&apos; and numeric references
      // included). A partial decoder here made "Shah's Enterprises" a different name from the one the
      // identity report returns for it, and the #29 guard then compared against another company's id.
      const name = decodeXmlEntities(match[1]).trim();
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

// ── get-period (#82) ───────────────────────────────────────────────────────
// The active company's period, so callers never infer valid dates or risk posting
// a voucher outside the open financial year.
export type CompanyPeriod = {
  company: string | null;
  fyFrom: string | null;       // financial-year start ($StartingFrom), ISO YYYY-MM-DD
  fyTo: string | null;         // financial-year end, ISO YYYY-MM-DD
  booksFrom: string | null;    // books-beginning date ($BooksFrom); earliest valid voucher date when a
                               // company started keeping books partway through the FY (distinct from fyFrom)
  currentDate: string | null;  // Tally's working/current date
  lastEntryDate: string | null;// date of the most recent voucher
  fyToInferred: boolean;       // true when fyTo was computed from fyFrom (Tally left $EndingAt empty)
};

const TALLY_MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
};

// Normalizes a Tally date to ISO YYYY-MM-DD. Tally emits dates as `d-MMM-yyyy` (e.g. "1-Apr-2026");
// also tolerates `d-MMM-yy` and already-ISO input. Returns null for empty/unparseable values.
export function normalizeTallyDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})-([A-Za-z]{3,})-(\d{2,4})$/);
  if (m) {
    const day = m[1].padStart(2, '0');
    const mon = TALLY_MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (!mon) return null;
    let year = m[3];
    if (year.length === 2) year = (Number(year) >= 70 ? '19' : '20') + year;
    return `${year}-${mon}-${day}`;
  }
  return null;
}

// Pure parser for the get-period Tally XML response. Picks the row matching `preferCompany`
// (case-insensitive) or the first row, mapping F01..F05 → the period contract. When Tally leaves
// $EndingAt (F03) empty for an ongoing year, fyTo is inferred as fyFrom + 1 year − 1 day (the Indian
// FY convention: 1-Apr-2026 → 31-Mar-2027) and fyToInferred is set. Kept pure so it's unit-testable
// without a live Tally.
export function parseCompanyPeriod(xml: string, preferCompany?: string | null): CompanyPeriod {
  const empty: CompanyPeriod = { company: null, fyFrom: null, fyTo: null, booksFrom: null, currentDate: null, lastEntryDate: null, fyToInferred: false };
  if (!xml) return empty;
  const rows = xml.match(/<ROW>[\s\S]*?<\/ROW>/gi) || [];
  if (rows.length === 0) return empty;
  const field = (row: string, tag: string): string | null => {
    const m = row.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
    if (!m) return null;
    const v = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
    return v || null;
  };
  const first = rows[0];
  if (first === undefined) return empty;
  let chosen: string = first;
  if (preferCompany) {
    const want = preferCompany.trim().toLowerCase();
    const match = rows.find(r => (field(r, 'F01') || '').toLowerCase() === want);
    if (match) chosen = match;
  }
  const startingFrom = normalizeTallyDate(field(chosen, 'F02')); // $StartingFrom (may be the ORIGINAL FY)
  const currentDate = normalizeTallyDate(field(chosen, 'F04'));   // ##SVCurrentDate (Tally working date)
  const rawEndingAt = normalizeTallyDate(field(chosen, 'F03'));   // $EndingAt (often the working date, not FY end)
  // Derive the CURRENT financial year from the working date + the FY-start month/day (#4). Tally's
  // $EndingAt commonly returns the working date, and $StartingFrom can be the company's original FY —
  // so compute the active FY window around currentDate instead of trusting those raw fields.
  const fy = computeFinancialYear(startingFrom, currentDate);
  let fyFrom = fy ? fy.fyFrom : startingFrom;
  let fyTo = fy ? fy.fyTo : rawEndingAt;
  let fyToInferred = !!fy;
  // Last-resort inference if we couldn't compute (no currentDate) and Tally gave no end.
  if (!fyTo && fyFrom) {
    const m = fyFrom.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      const d = new Date(Date.UTC(Number(m[1]) + 1, Number(m[2]) - 1, Number(m[3])));
      d.setUTCDate(d.getUTCDate() - 1);
      fyTo = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      fyToInferred = true;
    }
  }
  return {
    company: field(chosen, 'F01'),
    fyFrom,
    fyTo,
    booksFrom: normalizeTallyDate(field(chosen, 'F06')),
    currentDate,
    lastEntryDate: normalizeTallyDate(field(chosen, 'F05')),
    fyToInferred
  };
}

// Computes the CURRENT financial-year window from the FY-start anchor (month/day come from
// $StartingFrom) and Tally's working date. Returns null if either date is missing/unparseable.
export function computeFinancialYear(fyStartAnchor: string | null, currentDate: string | null): { fyFrom: string; fyTo: string } | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fyStartAnchor ?? '');
  const c = /^(\d{4})-(\d{2})-(\d{2})$/.exec(currentDate ?? '');
  if (!a || !c) return null;
  const startMonth = Number(a[2]);
  const startDay = Number(a[3]);
  const curYear = Number(c[1]);
  const cur = new Date(Date.UTC(Number(c[1]), Number(c[2]) - 1, Number(c[3])));
  const iso = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  let fyStart = new Date(Date.UTC(curYear, startMonth - 1, startDay));
  if (cur < fyStart) fyStart = new Date(Date.UTC(curYear - 1, startMonth - 1, startDay)); // before this year's FY start → previous FY
  const fyEnd = new Date(fyStart);
  fyEnd.setUTCFullYear(fyEnd.getUTCFullYear() + 1);
  fyEnd.setUTCDate(fyEnd.getUTCDate() - 1);
  return { fyFrom: iso(fyStart), fyTo: iso(fyEnd) };
}

// Builds the period report envelope, posts it, and parses. Injects SVCURRENTCOMPANY only when a
// company is given; omitting it lets Tally use its current company (repo convention).
async function fetchCompanyPeriod(companyName: string | null): Promise<CompanyPeriod> {
  const svCompany = companyName
    ? `<SVCURRENTCOMPANY>${companyName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</SVCURRENTCOMPANY>`
    : '';
  const xml = `<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>MCPPeriodReport</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${svCompany}</STATICVARIABLES><TDL><TDLMESSAGE><REPORT NAME="MCPPeriodReport"><FORMS>MCPPeriodForm</FORMS></REPORT><FORM NAME="MCPPeriodForm"><PARTS>MCPPeriodPart</PARTS><XMLTAG>DATA</XMLTAG></FORM><PART NAME="MCPPeriodPart"><LINES>MCPPeriodLine</LINES><REPEAT>MCPPeriodLine : MCPPeriodColl</REPEAT><SCROLLED>Vertical</SCROLLED></PART><LINE NAME="MCPPeriodLine"><FIELDS>FCname,FCfrom,FCto,FCcur,FClast,FCbooks</FIELDS><XMLTAG>ROW</XMLTAG></LINE><FIELD NAME="FCname"><SET>$Name</SET><XMLTAG>F01</XMLTAG></FIELD><FIELD NAME="FCfrom"><SET>$StartingFrom</SET><XMLTAG>F02</XMLTAG></FIELD><FIELD NAME="FCto"><SET>$EndingAt</SET><XMLTAG>F03</XMLTAG></FIELD><FIELD NAME="FCcur"><SET>##SVCurrentDate</SET><XMLTAG>F04</XMLTAG></FIELD><FIELD NAME="FClast"><SET>$LastVoucherDate</SET><XMLTAG>F05</XMLTAG></FIELD><FIELD NAME="FCbooks"><SET>$BooksFrom</SET><XMLTAG>F06</XMLTAG></FIELD><COLLECTION NAME="MCPPeriodColl"><TYPE>Company</TYPE></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  const resp = await postTallyXML(xml);
  return parseCompanyPeriod(resp, companyName);
}

// ── machine and company identity (#29) ──────────────────────────────────────────────────────────
// The same AI account can be used on two PCs, each with its own Tally, and a chat or instruction sheet
// built against PC A's books can be continued on PC B. A company with the same NAME on B (a copy of
// the client's data) would then take the writes. So report something that tells the books apart: the
// machine, and the company's GUID (every Tally object has one) plus its company number (the data
// folder id). Both fields MUST be verified on the supported TallyPrime versions; an empty value is
// reported as null rather than guessed.
export type CompanyIdentity = { machine: string; company: string | null; companyGuid: string | null; companyNumber: string | null; companyId: string | null };

// Which Tally PC the identity describes. With Tally on this PC that is this PC's name. With TALLY_HOST
// pointing at another computer (#37) this server's own name says nothing about whose books answered,
// so the identity names both ends: "<this server>@<tally host>". Two servers pointed at different Tallys
// then never look alike, and a sheet recorded through one route is not silently matched through another.
export function tallyMachineName(host: string | undefined = process.env.TALLY_HOST, thisHost: string = os.hostname()): string {
  return isRemoteTallyHost(host, thisHost) ? `${thisHost}@${String(host).trim()}` : thisHost;
}

// Reads the identity report. With preferCompany, ONLY a row whose name is that company counts: the
// report lists every loaded company, so falling back to the first row would hand back another company's
// GUID, and the guard would compare the caller's id against books it is not about to write. With no
// preference the answer is only meaningful when exactly one company is loaded; which one Tally happens
// to list first is arbitrary. Two loaded companies with the same name cannot be told apart by name at
// all. Every one of those cases reports null ids rather than a guess, and the guard fails closed on null.
export function parseCompanyIdentity(xml: string, preferCompany: string | null, machine: string = tallyMachineName()): CompanyIdentity {
  const out: CompanyIdentity = { machine, company: preferCompany && preferCompany.trim() ? preferCompany : null, companyGuid: null, companyNumber: null, companyId: null };
  const rows: string[] = String(xml || '').match(/<ROW>[\s\S]*?<\/ROW>/gi) || [];
  if (!rows.length) return out;
  const field = (row: string, tag: string): string | null => {
    const m = row.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
    const v = m ? decodeXmlEntities(m[1]!).trim() : '';
    return v || null;
  };
  let candidates = rows;
  if (preferCompany && preferCompany.trim()) {
    const want = masterKey(preferCompany);
    candidates = rows.filter(r => masterKey(field(r, 'F01') || '') === want);
  }
  if (candidates.length !== 1) return out;
  const chosen = candidates[0]!;
  out.company = field(chosen, 'F01');
  out.companyGuid = field(chosen, 'F02');
  out.companyNumber = field(chosen, 'F03');
  out.companyId = out.companyGuid ?? out.companyNumber;
  return out;
}

async function fetchCompanyIdentity(companyName: string | null): Promise<CompanyIdentity> {
  const svCompany = companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : '';
  const xml = `<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>MCPCompanyIdReport</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${svCompany}</STATICVARIABLES><TDL><TDLMESSAGE><REPORT NAME="MCPCompanyIdReport"><FORMS>MCPCompanyIdForm</FORMS></REPORT><FORM NAME="MCPCompanyIdForm"><PARTS>MCPCompanyIdPart</PARTS><XMLTAG>DATA</XMLTAG></FORM><PART NAME="MCPCompanyIdPart"><LINES>MCPCompanyIdLine</LINES><REPEAT>MCPCompanyIdLine : MCPCompanyIdColl</REPEAT><SCROLLED>Vertical</SCROLLED></PART><LINE NAME="MCPCompanyIdLine"><FIELDS>CIname,CIguid,CInum</FIELDS><XMLTAG>ROW</XMLTAG></LINE><FIELD NAME="CIname"><SET>$Name</SET><XMLTAG>F01</XMLTAG></FIELD><FIELD NAME="CIguid"><SET>$Guid</SET><XMLTAG>F02</XMLTAG></FIELD><FIELD NAME="CInum"><SET>$CompanyNumber</SET><XMLTAG>F03</XMLTAG></FIELD><COLLECTION NAME="MCPCompanyIdColl"><TYPE>Company</TYPE></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  try {
    return parseCompanyIdentity(await postTallyXML(xml), companyName);
  } catch {
    return { machine: tallyMachineName(), company: companyName, companyGuid: null, companyNumber: null, companyId: null };
  }
}

// Does the caller's expectedCompanyId name these books? Pure.
//
// The GUID is the identity whenever it can be read. A company NUMBER is not: numbers repeat across
// installs (the first company on most PCs is 10000), and a copied data folder or restored backup carries
// both the number and the GUID with it. So a bare number is accepted only where status itself reports
// the number as the id (this build cannot read the GUID), and only when the caller has also confirmed
// the machine (expectedMachine matched) — a number alone would match the first company on any PC.
export function companyIdMatches(expected: string, id: CompanyIdentity, opts: { machineConfirmed?: boolean } = {}): boolean {
  const want = expected.trim().toLowerCase();
  if (!want) return true;
  if (id.companyGuid) return id.companyGuid.trim().toLowerCase() === want;
  return !!opts.machineConfirmed && !!id.companyNumber && id.companyNumber.trim().toLowerCase() === want;
}

export function machineMatches(expected: string, actual: string): boolean {
  return expected.trim().toLowerCase() === actual.trim().toLowerCase();
}

// ── open-period error text (#36) ─────────────────────────────────────────────────────────────────
// "Outside the open period" alone is a dead end for someone who typed the wrong financial year. Name the
// period, name the year the date falls in, and say how to fix it. fyStartMonthDay defaults to Indian
// April-March when the period does not give it.
export function financialYearLabel(isoDate: string, fyStartIso: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  const [sm, sd] = fyStartIso && /^\d{4}-\d{2}-\d{2}$/.test(fyStartIso) ? [Number(fyStartIso.slice(5, 7)), Number(fyStartIso.slice(8, 10))] : [4, 1];
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const startYear = (mo > sm || (mo === sm && d >= sd)) ? y : y - 1;
  return sm === 1 && sd === 1 ? `FY ${startYear}` : `FY ${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

export function describeOutOfPeriod(date: string, period: { fyFrom: string | null; fyTo: string | null; booksFrom?: string | null }): { message: string; remedy: string } {
  const lo = period.booksFrom || period.fyFrom;
  const dateFy = financialYearLabel(date, period.fyFrom);
  const openFy = period.fyFrom ? financialYearLabel(period.fyFrom, period.fyFrom) : null;
  const beforeBooks = !!period.booksFrom && date < period.booksFrom;
  const message = `Voucher date ${date} is outside the company's open period (${lo ?? '?'} to ${period.fyTo ?? '?'}).`
    + (period.booksFrom ? ` Books begin on ${period.booksFrom}.` : '')
    + (dateFy && openFy && dateFy !== openFy ? ` The date is in ${dateFy}; the company is open for ${openFy}.` : '');
  const remedy = beforeBooks
    ? `This date is before the company's books begin (${period.booksFrom}), so Tally cannot take it. Check the date with the user; if it is right, the entry belongs in an earlier company or the books-beginning date must change in Tally (Alt+F3 > Alter company).`
    : `Check the date with the user. If it is right, change the period in Tally to cover it (press F2 on the Gateway of Tally and set the period${dateFy ? ` to ${dateFy}` : ''}), then try again. If the date is wrong, correct it and post again.`;
  return { message, remedy };
}

// ── read-surface helpers (#92 H-6, #93 H-7) ────────────────────────────────
// Explicit row count so an empty-but-successful read (count:0) is distinguishable from a failure
// (which routes through errorResult). Non-arrays → 0.
export function rowCount(data: unknown): number {
  return Array.isArray(data) ? data.length : 0;
}

// The display name of a master row, defensively: prefer a `name` field, else the first column value.
function masterRowName(row: unknown): string {
  if (row && typeof row === 'object') {
    const r = row as Record<string, unknown>;
    if ('name' in r) return String(r.name ?? '');
    const vals = Object.values(r);
    return vals.length ? String(vals[0] ?? '') : '';
  }
  return String(row ?? '');
}

// Dumb, deterministic filter for search-master (#93): case-insensitive substring or prefix match on
// the row name only. NO ranking, NO fuzzy scoring, NO reordering — matches are returned in source
// order. Empty/blank query returns all rows unchanged (behaves like list-master).
export function filterMasterRows<T>(rows: T[], query: string, mode: 'substring' | 'prefix' = 'substring'): T[] {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(row => {
    const name = masterRowName(row).toLowerCase();
    return mode === 'prefix' ? name.startsWith(q) : name.includes(q);
  });
}

// Normalize a company name for fuzzy comparison: lowercase, drop everything
// except letters and digits. Lets us match "Ross Computer Pvt Ltd" against
// "ROSS COMPUTERS PVT. LTD." despite differing punctuation, case, and plurals
// (well, almost — plurals still differ; substring match below handles that).
function normalizeCompanyName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Standard Levenshtein distance — number of single-character edits (insertions,
// deletions, substitutions) to transform `a` into `b`. O(n*m) memory and time;
// fine for short strings like company names. Used as the last fuzzy-match tier
// to catch typos and plural mismatches (e.g. "Computer" vs "Computers").
// Defense-in-depth cap on the O(n*m) DP matrix. Callers should bound their inputs
// (e.g. set-active-company caps companyName at 256), but this guard makes the
// function self-safe: a pathological multi-KB string can't allocate a huge matrix.
// Beyond this length no realistic company name matches anyway, so returning the
// length delta (a lower bound on the true distance, always > any sane maxDist)
// safely reports "no fuzzy match" without touching the matrix.
const LEVENSHTEIN_MAX_LEN = 256;

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (a.length > LEVENSHTEIN_MAX_LEN || b.length > LEVENSHTEIN_MAX_LEN) {
    return Math.abs(a.length - b.length) || Math.max(a.length, b.length);
  }
  const dp: number[][] = [];
  for (let i = 0; i <= a.length; i++) {
    dp.push(new Array(b.length + 1).fill(0));
    dp[i][0] = i;
  }
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// Finds the loaded company that best matches `target`. Returns the EXACT
// Tally-side name (preserving case + punctuation) so the caller can use it
// in subsequent queries. Returns null when nothing matches.
//
// Match tiers (first one that hits wins):
//   1. Case-insensitive exact match
//   2. Normalized exact match (strip case + punctuation + whitespace)
//   3. Normalized substring match — either direction, so "Ross" matches
//      "Ross Computers Pvt. Ltd." and vice versa
//   4. Levenshtein distance ≤ 15% of longer name length (min 2) — catches
//      single-char typos and plural mismatches like "Computer" vs "Computers"
export function findMatchingLoadedCompany(target: string, loaded: string[]): string | null {
  if (!loaded || loaded.length === 0 || !target) return null;
  const t = target.toLowerCase();
  for (const c of loaded) {
    if (c.toLowerCase() === t) return c;
  }
  const tn = normalizeCompanyName(target);
  if (!tn) return null;
  for (const c of loaded) {
    if (normalizeCompanyName(c) === tn) return c;
  }
  for (const c of loaded) {
    const cn = normalizeCompanyName(c);
    if (cn.includes(tn) || tn.includes(cn)) return c;
  }
  let best: { name: string; dist: number } | null = null;
  for (const c of loaded) {
    const cn = normalizeCompanyName(c);
    const dist = levenshteinDistance(tn, cn);
    const maxDist = Math.max(2, Math.floor(Math.max(tn.length, cn.length) * 0.15));
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = { name: c, dist };
    }
  }
  return best ? best.name : null;
}

// Runs an async boolean probe up to `attempts` times with a small backoff and
// returns true as soon as any attempt succeeds — used by the `status` tool to
// absorb a single transient Tally/agent blip so the reported state doesn't flap
// between calls. A throwing probe counts as a miss. `sleep` is injectable so the
// retry logic can be unit-tested without real delays.
export async function probeWithRetry(
  probe: () => Promise<boolean>,
  attempts = 3,
  backoffMs = 150,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise(r => setTimeout(r, ms))
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    try {
      if (await probe()) return true;
    } catch {
      // treat an error as a miss and keep retrying
    }
    if (i < attempts - 1) await sleep(backoffMs);
  }
  return false;
}

// Like probeWithRetry but returns the produced value: retries an operation up to `attempts` times
// until `isSuccess` holds, with backoff. Used for the self-healing unlock loop (#89 H-3) — on a
// keystroke miss the whole select-and-unlock is re-dispatched (the agent re-keys + re-verifies each
// attempt) before the host surrenders PASSWORD_REQUIRED. Returns the last value + the attempt count.
export async function retryForResult<T>(
  attempt: () => Promise<T | null>,
  isSuccess: (r: T | null) => boolean,
  attempts = 3,
  backoffMs = 400,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise(r => setTimeout(r, ms))
): Promise<{ result: T | null; attempts: number }> {
  let last: T | null = null;
  for (let i = 0; i < attempts; i++) {
    try { last = await attempt(); } catch { last = null; }
    if (isSuccess(last)) return { result: last, attempts: i + 1 };
    if (i < attempts - 1) await sleep(backoffMs);
  }
  return { result: last, attempts };
}

// open-company strategy renames (#24): the old tdl-* names implied a TDL *load*
// primitive, but these strategies only verify (no XML/TDL load primitive exists).
// Old names stay accepted as deprecated aliases for one release.
const OPEN_COMPANY_STRATEGY_ALIASES: Record<string, string> = {
  'tdl-load': 'verify-svcurrentcompany',
  'tdl-connect': 'verify-in-loaded-list',
};
export function normalizeOpenCompanyStrategy(s: string): { strategy: string; deprecatedAlias: string | null } {
  const alias = OPEN_COMPANY_STRATEGY_ALIASES[s];
  return alias ? { strategy: alias, deprecatedAlias: s } : { strategy: s, deprecatedAlias: null };
}

// Extracts the <TALLYREQUEST> verb from a raw Tally XML envelope (e.g. "Export",
// "Import", "Alter", "Delete"), lowercased, or null if none is present. Used to
// keep the raw-XML debug probe read-only by default: only "export" reads data;
// Import/Alter/Delete mutate it. Tolerates attributes and surrounding whitespace.
export function parseTallyRequestVerb(xml: string): string | null {
  const m = /<TALLYREQUEST\b[^>]*>\s*([^<\s]+)\s*<\/TALLYREQUEST>/i.exec(xml);
  return m ? m[1].toLowerCase() : null;
}

// Whether a raw envelope may be treated as a READ. Deliberately an allow-list of one: the envelope
// must contain exactly one <TALLYREQUEST> element and its whole text must be "Export" (or the legacy
// spelling "Export Data"). Everything else is a write — "Import Data", Alter, Delete, a verb this
// code has never heard of, an envelope with no verb, an encoded or CDATA-wrapped verb, or more than
// one TALLYREQUEST element (a decoy Export next to the real verb). Guessing "read" for something
// unrecognised is how a read-only guard gets bypassed, so unknown means write.
export function isReadOnlyTallyRequest(xml: string): boolean {
  if (typeof xml !== 'string') return false;
  const elements = xml.match(/<\s*TALLYREQUEST\b/gi) ?? [];
  if (elements.length !== 1) return false;
  const m = /<TALLYREQUEST\b[^>]*>([^<]*)<\/TALLYREQUEST\s*>/i.exec(xml);
  if (!m) return false;
  const verb = m[1].trim().replace(/\s+/g, ' ').toLowerCase();
  return verb === 'export' || verb === 'export data';
}

// Decides whether the raw XML probe may post an envelope. Order matters: READONLY_MODE is an
// operator decision and wins over everything the caller sends.
export function rawXmlProbeGate(
  xml: string,
  allowWrite: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { allowed: true; write: boolean } | { allowed: false; code: 'PRECONDITION_FAILED' | 'READONLY'; message: string; remedy: string } {
  if (env.TALLY_DEBUG_XML !== '1') {
    return { allowed: false, code: 'PRECONDITION_FAILED', message: 'Raw XML probe is disabled.', remedy: 'Set TALLY_DEBUG_XML=1 in the server env to enable raw XML probes.' };
  }
  // READONLY_MODE refuses the probe altogether, Export included: a raw envelope can carry inline
  // TDL, and what caller-written TDL does when Tally evaluates it cannot be proven read-only from
  // the verb. The wrapped read tools build their own XML and remain available.
  if (env.READONLY_MODE === 'true') {
    return { allowed: false, code: 'READONLY', message: 'The raw XML probe is disabled in READONLY_MODE: a raw envelope (even an Export) can carry TDL whose effects cannot be verified as read-only.', remedy: 'Use the wrapped read tools, or unset READONLY_MODE on the server to use the probe.' };
  }
  if (isReadOnlyTallyRequest(xml)) return { allowed: true, write: false };
  const verb = parseTallyRequestVerb(xml);
  if (allowWrite !== true) {
    return { allowed: false, code: 'PRECONDITION_FAILED', message: `Refusing TALLYREQUEST "${verb ?? '(none)'}" — this probe is read-only by default and only a single, plain "Export" request is treated as a read.`, remedy: 'If you genuinely intend a write (Import/Alter/Delete), re-call with allowWrite: true.' };
  }
  return { allowed: true, write: true };
}

// Gate for the free-form GUI tools. gui-screenshot only looks. gui-send-keys injects arbitrary
// keystrokes into Tally, and there is no subset of keys that can navigate menus yet cannot also
// create, alter or delete a voucher (letters are menu hotkeys, Enter accepts, Alt+D deletes) — so
// in READONLY_MODE it is refused outright rather than filtered. Company loading and unlocking stay
// available in read-only mode through the fixed-sequence tools (load-company, switch-company,
// unlock-stored-credentials), which do not take caller-chosen keys.
export function guiControlGate(
  tool: 'gui-screenshot' | 'gui-send-keys',
  env: NodeJS.ProcessEnv = process.env,
): { allowed: true } | { allowed: false; code: 'PRECONDITION_FAILED' | 'READONLY'; message: string; remedy: string } {
  if (env.ENABLE_GUI_CONTROL !== 'true') {
    return { allowed: false, code: 'PRECONDITION_FAILED', message: 'GUI control is disabled.', remedy: 'Set ENABLE_GUI_CONTROL=true (and restart the service) to enable gui-screenshot / gui-send-keys.' };
  }
  if (tool === 'gui-send-keys' && env.READONLY_MODE === 'true') {
    return { allowed: false, code: 'READONLY', message: 'gui-send-keys is disabled in READONLY_MODE: keystrokes can create, alter or delete data in Tally.', remedy: 'Use load-company / switch-company / unlock-stored-credentials to open a company, and gui-screenshot to look. Unset READONLY_MODE on the server to allow free-form keystrokes.' };
  }
  return { allowed: true };
}

// Minimal path interface so the containment check can be unit-tested against
// both posix and win32 semantics regardless of the host OS.
type PathLike = { resolve: (...segments: string[]) => string; sep: string };

// Returns true when `candidate` resolves to `root` itself or a path strictly
// inside it. Canonicalizes both sides and compares on a separator boundary so
// "/data/../etc" or a sibling like "/data-evil" cannot pass as "/data".
export function isPathWithinRoots(candidate: string, roots: string[], p: PathLike = path): { ok: boolean; resolved: string } {
  const resolved = p.resolve(candidate);
  for (const root of roots) {
    if (!root) continue;
    const r = p.resolve(root);
    const rWithSep = r.endsWith(p.sep) ? r : r + p.sep;
    if (resolved === r || resolved.startsWith(rWithSep)) return { ok: true, resolved };
  }
  return { ok: false, resolved };
}

// Resolves the Tally executable to launch, refusing anything we cannot vouch for.
//
// TALLY_EXE_PATH arrives from .env, which the tray rewrites unelevated and over which the agent
// user holds Full Control (firstrun-config.ps1), while the service runs as LocalSystem. Passing
// that value to a shell was a straightforward path to SYSTEM; this narrows it to executables
// sitting under a trusted root.
//
// TWO LIMITS, STATED PLAINLY, because a security control that overstates itself is worse than none:
//
//  1. The allowlist comes from TRUSTED_EXE_ROOTS_AT_STARTUP — captured from the real process
//     environment BEFORE .env is loaded — never from .env itself. Otherwise an attacker widens the
//     allowlist in the same write that poisons the path.
//  2. Containment is a prefix test, not a permission test. %ProgramFiles% is only a boundary while
//     nothing user-writable sits inside it, and our own installer breaks that: tally-mcp.iss:144-145
//     grants Users modify on {app}\\logs and {app}\\data. Those subtrees are excluded below, but the
//     general property ("nothing under a trusted root is attacker-writable") is the installer's to
//     guarantee, not this function's. Moving logs/ and data/ out of Program Files is tracked as part
//     of #172's installer workstream; until then, treat this as narrowing the hole, not closing it.
export function resolveTallyExePath(opts: {
  env?: Record<string, string | undefined>;
  p?: PathLike;
  rootsOverride?: string;
  excludeRoots?: string[];
} = {}): { ok: boolean; exe: string; roots: string[]; reason?: string } {
  const env = opts.env ?? process.env;
  const p = opts.p ?? path;
  const rootsOverride = opts.rootsOverride !== undefined ? opts.rootsOverride : TRUSTED_EXE_ROOTS_AT_STARTUP;
  const excludeRoots = opts.excludeRoots ?? [MCP_INSTALL_ROOT];

  // Windows environment variable names are case-insensitive, and process.env is a proxy that
  // honours that — but a plain object (a test fixture, or an env captured through a shell that
  // upper-cases names) is not. Look up case-insensitively so the guard behaves the same however
  // the environment reaches it; getting this wrong makes it fall back to fewer roots and refuse
  // the real Tally binary, which reads to the user as "Tally will not start".
  const getEnv = (name: string): string | undefined => {
    const direct = env[name];
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
    return undefined;
  };

  // Strip surrounding quotes as well as whitespace: operators paste quoted paths into .env, and a
  // quoted value would otherwise fail containment for a reason nobody could diagnose.
  const exe = (getEnv('TALLY_EXE_PATH') || 'C:\\Program Files\\TallyPrimeEditLog\\tally.exe')
    .trim()
    .replace(/^"+|"+$/g, '')
    .trim();

  const explicit = (rootsOverride || '').split(';').map(r => r.trim()).filter(Boolean);
  const roots = explicit.length
    ? explicit
    : [getEnv('ProgramFiles'), getEnv('ProgramFiles(x86)')].filter((r): r is string => Boolean(r));

  if (!roots.length) {
    return { ok: false, exe, roots, reason: 'no trusted root is known — set TALLY_ALLOWED_EXE_ROOTS in the machine environment' };
  }
  if (!/\.exe$/i.test(exe)) {
    return { ok: false, exe, roots, reason: 'TALLY_EXE_PATH does not name an .exe' };
  }

  // Windows paths are case-insensitive, so compare folded — otherwise a correctly-spelled path in
  // the wrong case is refused with a message that makes no sense to the person reading it.
  const fold = (v: string) => (p.sep === '\\' ? v.toLowerCase() : v);
  const resolved = p.resolve(exe);
  const within = isPathWithinRoots(fold(resolved), roots.map(fold), p);
  if (!within.ok) {
    return { ok: false, exe: resolved, roots, reason: `TALLY_EXE_PATH resolves outside the trusted roots (${roots.join(', ')})` };
  }

  const excluded = isPathWithinRoots(fold(resolved), excludeRoots.map(fold), p);
  if (excluded.ok) {
    return { ok: false, exe: resolved, roots, reason: 'TALLY_EXE_PATH resolves inside the MCP install tree, which contains user-writable directories' };
  }

  return { ok: true, exe: resolved, roots };
}

// Parses tally.ini content and returns the list of company IDs in `Load=` directives under [TALLY].
// Tally Prime auto-loads each Load=<id> entry on startup when Default Companies=Yes.
export function parseTallyIniLoads(iniContent: string): string[] {
  const matches = iniContent.matchAll(/^[ \t]*Load[ \t]*=[ \t]*([^\r\n;]+?)[ \t]*$/gim);
  return Array.from(matches, m => m[1].trim()).filter(s => s.length > 0);
}

// Returns the value of the `Data=<path>` directive from tally.ini, or null if absent.
// This is Tally Prime's canonical setting for where company folders live — preferred over
// any external assumption about paths.
export function parseTallyIniDataPath(iniContent: string): string | null {
  const m = iniContent.match(/^[ \t]*Data[ \t]*=[ \t]*([^\r\n;]+?)[ \t]*$/im);
  return m ? m[1].trim() : null;
}

// Returns a new tally.ini string with the Load= lines replaced by exactly `companyIds`.
// Preserves all other content; inserts new lines after `Default Companies=` (or [TALLY] header) to keep grouping clean.
// Preserves the original line ending style (CRLF vs LF).
export function rewriteTallyIniLoads(iniContent: string, companyIds: string[]): string {
  const eol = iniContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = iniContent.split(/\r?\n/);
  const filtered = lines.filter(l => !/^[ \t]*Load[ \t]*=/i.test(l));
  const dcIdx = filtered.findIndex(l => /^[ \t]*Default Companies[ \t]*=/i.test(l));
  let insertAt: number;
  if (dcIdx >= 0) {
    insertAt = dcIdx + 1;
  } else {
    const tallyIdx = filtered.findIndex(l => /^[ \t]*\[TALLY\][ \t]*$/i.test(l));
    insertAt = tallyIdx >= 0 ? tallyIdx + 1 : filtered.length;
  }
  filtered.splice(insertAt, 0, ...companyIds.map(id => `Load=${id}`));
  return filtered.join(eol);
}

// Atomically writes content to filePath using a temp-file + rename pattern (no torn writes if the
// process dies mid-write). Also important for the GUI-agent IPC files (_mcp_gui_command.json): the
// rename replaces the target with a freshly created inode, so it re-inherits the directory ACL every
// write. An in-place fs.writeFileSync would preserve a stale/narrower ACL on an existing file, which
// is how the agent (running under a UAC-filtered "Limited" token that drops Administrators) ends up
// with "Access is denied" reading commands the SYSTEM service wrote.
function atomicWriteFile(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf-8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    // Don't leak the temp file if the rename loses (e.g. target briefly open by the agent's
    // ReadAllText, or an AV scan) — otherwise .tmp.* orphans accumulate on this high-frequency path.
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// Scans a Tally data directory and returns one entry per digit-named folder, with the company name extracted from Company.900 when present.
// Returns [] if dataPath does not exist. Folders without a parseable Company.900 still appear with name=''.
export function scanCompanyFolders(dataPath: string): Array<{ folder: string; name: string }> {
  if (!fs.existsSync(dataPath)) return [];
  const entries = fs.readdirSync(dataPath, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && /^\d+$/.test(e.name))
    .map(e => {
      // Use the shared BFS finder so nested Edit Log layouts (Company.1800 one
      // level deeper) resolve a name too, instead of leaving it blank.
      const found = findCompanyMetadataFile(path.join(dataPath, e.name), 3);
      const name = found ? extractCompanyNameFromMetadataFile(found.metaPath) : '';
      return { folder: e.name, name };
    });
}

// Reads a company name from a Tally Company.* metadata file (Company.900 for stock layouts,
// Company.1800 for Tally Prime Edit Log). The files are UTF-16LE blobs with a leading binary
// header followed by the human-readable company name. We strip non-printable bytes and
// extract the longest run of letters/spaces/punctuation that looks like a company name.
// Returns '' if the file cannot be read or no name is recoverable.
export function extractCompanyNameFromMetadataFile(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const buf = fs.readFileSync(filePath);
    const text = buf.toString('utf16le').replace(/[^\x20-\x7Eऀ-ॿ]/g, ' ').trim();
    const match = text.match(/[A-Za-zऀ-ॿ][\w\sऀ-ॿ.&(),-]{2,}/);
    return match ? match[0].trim() : '';
  } catch {
    return '';
  }
}

// Finds the first Company.900 (flat layout) or Company.1800 (Edit Log nested layout)
// under `root`, BFS to maxDepth. Returns the metadata path + a layout marker
// (depth 0 = flat, depth >= 1 = nested). Shared by scanAvailableCompanies,
// scanCompanyFolders, and list-companies so every folder-scanning path recovers
// names the same robust way (fixes blank names for nested-layout folders).
export function findCompanyMetadataFile(root: string, maxDepth = 3): { metaPath: string; layout: 'flat' | 'nested' } | null {
  type Frame = { dir: string; depth: number };
  const queue: Frame[] = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && /^Company\.(900|1800)$/i.test(entry.name)) {
        return { metaPath: path.join(dir, entry.name), layout: depth === 0 ? 'flat' : 'nested' };
      }
    }
    if (depth < maxDepth) {
      for (const entry of entries) {
        if (entry.isDirectory()) queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
  }
  return null;
}

// Describes a discovered company and its load-readiness — the structured shape returned by
// list-available-companies. A caller (LLM or human) gets enough context here to:
//   - decide which company to load (folderId / displayName)
//   - know whether data files are present (hasData) before risking a load
//   - know whether to prompt the human for credentials (requiresCredentials)
//   - deal with both layouts: traditional <data>/<id>/Company.900 and Edit Log's <data>/<id>/<id>/Company.1800
export type AvailableCompany = {
  folderId: string;
  folderPath: string;
  displayName: string;
  hasData: boolean;
  dataFilePath: string | null;
  requiresCredentials: boolean | null;  // null = unknown; only true/false when the credential-hint config is present
  knownUsername: string | null;
  notes: string;
};

// Optional credential-hint config. Mapping of folder id → known credential metadata.
// Allows callers to know up-front whether to ask the human for credentials (issue #16, piece C).
// We never store passwords here — only the hint that one is needed.
export type CompaniesConfig = {
  [folderId: string]: {
    requiresCredentials?: boolean;
    knownUsername?: string;
    notes?: string;
  };
};

// Company registry entry — one configured alias the user can refer to from an LLM ("load main").
// Passwords live in `passwordEnc` as a DPAPI-encrypted base64 blob; plaintext never touches disk.
export type CompanyEntry = {
  alias: string;
  extraAliases?: string[];
  folderId: string;
  displayName?: string;
  username?: string;
  passwordEnc?: string;
  notes?: string;
};

// The on-disk shape of .tally-mcp-companies.json after the registry feature.
// Old-shape files (a flat { folderId: hints } map) are migrated into `legacyHints` on read;
// `companies` starts empty and is populated via the Manage Companies dashboard.
// Path: <dataPath>/.tally-mcp-companies.json by default, or override via TALLY_COMPANIES_CONFIG env var.
export type CompanyRegistry = {
  schemaVersion: 1;
  companies: CompanyEntry[];
  legacyHints?: CompaniesConfig;
};

export const EMPTY_COMPANY_REGISTRY: CompanyRegistry = {
  schemaVersion: 1,
  companies: [],
};

function isNewRegistryShape(parsed: any): parsed is CompanyRegistry {
  return !!parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && parsed.schemaVersion === 1
    && Array.isArray(parsed.companies);
}

// Back-compat reader — returns just the flat hints. Used by scanAvailableCompanies and any other
// caller that only cares about "does this folderId need a credential prompt." New code should
// prefer loadCompanyRegistry instead.
export function loadCompaniesConfig(configPath: string): CompaniesConfig {
  try {
    if (!fs.existsSync(configPath)) return {};
    const raw = fs.readFileSync(configPath, 'utf-8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    if (isNewRegistryShape(parsed)) return parsed.legacyHints ?? {};
    return parsed as CompaniesConfig;
  } catch {
    return {};
  }
}

// Reads the full registry. Migrates old-shape files in-memory only — does NOT write back.
// Persistence happens through saveCompanyRegistry, called from the Manage Companies dashboard.
export function loadCompanyRegistry(configPath: string): CompanyRegistry {
  try {
    if (!fs.existsSync(configPath)) return { schemaVersion: 1, companies: [] };
    const raw = fs.readFileSync(configPath, 'utf-8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { schemaVersion: 1, companies: [] };
    }
    if (isNewRegistryShape(parsed)) return parsed;
    return {
      schemaVersion: 1,
      companies: [],
      legacyHints: parsed as CompaniesConfig,
    };
  } catch {
    return { schemaVersion: 1, companies: [] };
  }
}

// Atomic write of the registry. Used by the Manage Companies dashboard on save.
// Caller is responsible for ensuring passwordEnc fields are already DPAPI-encrypted —
// this function never sees plaintext and never transforms entries.
export function saveCompanyRegistry(configPath: string, registry: CompanyRegistry): void {
  atomicWriteFile(configPath, JSON.stringify(registry, null, 2) + '\n');
}

// Case-insensitive exact-match lookup against alias + extraAliases. Returns null if no match —
// callers should surface the list of valid aliases in the error so the LLM can recover.
export function findCompanyByAlias(registry: CompanyRegistry, alias: string): CompanyEntry | null {
  const target = alias.trim().toLowerCase();
  if (!target) return null;
  for (const c of registry.companies) {
    if (c.alias.trim().toLowerCase() === target) return c;
    if (c.extraAliases?.some(a => a.trim().toLowerCase() === target)) return c;
  }
  return null;
}

// Resolves a vault entry for unlock-stored-credentials from an alias, folder id, or display name
// (deterministic, exact — no fuzzy matching). Returns null when nothing configured matches.
export function resolveVaultEntry(registry: CompanyRegistry, company: string): CompanyEntry | null {
  const byAlias = findCompanyByAlias(registry, company);
  if (byAlias) return byAlias;
  const id = (company ?? '').trim();
  const q = id.toLowerCase();
  if (!q) return null;
  return registry.companies.find(c => c.folderId === id || (c.displayName ?? '').trim().toLowerCase() === q) ?? null;
}

// Returns every alias the user could legitimately type — main alias + extra aliases, deduped,
// in declaration order. Used in error messages when an unknown alias is requested.
export function listConfiguredAliases(registry: CompanyRegistry): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of registry.companies) {
    for (const a of [c.alias, ...(c.extraAliases ?? [])]) {
      const key = a.trim().toLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(a);
      }
    }
  }
  return out;
}

// Absolute path to a script shipped in scripts/, resolved from THIS module's location rather than
// the process working directory. Compiled output lives in dist/, so scripts/ is one level up.
// Anything cwd-relative breaks under a stdio deployment, where the MCP client picks the cwd.
export function resolveScriptPath(...segments: string[]): string {
  return path.resolve(import.meta.dirname, '..', 'scripts', ...segments);
}

// Path to the PowerShell helper that performs the actual DPAPI Protect/Unprotect.
function dpapiHelperPath(): string {
  return resolveScriptPath('dpapi-helper.ps1');
}

// Spawns the DPAPI helper with input on stdin (never command-line args, so secrets don't
// appear in process listings). Returns the helper's stdout as a string. Throws if the helper
// exits non-zero, returns empty output, or cannot be spawned.
function runDpapiHelper(action: 'encrypt' | 'decrypt', input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', dpapiHelperPath(), '-Action', action],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf-8'); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`dpapi-helper ${action} exited ${code}: ${stderr.trim() || 'unknown error'}`));
        return;
      }
      if (!stdout) {
        reject(new Error(`dpapi-helper ${action} returned empty output`));
        return;
      }
      resolve(stdout);
    });
    child.stdin.end(input, 'utf-8');
  });
}

// Encrypts a password using Windows DPAPI (LocalMachine scope). Returns a base64 blob suitable
// for storage in CompanyEntry.passwordEnc. The plaintext is passed via stdin to the helper
// process — it never appears on the command line or in any log.
export async function encryptPasswordViaDpapi(plaintext: string): Promise<string> {
  if (!plaintext) throw new Error('encryptPasswordViaDpapi: plaintext is empty');
  return runDpapiHelper('encrypt', plaintext);
}

// Decrypts a DPAPI blob previously produced by encryptPasswordViaDpapi. Throws if the blob was
// encrypted on a different machine, with a different scope, or has been tampered with.
export async function decryptPasswordViaDpapi(blob: string): Promise<string> {
  if (!blob) throw new Error('decryptPasswordViaDpapi: blob is empty');
  return runDpapiHelper('decrypt', blob);
}

// Recursively scans a Tally data directory for company folders and extracts everything we can
// without touching Tally itself. Handles both layouts:
//   - Stock Tally Prime: <data>/<id>/Company.900
//   - Tally Prime Edit Log: <data>/<id>/<id>/Company.1800   (data files one level deeper)
//
// Returns one entry per top-level digit-named folder (the canonical "company id"), with a
// `dataFilePath` pointing at the first .900/.1800 found anywhere in the tree (we walk depth-first
// up to maxDepth=3 to bound cost on pathological filesystems). hasData=false means the folder
// exists but no Company.* metadata file was found — usually indicates an empty placeholder.
//
// If `configPath` is supplied, credential-hint metadata from that JSON file is merged into the
// output so callers can short-circuit credential prompting for known-clean companies.
export function scanAvailableCompanies(
  dataPath: string,
  configPath?: string
): AvailableCompany[] {
  if (!fs.existsSync(dataPath)) return [];

  const config = configPath ? loadCompaniesConfig(configPath) : {};

  const entries = fs.readdirSync(dataPath, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && /^\d+$/.test(e.name))
    .map(e => {
      const folderPath = path.join(dataPath, e.name);
      const found = findCompanyMetadataFile(folderPath, 3);
      const displayName = found ? extractCompanyNameFromMetadataFile(found.metaPath) : '';

      const hint = config[e.name] || {};
      const requiresCredentials = typeof hint.requiresCredentials === 'boolean' ? hint.requiresCredentials : null;
      const knownUsername = typeof hint.knownUsername === 'string' && hint.knownUsername.length > 0 ? hint.knownUsername : null;

      const notesPieces: string[] = [];
      if (found?.layout === 'nested') notesPieces.push('Edit Log nested layout (data one level deep)');
      if (typeof hint.notes === 'string' && hint.notes.length > 0) notesPieces.push(hint.notes);
      if (!found) notesPieces.push('No Company.900/.1800 found — likely empty/placeholder folder');

      return {
        folderId: e.name,
        folderPath,
        displayName,
        hasData: !!found,
        dataFilePath: found ? found.metaPath : null,
        requiresCredentials,
        knownUsername,
        notes: notesPieces.join('; ')
      };
    });
}

// Resolves a user-supplied company identifier (folder id like "100000", or company name like "Ross Industries") to a unique folder id.
// Pure function — no filesystem access. Caller passes the folder list from scanCompanyFolders().
//
// Match rules:
//   - If input is digit-only, treat it as a folder id; success only if a folder with that id exists in `folders`.
//   - Otherwise, do a case-insensitive name match against folders[].name.
//   - 0 matches → not-found.
//   - 1 match → ok.
//   - 2+ matches by name → ambiguous (caller must surface the folder ids and ask the user to disambiguate).
export type ResolveCompanyResult =
  | { kind: 'ok'; folderId: string; companyName: string; matchedBy: 'id' | 'name' }
  | { kind: 'ambiguous'; matches: Array<{ folder: string; name: string }> }
  | { kind: 'not-found'; available: Array<{ folder: string; name: string }> };

export function resolveCompanyInput(input: string, folders: Array<{ folder: string; name: string }>): ResolveCompanyResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) return { kind: 'not-found', available: folders };
  if (/^\d+$/.test(trimmed)) {
    const found = folders.find(f => f.folder === trimmed);
    if (found) return { kind: 'ok', folderId: found.folder, companyName: found.name, matchedBy: 'id' };
    return { kind: 'not-found', available: folders };
  }
  const lc = trimmed.toLowerCase();
  const nameMatches = folders.filter(f => f.name.length > 0 && f.name.toLowerCase() === lc);
  if (nameMatches.length === 1) {
    return { kind: 'ok', folderId: nameMatches[0].folder, companyName: nameMatches[0].name, matchedBy: 'name' };
  }
  if (nameMatches.length > 1) return { kind: 'ambiguous', matches: nameMatches };
  return { kind: 'not-found', available: folders };
}

// Enriched, client-facing resolution result for the resolve-company tool (#59):
// one canonical record per match, joined against the alias registry (alias,
// isProtected) and the loaded list (isLoaded). Union-typed like the internal
// resolver so callers can branch on ok / ambiguous / not-found.
export type ResolvedCompanyRecord = {
  name: string;
  folderId: string;
  alias: string | null;
  isLoaded: boolean;
  isProtected: boolean;
  matchedBy: 'id' | 'name' | 'alias';
};
export type ResolveCompanyEnriched =
  | { kind: 'ok'; company: ResolvedCompanyRecord }
  | { kind: 'ambiguous'; matches: Array<{ folderId: string; name: string; alias: string | null }> }
  | { kind: 'not-found'; available: Array<{ folderId: string; name: string; alias: string | null }> };

// Pure resolver used by the resolve-company tool. Resolves a folder id, an exact
// company name, OR a configured alias to a single enriched record. No I/O — the
// caller supplies the folder list, the registry, and the loaded-company names.
export function resolveCompanyEnriched(
  query: string,
  folders: Array<{ folder: string; name: string }>,
  registry: CompanyRegistry,
  loadedNames: string[]
): ResolveCompanyEnriched {
  const aliasFor = (folderId: string): string | null =>
    registry.companies.find(c => c.folderId === folderId)?.alias ?? null;
  const isProtectedFor = (folderId: string): boolean => {
    const entry = registry.companies.find(c => c.folderId === folderId);
    if (entry && typeof entry.passwordEnc === 'string' && entry.passwordEnc.length > 0) return true;
    return registry.legacyHints?.[folderId]?.requiresCredentials === true;
  };
  const isLoadedName = (name: string): boolean => {
    const n = name.trim().toLowerCase();
    return n.length > 0 && loadedNames.some(l => l.trim().toLowerCase() === n);
  };
  // Resolve the real canonical display name by DETERMINISTIC precedence (#90 H-4), instead of
  // trusting the heuristic byte-scrape of the binary Company.900/1800 metadata (which can truncate
  // or garble the name):
  //   1. the live Tally-reported name if this company is loaded (authoritative exact casing),
  //   2. else the registry-configured displayName for this folderId (deterministic, user-set),
  //   3. else fall back to the scraped folder name.
  const canonicalName = (folderId: string, scrapedName: string): string => {
    const disp = registry.companies.find(c => c.folderId === folderId)?.displayName;
    // Prefer the exact live loaded name. Match BOTH the scrape and the registry displayName against
    // the loaded list with normalization/fuzzy (findMatchingLoadedCompany), so a configured name like
    // "Ross Computer Pvt Ltd" resolves to the loaded "ROSS COMPUTERS PVT. LTD." — which makes isLoaded
    // true and use-company's residency check pass instead of falsely reporting "not resident" (#2).
    for (const cand of [scrapedName, disp]) {
      if (cand && cand.trim()) {
        const live = findMatchingLoadedCompany(cand, loadedNames);
        if (live) return live;
      }
    }
    if (disp && disp.trim()) return disp;
    return scrapedName;
  };
  const record = (folderId: string, name: string, matchedBy: 'id' | 'name' | 'alias'): ResolvedCompanyRecord => {
    const canonical = canonicalName(folderId, name);
    return {
      name: canonical,
      folderId,
      alias: aliasFor(folderId),
      isLoaded: isLoadedName(canonical),
      isProtected: isProtectedFor(folderId),
      matchedBy,
    };
  };
  const withAlias = (list: Array<{ folder: string; name: string }>) =>
    list.map(f => ({ folderId: f.folder, name: f.name, alias: aliasFor(f.folder) }));

  const base = resolveCompanyInput(query, folders);
  if (base.kind === 'ok') {
    return { kind: 'ok', company: record(base.folderId, base.companyName, base.matchedBy) };
  }
  if (base.kind === 'ambiguous') {
    return { kind: 'ambiguous', matches: withAlias(base.matches) };
  }
  // not-found by id/name — try the alias registry before giving up.
  const entry = findCompanyByAlias(registry, query);
  if (entry) {
    // Pass the SCRAPED name; record()/canonicalName apply the deterministic precedence
    // (live Tally name → registry displayName → scrape), so a garbled scrape can't win over
    // the configured displayName (#90 H-4).
    const scraped = folders.find(f => f.folder === entry.folderId)?.name || '';
    return { kind: 'ok', company: record(entry.folderId, scraped, 'alias') };
  }
  return { kind: 'not-found', available: withAlias(base.available) };
}

// ── use-company orchestration (#87 H-1) ────────────────────────────────────
export type UseCompanyPlan =
  | { action: 'set-active'; company: ResolvedCompanyRecord }
  | { action: 'load-vault'; company: ResolvedCompanyRecord }    // configured registry entry → vault select-and-unlock
  | { action: 'load-restart'; company: ResolvedCompanyRecord }  // not resident, no vault entry → tally.ini restart
  | { action: 'error'; code: 'AMBIGUOUS' | 'COMPANY_NOT_FOUND' };

// Pure routing for use-company: given a resolved company, decide the single deterministic next action.
//   already loaded            → set-active (fast path: no restart, no keystrokes)
//   configured (has alias/vault) → load-vault (stored-credential select-and-unlock)
//   otherwise                 → load-restart (tally.ini rewrite + Tally restart)
export function planUseCompany(resolved: ResolveCompanyEnriched): UseCompanyPlan {
  if (resolved.kind === 'ambiguous') return { action: 'error', code: 'AMBIGUOUS' };
  if (resolved.kind === 'not-found') return { action: 'error', code: 'COMPANY_NOT_FOUND' };
  const c = resolved.company;
  if (c.isLoaded) return { action: 'set-active', company: c };
  if (c.alias) return { action: 'load-vault', company: c };
  return { action: 'load-restart', company: c };
}

// Resolves the configured Tally edition from env var. Defaults to "silver" — safer assumption since
// Silver is more restrictive (single company resident); Gold treated as Silver still works, just slower than necessary.
// Anything other than "gold" (case-insensitive) is treated as Silver.
// ── Entry order ─────────────────────────────────────────────────────────────────────────────────
//
// Which side leads inside a voucher: credits first, or debits first. Display only — Tally records
// debit-vs-credit in ISDEEMEDPOSITIVE and the sign of AMOUNT, never in line position — but it is
// what an accountant reads when they open the voucher or its Edit Log entry, and firms genuinely
// differ on it.
//
// UNSET IS A REAL STATE, not a synonym for the default. A fresh install has no answer yet, and this
// server does not want to pick one silently and have every voucher in someone's books read the
// wrong way round to them. `configured: false` is what makes the caller ask before the first write.
// An unrecognised value is treated the same way: better to ask than to act on a typo.
export function resolveEntryOrder(
  rawValue: string | undefined = process.env.ENTRY_ORDER
): { order: EntryOrder; configured: boolean } {
  const v = String(rawValue ?? '').trim().toLowerCase();
  if (v === 'credit-first' || v === 'debit-first') return { order: v, configured: true };
  return { order: 'credit-first', configured: false };
}

// Entry order is not one answer — it is one answer PER VOUCHER TYPE.
//
// Receipts and payments genuinely differ in which side an accountant expects to lead, and so do
// sales and purchases. A single global setting forces one of them to read wrong. Worse, voucher
// types are per-company and user-defined ("RM Purchase", "Contra - Mahad"), so this cannot be a
// fixed enum either.
//
// The map therefore grows as types are actually used: the first voucher of a type we have no answer
// for is refused, the caller asks the user about THAT type, and the answer is recorded. A user who
// says "same for everything" sets `default` instead and is never asked again.
export type EntryOrderConfig = {
  default?: EntryOrder | null;
  byVoucherType?: Record<string, EntryOrder>;
};

export const EMPTY_ENTRY_ORDER_CONFIG: EntryOrderConfig = { default: null, byVoucherType: {} };
// Shipped defaults for the four types nearly every book uses.
//
// There is one rule behind all four, and it is worth stating because it is what makes them
// defensible rather than arbitrary: THE PARTY LINE LEADS.
//
//   Purchase  Cr Creditor  / Dr Purchases   -> credit-first
//   Sales     Dr Debtor    / Cr Sales       -> debit-first
//   Receipt   Cr Party     / Dr Bank        -> credit-first
//   Payment   Dr Party     / Cr Bank        -> debit-first
//
// which is also the order Tally itself prompts for them, so a voucher written by this server reads
// the way one keyed in by hand does.
//
// EXACT names only, matched case-insensitively. Deliberately NOT a prefix or substring match: a
// company's "Purchase Return" behaves like a credit note, not like a purchase, and inferring a base
// type from a name is exactly the kind of guess that produces a voucher reading backwards. Custom
// types get asked about, like any other unknown type.
export const BUILT_IN_ENTRY_ORDER: Record<string, EntryOrder> = {
  Purchase: 'credit-first',
  Sales: 'debit-first',
  Receipt: 'credit-first',
  Payment: 'debit-first',
};


export function entryOrderConfigPath(): string {
  if (process.env.TALLY_ENTRY_ORDER_CONFIG) return process.env.TALLY_ENTRY_ORDER_CONFIG;
  // Beside the company registry rather than in .env: this map is written repeatedly and holds
  // user-defined type names, and TALLY_DATA_PATH is writable by the user on both deployment modes
  // (a service install's .env sits under Program Files and needs an administrator).
  const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
  return path.join(dataPath, '.tally-mcp-entry-order.json');
}

// Tolerant by design. A missing file is the normal first-run state, and a corrupt one must not take
// voucher writing down — it degrades to "nothing configured", which makes the caller ask again.
export function readEntryOrderConfig(configPath: string = entryOrderConfigPath()): EntryOrderConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const byVoucherType: Record<string, EntryOrder> = {};
    for (const [k, v] of Object.entries(raw?.byVoucherType ?? {})) {
      if (v === 'credit-first' || v === 'debit-first') byVoucherType[k] = v;
    }
    const def = raw?.default === 'credit-first' || raw?.default === 'debit-first' ? raw.default : null;
    return { default: def, byVoucherType };
  } catch {
    return { default: null, byVoucherType: {} };
  }
}

// Resolution for ONE voucher type. Pure, so the precedence can be tested without a disk.
//
// Precedence, most specific first:
//   1. an answer recorded for this exact voucher type
//   2. the user's "same for everything" default
//   3. ENTRY_ORDER in .env — the bootstrap an operator can set by hand, and what installs
//      configured before per-type support existed still carry
//   4. nothing: ASK. Not a default in disguise.
export function resolveEntryOrderFor(
  voucherType: string | undefined,
  config: EntryOrderConfig = readEntryOrderConfig(),
  envRaw: string | undefined = process.env.ENTRY_ORDER
): { order: EntryOrder; configured: boolean; source: 'voucher-type' | 'default' | 'env' | 'built-in' | 'none' } {
  const wanted = String(voucherType ?? '').trim().toLowerCase();
  if (wanted) {
    // Case-insensitive, matching how every other master name is compared in this server: a user
    // who typed "sales" once should not be asked again because Tally calls it "Sales".
    for (const [type, order] of Object.entries(config.byVoucherType ?? {})) {
      if (type.trim().toLowerCase() === wanted) return { order, configured: true, source: 'voucher-type' };
    }
  }
  if (config.default === 'credit-first' || config.default === 'debit-first') {
    return { order: config.default, configured: true, source: 'default' };
  }
  const fromEnv = resolveEntryOrder(envRaw);
  if (fromEnv.configured) return { order: fromEnv.order, configured: true, source: 'env' };

  // Only now do our own defaults apply. Everything above is something a HUMAN chose, and a human's
  // blanket "credit-first for everything" must beat a per-type default we shipped — otherwise
  // setting it would appear not to work on exactly the four types people post most.
  if (wanted) {
    for (const [type, order] of Object.entries(BUILT_IN_ENTRY_ORDER)) {
      if (type.toLowerCase() === wanted) return { order, configured: true, source: 'built-in' };
    }
  }
  return { order: 'credit-first', configured: false, source: 'none' };
}

// Records one answer. Passing no voucherType sets the "same for everything" default.
export function applyEntryOrderChoice(
  config: EntryOrderConfig,
  order: EntryOrder,
  voucherType?: string
): EntryOrderConfig {
  const next: EntryOrderConfig = {
    default: config.default ?? null,
    byVoucherType: { ...(config.byVoucherType ?? {}) }
  };
  if (voucherType && voucherType.trim()) {
    // Replace any existing entry for this type regardless of how it was cased when first stored,
    // so answering again corrects the old answer instead of sitting beside it.
    const wanted = voucherType.trim().toLowerCase();
    for (const key of Object.keys(next.byVoucherType!)) {
      if (key.trim().toLowerCase() === wanted) delete next.byVoucherType![key];
    }
    next.byVoucherType![voucherType.trim()] = order;
  } else {
    next.default = order;
  }
  return next;
}

// The .env this server was loaded from — the same path dotenv reads at startup, so what we write
// here is what the next start reads.
export function envFilePath(): string {
  return path.join(STATE_ROOT, '.env');
}

// Rewrites ONE key, leaving every other line — comments, ordering, spacing — exactly as it was.
// .env is a file the operator hand-edits and the installer generates; rewriting it wholesale from a
// parsed object would silently discard both. Pure, so the merge logic is testable without a disk.
export function upsertEnvLine(existing: string, key: string, value: string): string {
  const lines = existing.split(/\r?\n/);
  const re = new RegExp(`^\\s*${key}\\s*=`);
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    // A commented-out key is documentation, not configuration — leave it be and write a live one.
    if (/^\s*#/.test(lines[i])) continue;
    if (re.test(lines[i])) {
      lines[i] = `${key}=${value}`;
      replaced = true;
      break;   // only the FIRST live occurrence wins, matching how dotenv reads it
    }
  }
  if (!replaced) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`${key}=${value}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function getTallyEdition(rawValue: string | undefined = process.env.TALLY_EDITION): 'silver' | 'gold' {
  return String(rawValue || '').trim().toLowerCase() === 'gold' ? 'gold' : 'silver';
}

// Minimum GUI-agent version this server is willing to talk to. Bumped whenever load-company
// or open-company-debug start to depend on a new IPC field/action that older agents won't
// recognize. The agent reports its version on every response (see Write-Result in
// tally-gui-agent-v2.ps1). If a deploy ships a server expecting a newer agent than is running,
// we fail fast with a clear message instead of letting the agent silently no-op on unknown
// fields. (issue #15 - version handshake, option D).
// Raised to 1.8.0 for the multi-instance fix. This is not housekeeping: an agent older than 1.8.0
// resolves the Tally window with "first process named tally", so on a machine running two Tally
// versions it can keystroke into a DIFFERENT instance than the one the server reads from. Pairing a
// current server with a stale agent is exactly the silent wrong-window bug, so fail closed and make
// the operator restart the agent. (Local/in-session deployments never hit this check — they run the
// script shipped in the same install.)
// 1.9.0 (#24, #35): the agent refuses to type while someone is using the keyboard or mouse, or while the
// PC is locked or the session disconnected, and answers idle-status. Without it load-company's
// "nobody at the PC" check has nothing to ask.
export const REQUIRED_AGENT_VERSION = '1.9.0';

// The agent version that introduced the `switch-company` action. switch-company refuses to dispatch
// to an older agent (which would return "Unknown action" and leave Tally untouched) — but we also
// detect that message defensively in interpretSwitchResult, so the two guards agree.
export const SWITCH_COMPANY_MIN_AGENT_VERSION = '1.6.0';

// Pure decision (unit-tested): translate the GUI agent's switch-company response into a typed outcome.
// The agent's macro is open-loop but self-verifies against Tally's XML server (Write-VerifiedLoadResult),
// so its status is already ground-truthed: 'success' = target confirmed resident, 'error' = keystrokes
// took but nothing/‑wrong is loaded (usually credentials), 'unverified' = couldn't confirm either way.
export type SwitchOutcome =
  | { ok: true; message: string }
  | { ok: false; code: ToolErrorCode; message: string; remedy?: string };

export function interpretSwitchResult(
  resp: { status: string; message: string } | null,
  opts: { target: string; isProtected: boolean; hadCreds: boolean }
): SwitchOutcome {
  const target = opts.target;
  if (!resp) {
    return { ok: false, code: 'AGENT_UNREACHABLE', message: `The GUI agent did not respond while switching to "${target}".` };
  }
  const msg = (resp.message || '').trim();
  const status = (resp.status || '').toLowerCase();

  if (status === 'success') {
    return { ok: true, message: msg || `Switched the resident company to "${target}" (no Tally restart).` };
  }
  // An agent predating switch-company answers its default arm with "Unknown action: switch-company".
  if (/unknown action/i.test(msg)) {
    return {
      ok: false, code: 'AGENT_TOO_OLD',
      message: `The GUI agent does not support switch-company yet (needs v${SWITCH_COMPANY_MIN_AGENT_VERSION}+).`,
      remedy: 'Restart the agent to pick up the on-disk update (schtasks /End /TN TallyMCPAgent; schtasks /Run /TN TallyMCPAgent).',
    };
  }
  // The agent's entry-state fail-safe: a data-entry/modal screen was open, so it refused to switch.
  if (/unsaved|data.?entry|modal|quit\?/i.test(msg)) {
    return { ok: false, code: 'UNSAVED_ENTRY_OPEN', message: msg };
  }
  // 'unverified' = keystrokes sent but Tally's XML server couldn't confirm the target loaded.
  if (status === 'unverified') {
    return {
      ok: false, code: 'PRECONDITION_FAILED',
      message: `Could not verify the switch to "${target}": ${msg}`,
      remedy: 'Look with gui-screenshot (a dialog may be open), Escape back to the Gateway, then retry. If it persists, load-company will force it (but restarts Tally).',
    };
  }
  // status === 'error': keystrokes took but the target is not resident. For a protected company this is
  // almost always a credential problem (missing or wrong); otherwise the keystrokes missed the list.
  if (opts.isProtected) {
    return {
      ok: false, code: 'PASSWORD_REQUIRED',
      message: opts.hadCreds
        ? `"${target}" did not load — the stored credentials may be wrong: ${msg}`
        : `"${target}" is password-protected and no stored credentials were available: ${msg}`,
      remedy: 'Fix/add the password via tray > Manage Companies, or pass userName + password.',
    };
  }
  return {
    ok: false, code: 'PRECONDITION_FAILED',
    message: `Switch to "${target}" failed: ${msg}`,
    remedy: 'Confirm the folder id/name and that Tally was at the Gateway (not mid data-entry), then retry.',
  };
}

// Compares two MAJOR.MINOR.PATCH version strings. Returns true if `actual` is at least `required`.
// Missing/unparseable segments are treated as 0 — so "1" >= "1.0.0", "1.2" >= "1.1.99", etc.
// Non-numeric suffixes like "1.1.0-rc1" compare by their numeric prefix only ("1.1.0").
export function isAgentVersionAtLeast(actual: string | null | undefined, required: string): boolean {
  if (!actual) return false;
  const parse = (v: string) => v.split('.').map(s => {
    const m = s.match(/^\d+/);
    return m ? Number(m[0]) : 0;
  });
  const a = parse(actual);
  const r = parse(required);
  const len = Math.max(a.length, r.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i] ?? 0;
    const ri = r[i] ?? 0;
    if (ai > ri) return true;
    if (ai < ri) return false;
  }
  return true;
}

// Result returned from callGuiAgent. Includes the agent-reported version when present, so callers
// can do version-handshake checks (load-company refuses if too old, open-company-debug surfaces it).
export type GuiAgentResponse = {
  status: string;
  message: string;
  agentVersion: string | null;
  raw: Record<string, any>;
};

// How GUI actions reach a desktop session.
//
//   'ipc'        The MCP server runs as a Windows service in Session 0, which has no desktop, so it
//                cannot spawn tally.exe or inject keystrokes. Commands are handed to a long-running
//                companion agent through JSON files in TALLY_DATA_PATH.
//
//   'in-session' The MCP server was spawned by the MCP client and is already running in the user's
//                interactive session, where Tally is visible. Session 0 isolation does not apply, so
//                the agent script is invoked directly as a short-lived child process. No watcher, no
//                scheduled task, and — the reason this matters — no credential written to disk.
export type GuiTransportMode = 'ipc' | 'in-session';

// Pure so the precedence can be unit-tested. An explicit GUI_TRANSPORT wins; otherwise the
// entrypoint's default stands. Unrecognised values fall back rather than throwing, because a typo in
// a config file should not take the whole server down.
export function resolveGuiTransportMode(
  rawValue: string | undefined,
  entrypointDefault: GuiTransportMode
): GuiTransportMode {
  const normalized = (rawValue ?? '').trim().toLowerCase();
  if (normalized === 'ipc' || normalized === 'in-session') return normalized;
  return entrypointDefault;
}

// Defaults to 'ipc' so the existing service deployment behaves exactly as before. index.mts (stdio)
// switches to 'in-session' at startup; server.mts leaves it alone.
let guiTransportMode: GuiTransportMode = resolveGuiTransportMode(process.env.GUI_TRANSPORT, 'ipc');

export function setGuiTransportMode(mode: GuiTransportMode): void {
  guiTransportMode = resolveGuiTransportMode(process.env.GUI_TRANSPORT, mode);
}

export function getGuiTransportMode(): GuiTransportMode {
  return guiTransportMode;
}

// Only the IPC transport talks to a separately-launched, independently-updated agent, so only it can
// find itself paired with a stale one. In-session runs the script from this install, so the version
// is whatever we shipped.
export function guiTransportNeedsVersionHandshake(mode: GuiTransportMode = guiTransportMode): boolean {
  return mode === 'ipc';
}

// Agent actions that never touch the screen: no activity frame, no idle check. Under the IPC transport
// they still take the machine lock (as a short "probe" hold), because every IPC call shares the same
// command and result files: see callGuiAgent.
const PASSIVE_GUI_ACTIONS = new Set(['ping', 'idle-status']);

// Seconds without human keyboard/mouse input the agent requires before it acts (#24). The agent also
// reads GUI_USER_IDLE_SEC itself, but under IPC it runs with its own environment, so send it along.
export function guiUserIdleSec(raw: string | undefined = process.env.GUI_USER_IDLE_SEC): number {
  const n = Number.parseFloat(String(raw ?? ''));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 120) : 5;
}

// How long the agent waits for a person to stop using the keyboard or mouse before refusing (#24).
const GUI_USER_IDLE_WAIT_SEC = 10;

// A synthetic agent response for "another call holds the machine lock", so every call site handles it
// through the same errorCode path as the agent's own refusals.
export function busyGuiResponse(holder: LockHolder | null, retryAfterSec: number): GuiAgentResponse {
  return {
    status: 'error',
    message: describeBusy(holder),
    agentVersion: null,
    raw: { status: 'error', errorCode: 'BUSY', retryAfterSec, holderTool: holder?.tool ?? null, holderStartedAt: holder?.startedAt ?? null },
  };
}

// True for the synthetic BUSY above: the agent was NOT asked, because another call holds the screen.
export function isBusyGuiResponse(resp: GuiAgentResponse | null): boolean {
  return resp?.raw?.errorCode === 'BUSY';
}

// Sends a command to the GUI agent and waits for its response, via whichever transport is active.
// Returns the response, or null on timeout. Every GUI call site goes through here.
//
// Screen actions run under the machine-wide lock (#26): every AI window on the PC has its own server
// process, and two of them typing into Tally at once interleave keystrokes. The second caller gets an
// immediate BUSY rather than overwriting the first one's IPC command and timing out. They also raise the
// "controlling" activity signal (#22) for the tray's frame — except a screenshot, which asks the tray to
// HIDE the frame so it never appears in what the model sees.
async function callGuiAgent(
  action: string,
  payload: Record<string, any>,
  timeoutSec: number,
  dataPath: string,
  logs: string[]
): Promise<GuiAgentResponse | null> {
  const dispatch = (p: Record<string, any>) => guiTransportMode === 'in-session'
    ? callGuiAgentInSession(action, p, timeoutSec, dataPath, logs)
    : callGuiAgentViaIpc(action, p, timeoutSec, dataPath, logs);
  if (PASSIVE_GUI_ACTIONS.has(action)) {
    // In-session runs a private child per call with nothing shared, so a probe needs no lock there.
    if (guiTransportMode === 'in-session') return dispatch(payload);
    // Under IPC every call shares _mcp_gui_command.json / _mcp_gui_result.json and the agent runs one
    // command at a time. An unlocked ping from status/get-context in another window could overwrite a
    // screen action's pending command, or consume its result, so the screen action times out and a
    // retry re-types its keys (or credentials) into a Tally that already moved on. So a probe takes
    // the lock too, as a short "probe" hold that other callers wait out instead of answering BUSY.
    // If a screen action holds the lock, the probe does not touch the IPC files at all and answers
    // with the synthetic BUSY: the agent is working for someone else. Inside a call chain that already
    // holds the lock (load-company's own pings) withMachineLock just runs it.
    try {
      return await withMachineLock(`gui:${action}`, 'gui', () => dispatch(payload), { probe: true });
    } catch (err) {
      if (!(err instanceof MachineBusyError)) throw err;
      logs.push(`  [gui-agent] ${action} not sent: ${err.message}`);
      return busyGuiResponse(err.holder, err.retryAfterSec);
    }
  }
  const enriched = { userIdleSec: guiUserIdleSec(), userIdleWaitSec: GUI_USER_IDLE_WAIT_SEC, ...payload };
  // The agent may now wait up to userIdleWaitSec for a person to stop typing before it acts (#24), so the
  // caller's budget grows by that much; otherwise a polite wait would surface as AGENT_UNREACHABLE.
  timeoutSec += Number(enriched.userIdleWaitSec) || 0;
  try {
    return await withMachineLock(`gui:${action}`, 'gui', async () => {
      // show-voucher judges each step by comparing captures of the Tally window, and the tray's pulsing
      // frame inside those captures can read as "the screen changed" when it did not. Keep the frame
      // down for it exactly as for a screenshot (it is display-only, so no warning is lost).
      if (action === 'screenshot' || action === 'show-voucher') {
        // The hide request is refreshed for the whole capture (the agent may first wait for a person to
        // stop typing) and survives any other activity heartbeat in this process. Give the tray's 200 ms
        // timer a beat to take the frame down before the capture.
        return withActivity('controlling', action, async () => { await sleep(300); return dispatch(enriched); }, undefined, { hideForScreenshot: true });
      }
      return withActivity('controlling', action, () => dispatch(enriched));
    });
  } catch (err) {
    if (err instanceof MachineBusyError) {
      logs.push(`  [gui-agent] ${action} refused: ${err.message}`);
      return busyGuiResponse(err.holder, err.retryAfterSec);
    }
    throw err;
  }
}

// ── Tally on another computer (#37) ──────────────────────────────────────────────────────────────
// TALLY_HOST may point at a Tally Gold server elsewhere on the LAN. XML (posting, reports) works the
// same; everything that needs Tally's window, process or files on THIS machine does not. Pure so the
// host classification is pinned by a test.
export function isRemoteTallyHost(
  host: string | undefined = process.env.TALLY_HOST,
  thisHost: string = os.hostname(),
  computerName: string | undefined = process.env.COMPUTERNAME,
): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h)) return false;
  // The tray uses the same rule (scripts/tray/tray-tally.ps1 Test-TallyHostIsLocal): the DNS host name, or
  // Windows' 15-character NetBIOS COMPUTERNAME, which can differ from it.
  const names = [thisHost, computerName ?? ''].map(n => n.trim().toLowerCase()).filter(Boolean);
  return !names.some(me => h === me || h.split('.')[0] === me);
}

// Tools that need Tally's window, process or data folder on this machine.
export const LOCAL_TALLY_ONLY_TOOLS = new Set([
  'load-company', 'load-company-by-alias', 'switch-company', 'open-tally', 'use-company', 'resolve-company',
  'list-companies', 'list-available-companies', 'gui-screenshot', 'gui-send-keys', 'gui-delete-voucher',
  'unlock-stored-credentials',
]);

// Longest load-company waits for Tally's XML port after the restart. The whole restart holds the machine
// lock; with the countdown (up to 120 s), start-tally, verification and login it must stay well inside
// the lock's hard ceiling (MACHINE_LOCK_MAX_HOLD_SEC, default 900 s).
export const LOAD_COMPANY_MAX_WAIT_SEC = 300;

// ── Restart gate (#25) ───────────────────────────────────────────────────────────────────────────
// load-company closes and reopens Tally. Anyone mid-entry loses unsaved work, so: never without an
// explicit confirmRestart from a caller who asked the user, and never while someone has touched the
// keyboard or mouse in the last minute. Pure so the gate is pinned by tests.
export function restartUserIdleSec(raw: string | undefined = process.env.RESTART_USER_IDLE_SEC): number {
  const n = Number.parseFloat(String(raw ?? ''));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 600) : 60;
}

export type RestartGateDecision =
  | { proceed: true }
  | { proceed: false; code: 'RESTART_NEEDS_CONFIRMATION' | 'USER_ACTIVE'; message: string; remedy?: string; idleMs?: number };

// Whether a PERSON (not the agent's own injected keys) used the PC within minIdleSec. GetLastInputInfo,
// behind idleMs, counts the agent's keystrokes too: after any AI screen action (switch-company, a
// show-after-post Day Book, gui-send-keys) idleMs is a few seconds although nobody touched the PC. The
// agent tells the two apart itself: userActive is judged against the userIdleSec we send, ignoring its
// own keys. An older agent that does not report userActive falls back to idleMs, skipped when the last
// input was the agent's (any human input then predates it and cannot be measured, which is "unknown").
export function isPersonActive(a: { idleMs: number | null; userActive?: boolean | null; lastInputWasAgent?: boolean | null; minIdleSec: number }): boolean {
  if (!(a.minIdleSec > 0)) return false;
  if (typeof a.userActive === 'boolean') return a.userActive;
  if (a.lastInputWasAgent === true || a.idleMs === null) return false;
  return a.idleMs < a.minIdleSec * 1000;
}

export function decideRestartGate(a: {
  confirmRestart?: boolean; idleMs: number | null; userActive?: boolean | null; lastInputWasAgent?: boolean | null; minIdleSec: number; company: string;
}): RestartGateDecision {
  if (a.confirmRestart !== true) {
    return {
      proceed: false, code: 'RESTART_NEEDS_CONFIRMATION',
      message: `Tally will close and reopen to load "${a.company}". Anyone entering data in Tally will lose unsaved work. Nothing has been changed yet.`,
    };
  }
  // Unknown idle time (an agent too old to report it, or the probe failed) does not block: the caller
  // has the user's confirmation, and the tray still shows a cancellable countdown.
  if (isPersonActive(a)) {
    // idleMs is the time since the PERSON's input only when the last input was not the agent's.
    const humanIdleMs = a.idleMs !== null && a.lastInputWasAgent !== true ? a.idleMs : null;
    return {
      proceed: false, code: 'USER_ACTIVE',
      message: humanIdleMs !== null
        ? `Someone used the keyboard or mouse on the Tally PC ${Math.round(humanIdleMs / 1000)}s ago, so Tally was not restarted.`
        : `Someone used the keyboard or mouse on the Tally PC in the last ${a.minIdleSec}s, so Tally was not restarted.`,
      remedy: `Someone is using the Tally PC. Ask them to save their work and stop for a moment (no input for ${a.minIdleSec}s), then try again.`,
      ...(humanIdleMs !== null ? { idleMs: humanIdleMs } : {}),
    };
  }
  return { proceed: true };
}

export type IdleStatus = {
  idleMs: number | null;
  /** Agent's verdict: a person used the PC within the userIdleSec we sent (its own keys excluded). */
  userActive: boolean | null;
  lastInputWasAgent: boolean | null;
  session: { state: string; user?: string; sessionId?: number } | null;
  /** Another call holds the screen, so the agent was not asked. */
  busy?: { holderTool: string | null; retryAfterSec: number; message: string };
};

const UNKNOWN_IDLE: IdleStatus = { idleMs: null, userActive: null, lastInputWasAgent: null, session: null };

// Reads an idle-status answer. Null fields when the agent cannot say (old agent, timeout, busy). Pure so
// the field handling is pinned by a test.
export function parseIdleStatusResponse(resp: GuiAgentResponse | null): IdleStatus {
  if (isBusyGuiResponse(resp)) {
    return { ...UNKNOWN_IDLE, busy: { holderTool: resp!.raw?.holderTool ?? null, retryAfterSec: Number(resp!.raw?.retryAfterSec) || 2, message: resp!.message } };
  }
  if (!resp || resp.status !== 'success') return { ...UNKNOWN_IDLE };
  const raw = resp.raw ?? {};
  const idle = raw.idleMs === null || raw.idleMs === undefined ? Number.NaN : Number(raw.idleMs);
  const session = raw.session && typeof raw.session.state === 'string' ? raw.session : null;
  return {
    idleMs: Number.isFinite(idle) ? idle : null,
    userActive: typeof raw.userActive === 'boolean' ? raw.userActive : null,
    lastInputWasAgent: typeof raw.lastInputWasAgent === 'boolean' ? raw.lastInputWasAgent : null,
    session,
  };
}

// Asks the agent how long the person has been idle and what state the Windows session is in, without
// touching the screen. userIdleSec is the threshold the agent judges userActive against: the restart
// gate sends its own (RESTART_USER_IDLE_SEC); without it the agent would use its 5 s default.
async function queryIdleStatus(dataPath: string, logs: string[], userIdleSec?: number): Promise<IdleStatus> {
  const resp = await callGuiAgent('idle-status', userIdleSec === undefined ? {} : { userIdleSec }, 8, dataPath, logs);
  return parseIdleStatusResponse(resp);
}

// status/get-context view of the screen (#35): XML tools keep working whatever this says.
export function describeGuiAvailability(
  agentAlive: boolean, session: IdleStatus['session'], remote: boolean, busyHolderTool?: string | null
): { guiAvailable: boolean; guiUnavailableReason?: string } {
  if (remote) return { guiAvailable: false, guiUnavailableReason: 'Tally runs on another computer; screen control is only possible at that PC.' };
  if (!agentAlive) return { guiAvailable: false, guiUnavailableReason: 'The screen-control helper is not responding.' };
  // Busy is not "down": the helper is working for another AI window, and screen actions will answer
  // BUSY (retryable) until it finishes.
  if (busyHolderTool !== undefined) return { guiAvailable: false, guiUnavailableReason: `Another AI window is using the Tally screen right now${busyHolderTool ? ` (${busyHolderTool})` : ''}. Screen actions will work again when it finishes.` };
  switch (session?.state) {
    case 'locked': return { guiAvailable: false, guiUnavailableReason: 'The Tally PC is locked. Unlock it to allow screen actions.' };
    case 'disconnected': return { guiAvailable: false, guiUnavailableReason: 'The Windows session on the Tally PC is disconnected. Sign back in to allow screen actions.' };
    case 'wrong-user': return { guiAvailable: false, guiUnavailableReason: `A different Windows user is signed in at the Tally PC.${session.user ? ` Sign in as ${session.user}.` : ''}` };
    default: return { guiAvailable: true };
  }
}

// Runs a company switch under the machine-wide lock as a 'load' (#26): XML writes from other windows
// wait it out, because the company they would post into is changing underneath them.
async function withCompanyChangeLock<T>(tool: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: ReturnType<typeof errorResult> }> {
  try {
    return { ok: true, value: await withMachineLock(tool, 'load', fn) };
  } catch (err) {
    if (!(err instanceof MachineBusyError)) throw err;
    return { ok: false, error: errorResult('BUSY', { message: err.message, extra: { retryAfterSec: err.retryAfterSec, holderTool: err.holder?.tool ?? null } }) };
  }
}

// May load-company skip the restart because the requested FOLDER is already the resident company (#25)?
// Pure, for the test. Tally lists loaded companies by NAME only, and several data folders can share a
// name (split financial years, restored backups); resolveCompanyInput answers AMBIGUOUS for such a name
// and asks for the folder id, so the folder-id retry is exactly the call a name match would get wrong:
// it would report "already loaded" for the OTHER folder's books, and every later write would go there.
// So a name match alone is never enough:
//  - when the loaded company's number can be read, it decides: skip only if it is the requested folder
//    id (Tally's company number is the data folder's id);
//  - when it cannot be read, skip only if no other folder in the data path Tally itself uses has that
//    name. A dataPath override is a different folder tree from the one Tally loaded from, so it never
//    qualifies.
// Anything else restarts through the confirmRestart gate: an unneeded restart is safe, a wrong match is not.
export function decideAlreadyLoaded(a: {
  folderId: string;
  folderName: string;
  folders: Array<{ folder: string; name: string | null }>;
  loaded: string[];
  replace: boolean;
  /** The resident company's $CompanyNumber, null when it could not be read (or the name is not unique among loaded companies). */
  residentNumber: string | null;
  /** True when `folders` was scanned from the data path tally.ini names (where Tally loads from). */
  scannedTallysDataPath: boolean;
}): { skip: true; resident: string; via: 'company-number' | 'unique-name' } | { skip: false; reason: string } {
  const norm = (v: string | null | undefined) => String(v ?? '').trim().toLowerCase();
  const target = norm(a.folderName);
  const resident = target ? a.loaded.find(n => norm(n) === target) : undefined;
  if (!resident) return { skip: false, reason: 'not loaded' };
  // Gold with replace: a restart is still needed to unload the others, unless the target is alone.
  if (a.replace && a.loaded.length !== 1) return { skip: false, reason: 'replace needs the others unloaded' };
  const digits = (v: string) => (/^\d+$/.test(v.trim()) ? String(Number.parseInt(v.trim(), 10)) : v.trim());
  if (a.residentNumber && a.residentNumber.trim()) {
    return digits(a.residentNumber) === digits(a.folderId)
      ? { skip: true, resident, via: 'company-number' }
      : { skip: false, reason: `the loaded "${resident}" is company ${a.residentNumber.trim()}, not folder ${a.folderId}` };
  }
  const sameName = a.folders.filter(f => norm(f.name) === target).length;
  if (sameName === 1 && a.scannedTallysDataPath) return { skip: true, resident, via: 'unique-name' };
  return { skip: false, reason: sameName > 1 ? `${sameName} folders are named "${a.folderName}" and the loaded one could not be identified` : 'the loaded company could not be identified' };
}

// How long load-company waits for XML writes already in flight before it gives up rather than kill
// Tally under them. One write is bounded by the request timeout (30s by default), so this covers it.
const LOAD_WAIT_FOR_WRITES_MS = 30_000;

// ── expectedCompanyId guard (#29) ────────────────────────────────────────────────────────────────
export const COMPANY_GUARDED_WRITE_TOOLS = new Set([
  'create-voucher', 'create-vouchers', 'create-gst-voucher', 'alter-voucher', 'reverse-voucher', 'delete-voucher',
  'delete-vouchers', 'gui-delete-voucher', 'create-ledger', 'set-ledger-gst', 'update-party-details', 'create-stock-item',
  'repair-master-names', 'import-vouchers', 'undo-batch',
]);

// The company a guarded tool will actually write to, worked out the way its handler does, so the guard
// checks the same books the write lands in:
//  - undo-batch deletes in the company its batch journal records, never the active one;
//  - every other guarded tool writes to targetCompany, else the active company. create-vouchers and
//    import-vouchers stamp every row with that one batch company (a per-voucher targetCompany is ignored),
//    so the first voucher's targetCompany is not the target either.
// Returns undefined when the handler itself will refuse first (undo-batch with an unknown batch).
function intendedCompanyFor(tool: string, args: any): string | null | undefined {
  if (tool === 'undo-batch') {
    if (!isValidBatchId(args?.batchId)) return undefined;
    const journal = getBatchJournalStore().load(args.batchId);
    return journal ? journal.company : undefined;
  }
  const named = typeof args?.targetCompany === 'string' ? args.targetCompany.trim() : '';
  return named || activeCompany || null;
}

// The #29 guard. Returns a refusal, or the exact loaded company it checked (null when nothing was asked
// of it) so the caller can hand that same company to the handler.
async function checkExpectedCompany(tool: string, args: any): Promise<{ refusal: ReturnType<typeof errorResult> } | { refusal: null; checkedCompany: string | null }> {
  const expected = typeof args?.expectedCompanyId === 'string' ? args.expectedCompanyId.trim() : '';
  const expectedMachine = typeof args?.expectedMachine === 'string' ? args.expectedMachine.trim() : '';
  if (!expected && !expectedMachine) return { refusal: null, checkedCompany: null };
  const intended = intendedCompanyFor(tool, args);
  if (intended === undefined) return { refusal: null, checkedCompany: null }; // the handler refuses with the reason
  const pick = await resolveExactLoadedCompany(intended);
  if (!pick.ok) {
    auditLog(tool, args, 'denied', 0);
    return { refusal: errorResult('COMPANY_NOT_FOUND', { message: pick.message }) };
  }
  const id = await fetchCompanyIdentity(pick.name);
  const machineOk = !expectedMachine || machineMatches(expectedMachine, id.machine);
  const idOk = !expected || companyIdMatches(expected, id, { machineConfirmed: !!expectedMachine && machineOk });
  if (machineOk && idOk) return { refusal: null, checkedCompany: pick.name };
  auditLog(tool, args, 'denied', 0);
  // Fail closed when the id cannot be read at all: the caller asked for the guard explicitly.
  const found = id.companyId ? `${id.machine} / ${pick.name} (company id ${id.companyId})` : `${id.machine} / ${pick.name} (its company id could not be read)`;
  const wanted = [expectedMachine || null, expected ? `company id ${expected}` : null].filter(Boolean).join(' / ');
  // A bare company number that would have matched, refused only because it cannot identify books alone.
  const numberOnly = !!expected && !id.companyGuid && !!id.companyNumber && id.companyNumber.trim().toLowerCase() === expected.toLowerCase() && !expectedMachine;
  const why = !machineOk
    ? ` This request was made on a different machine (${expectedMachine}); a company with the same name and even the same id here may be a copy of those books.`
    : numberOnly
      ? ` A company number on its own cannot identify the books (numbers repeat from PC to PC), so it is only accepted together with expectedMachine.`
      : '';
  return { refusal: errorResult('COMPANY_MISMATCH', {
    message: `This request was made for ${wanted}, but the books open here are ${found}. Nothing was written.${why}`,
    remedy: numberOnly
      ? `Pass the instruction sheet's machine as expectedMachine as well. If the sheet does not record it, STOP and ask the user which books to use; do not write until they answer.`
      : `STOP and ask the user: "The instruction sheet was made for ${wanted}; this PC (${id.machine}) has ${pick.name}${id.companyId ? ` with id ${id.companyId}` : ''} open. Which books should I use?" Do not write until they answer.`,
    extra: { expectedCompanyId: expected || null, expectedMachine: expectedMachine || null, machine: id.machine, company: pick.name, companyId: id.companyId },
  }) };
}

// ── show each posted voucher on screen (#23) ─────────────────────────────────────────────────────
// Writes stay on XML; this only DISPLAYS the result, for people who want to see the entry in Tally
// itself. Opt-in (SHOW_AFTER_POST=true, or show: true per call), skipped silently whenever the screen
// is not free, and never turns a successful post into an error.
export const SHOW_AFTER_POST_TOOLS = new Set(['create-voucher', 'create-vouchers', 'create-gst-voucher', 'alter-voucher']);

export function wantsShowAfterPost(args: any, env: NodeJS.ProcessEnv = process.env): boolean {
  if (args?.dryRun === true) return false;
  if (typeof args?.show === 'boolean') return args.show;
  return String(env.SHOW_AFTER_POST ?? '').trim().toLowerCase() === 'true';
}

// Which voucher to show from a tool result: the posted one, or for a batch the LAST posted row (never
// every row). Pure so it is pinned by a test.
//
// The agent opens the Day Book on `date`, and refuses anything but YYYY-MM-DD, so only such a date is
// ever passed; otherwise none, and the Day Book opens on its own date. A date is never recovered from a
// serialised result: a Date round-trips through JSON as a UTC timestamp, which in India is the previous
// day ("2025-04-14T18:30:00.000Z" for 15 Apr).
export function pickVoucherToShow(tool: string, args: any, body: any): { masterId: string; voucherType?: string; voucherNumber?: string; date?: string } | null {
  if (!body || typeof body !== 'object') return null;
  const isoOnly = (d: unknown): string | undefined => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined);
  if (tool === 'create-vouchers' || Array.isArray(body.results)) {
    const rows = Array.isArray(body.results) ? body.results : [];
    const last = [...rows].reverse().find((r: any) => r?.status === 'success' && r?.masterId);
    if (!last) return null;
    const v = Array.isArray(args?.vouchers) ? args.vouchers[last.index] : undefined;
    return { masterId: String(last.masterId), voucherType: v?.voucherType, voucherNumber: v?.voucherNumber, date: isoOnly(v?.date) };
  }
  const masterId = body.masterId ?? body.lastVchId;
  if (!body.success || !masterId) return null;
  if (tool === 'alter-voucher') {
    // The voucher as it stands AFTER the alter: args.date / args.voucherNumber are what it USED to be (and
    // the usual confirm call carries neither). alter-voucher reports the new values in `after`, computed
    // server-side in local time.
    return {
      masterId: String(masterId),
      voucherType: body?.voucher?.voucher_type ?? args?.voucherType,
      voucherNumber: args?.newVoucherNumber ?? body?.after?.voucherNumber,
      date: isoOnly(args?.newDate) ?? isoOnly(body?.after?.date),
    };
  }
  return {
    masterId: String(masterId),
    voucherType: args?.voucherType ?? body?.voucher?.voucher_type,
    voucherNumber: args?.voucherNumber ?? body?.voucher?.voucher_number,
    date: isoOnly(args?.date) ?? isoOnly(body?.voucher?.date),
  };
}

// Showing a voucher brings Tally to the front, sends Alt+G / Enter / F2 and replaces the clipboard. It is
// optional and the model can ask for it per call (show: true), so it must not get past the operator's
// opt-out of screen control (ENABLE_GUI_CONTROL, the tray's "Allow the AI assistant to control Tally").
// Unlike load-company or switch-company, which have no keyboard-free way to do their job, nothing is
// lost by skipping it. Pure so the gate is pinned by a test.
export function showAfterPostBlockedReason(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.ENABLE_GUI_CONTROL === 'true' ? null : 'GUI control is disabled (ENABLE_GUI_CONTROL is not true), so the voucher was not opened on screen.';
}

function withShownInTally(result: any, body: any, shownInTally: Record<string, unknown>): any {
  body.shownInTally = shownInTally;
  return { ...result, content: [{ ...result.content[0], text: toolJson(body) }, ...result.content.slice(1)] };
}

async function showAfterPost(tool: string, args: any, result: any): Promise<any> {
  try {
    if (!wantsShowAfterPost(args) || result?.isError || isRemoteTallyHost()) return result;
    const text = result?.content?.[0]?.text;
    let body: any;
    try { body = JSON.parse(text); } catch { return result; }
    const target = pickVoucherToShow(tool, args, body);
    if (!target) return result;
    const blocked = showAfterPostBlockedReason();
    if (blocked) return withShownInTally(result, body, { shown: false, reason: blocked });
    const logs: string[] = [];
    const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
    const resp = await callGuiAgent('show-voucher', { ...target, banner: 'Posted by your AI assistant' }, 25, dataPath, logs);
    return withShownInTally(result, body, resp?.status === 'success'
      ? { shown: true, ...(resp.raw?.shown ? { screen: resp.raw.shown } : {}) }
      : { shown: false, reason: resp?.raw?.errorCode ?? (resp ? resp.message : 'the screen-control helper did not respond') });
  } catch {
    return result;
  }
}

// The agent's typed refusals (#24 idle check, #35 session state) and our own BUSY, as a tool error.
// Returns null for any other response, so call sites keep their existing handling for those.
const AGENT_ERROR_CODES = new Set<ToolErrorCode>(['USER_ACTIVE', 'SESSION_LOCKED', 'SESSION_DISCONNECTED', 'WRONG_USER', 'BUSY']);
export function agentErrorResult(resp: GuiAgentResponse | null, logs?: string[]): ReturnType<typeof errorResult> | null {
  const code = resp?.raw?.errorCode;
  if (!resp || typeof code !== 'string' || !AGENT_ERROR_CODES.has(code as ToolErrorCode)) return null;
  const extra: Record<string, unknown> = {};
  if (code === 'BUSY') {
    extra.retryAfterSec = Number(resp.raw.retryAfterSec) || 5;
    extra.holderTool = resp.raw.holderTool ?? null;
  }
  if (code === 'USER_ACTIVE' && Number.isFinite(Number(resp.raw.idleMs))) extra.idleMs = Number(resp.raw.idleMs);
  return errorResult(code as ToolErrorCode, {
    message: resp.message || undefined,
    logs: logs?.length ? logs.join('\n') : undefined,
    extra,
  });
}

// Runs the agent script as a short-lived child in this process's own session.
//
// SECURITY: the command travels on stdin, never as a command-line argument and never through a file.
// select-and-unlock-company carries a decrypted company password; argv is readable by any local
// process listing, and the IPC transport has to write that password to _mcp_gui_command.json and
// delete it afterwards. Here it exists only in a pipe.
async function callGuiAgentInSession(
  action: string,
  payload: Record<string, any>,
  timeoutSec: number,
  dataPath: string,
  logs: string[]
): Promise<GuiAgentResponse | null> {
  const commandId = createGuiAgentCommandId(action);
  const command = JSON.stringify({ action, ...payload, commandId, timestamp: new Date().toISOString() });
  const scriptPath = resolveScriptPath('tally-gui-agent-v2.ps1');
  logs.push(`  [gui-agent] in-session action=${action} commandId=${commandId}, waiting up to ${timeoutSec}s`);

  return new Promise<GuiAgentResponse | null>((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
       '-Once', '-WatchDir', dataPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (value: GuiAgentResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already exited */ }
      resolve(value);
    };

    const timer = setTimeout(() => {
      logs.push(`  [gui-agent] no response within ${timeoutSec}s`);
      finish(null);
    }, timeoutSec * 1000);

    child.stdout.on('data', d => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf-8'); });
    child.on('error', err => {
      logs.push(`  [gui-agent] could not start the agent script: ${err.message}`);
      finish(null);
    });

    child.on('close', code => {
      const parsed = parseGuiAgentStdout(stdout);
      if (!parsed) {
        logs.push(`  [gui-agent] exited ${code} without a parseable result${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`);
        finish(null);
        return;
      }
      logs.push(`  [gui-agent] response: status=${parsed.status} message=${parsed.message}${parsed.agentVersion ? ` agentVersion=${parsed.agentVersion}` : ''}`);
      finish(parsed);
    });

    child.stdin.write(command);
    child.stdin.end();
  });
}

// The script prints its JSON result on stdout, but PowerShell hosts are free to emit banners or
// progress lines around it. Take the last complete JSON object rather than assuming clean output.
export function parseGuiAgentStdout(stdout: string): GuiAgentResponse | null {
  const candidates = stdout
    .split('\n')
    .map(line => line.replace(/^\uFEFF/, '').trim())
    .filter(line => line.startsWith('{') && line.endsWith('}'));

  for (const candidate of candidates.reverse()) {
    try {
      const result = JSON.parse(candidate);
      if (typeof result?.status !== 'string') continue;
      return {
        status: String(result.status || ''),
        message: String(result.message || ''),
        agentVersion: typeof result.agentVersion === 'string' ? result.agentVersion : null,
        raw: result
      };
    } catch { /* not the result line */ }
  }
  return null;
}

// Sends a command to the GUI agent (running in the user's desktop session) via the JSON file IPC pattern,
// and waits for a matching response. Returns the agent's response or null on timeout.
// Used to bridge Session 0 isolation — the MCP service can't spawn GUI apps directly when running as a service.
async function callGuiAgentViaIpc(
  action: string,
  payload: Record<string, any>,
  timeoutSec: number,
  dataPath: string,
  logs: string[]
): Promise<GuiAgentResponse | null> {
  const commandFile = path.join(dataPath, '_mcp_gui_command.json');
  const resultFile = path.join(dataPath, '_mcp_gui_result.json');
  const commandId = createGuiAgentCommandId(action);

  // No unlink of the result file on entry, and none of a result carrying another commandId below: the
  // files are shared by every caller, and deleting a result we do not own is how one caller used to
  // make another time out after its command had already run. A leftover result cannot be mistaken for
  // ours (commandIds are unique), and the agent overwrites the file with its next result.
  const command = JSON.stringify({ action, ...payload, commandId, timestamp: new Date().toISOString() });
  atomicWriteFile(commandFile, command);
  logs.push(`  [gui-agent] sent action=${action} commandId=${commandId}, waiting up to ${timeoutSec}s`);

  let lastOtherId = '';
  try {
    for (let i = 0; i < timeoutSec; i++) {
      await sleep(1000);
      if (!fs.existsSync(resultFile)) continue;
      try {
        // Strip leading BOM defensively — PowerShell's [Encoding]::UTF8 emits a BOM that breaks JSON.parse.
        const resultText = fs.readFileSync(resultFile, 'utf-8').replace(/^﻿/, '');
        const result = JSON.parse(resultText);
        if (!isMatchingGuiAgentCommand(result, commandId)) {
          const otherId = String(result?.commandId || 'unknown');
          if (otherId !== lastOtherId) logs.push(`  [gui-agent] ignoring response for another command (${otherId})`);
          lastOtherId = otherId;
          continue;
        }
        const versionStr = typeof result.agentVersion === 'string' ? result.agentVersion : null;
        logs.push(`  [gui-agent] response: status=${result.status} message=${result.message}${versionStr ? ` agentVersion=${versionStr}` : ''}`);
        try { fs.unlinkSync(resultFile); } catch {}
        return {
          status: String(result.status || ''),
          message: String(result.message || ''),
          agentVersion: versionStr,
          raw: result
        };
      } catch {
        // Half-written (the agent is still writing it) or unreadable: read it again on the next poll.
      }
    }
    logs.push(`  [gui-agent] no response within ${timeoutSec}s`);
    return null;
  } finally {
    // The command file may carry a decrypted password. Never leave it on disk after
    // we're done — on the agent-down/timeout path nothing else removes it. On success
    // the agent has already consumed it, so this unlink is a harmless no-op.
    try { fs.unlinkSync(commandFile); } catch {}
  }
}

// Result of a GUI-agent ping: alive + version + whether version meets the server's required minimum.
// `versionOk=false` when alive=true means the agent is running but too old — load-company refuses
// in that case rather than risk silent no-ops on unrecognized IPC fields.
export type GuiAgentPingResult = {
  alive: boolean;
  agentVersion: string | null;
  versionOk: boolean;
  /**
   * Set when another call holds the screen, so the agent was not pinged (see callGuiAgent). It is then
   * reported alive (it is working for someone) with the version this process last saw, if any. Callers
   * about to drive the screen must answer BUSY rather than read versionOk.
   */
  busy?: { holderTool: string | null; retryAfterSec: number; message: string };
};

// The agent version from this process's last answered ping, for reporting while the agent is busy.
let lastPingedAgentVersion: string | null = null;

// Pure so busy / dead / alive are pinned by a test.
export function interpretPingResponse(resp: GuiAgentResponse | null, needsHandshake: boolean, cachedVersion: string | null): GuiAgentPingResult {
  // Only the IPC transport can be paired with a stale agent — that one is launched separately, by a
  // scheduled task, and updated on its own schedule. In-session runs the script from this very
  // install, so a version check there could only ever fail on a broken install, and reporting "your
  // agent is too old" would point the user at a component that no longer exists in this mode.
  const versionOk = (v: string | null) => needsHandshake ? isAgentVersionAtLeast(v, REQUIRED_AGENT_VERSION) : true;
  if (isBusyGuiResponse(resp)) {
    return {
      // Busy for another window is not "outdated": with no version seen yet, report it as OK (unknown)
      // rather than send the user to restart a healthy agent. The real check runs on the next free ping.
      alive: true, agentVersion: cachedVersion, versionOk: cachedVersion ? versionOk(cachedVersion) : true,
      busy: { holderTool: resp!.raw?.holderTool ?? null, retryAfterSec: Number(resp!.raw?.retryAfterSec) || 2, message: resp!.message },
    };
  }
  if (!resp || resp.status !== 'success') {
    return { alive: false, agentVersion: null, versionOk: false };
  }
  return { alive: true, agentVersion: resp.agentVersion, versionOk: versionOk(resp.agentVersion) };
}

// Lightweight ping to confirm the GUI agent is alive. Returns its version if reachable.
// Used as a pre-flight in load-company so we never kill Tally without confirming we can bring it back.
async function pingGuiAgent(dataPath: string, timeoutSec = 4, logs: string[] = []): Promise<GuiAgentPingResult> {
  const resp = await callGuiAgent('ping', {}, timeoutSec, dataPath, logs);
  const result = interpretPingResponse(resp, guiTransportNeedsVersionHandshake(), lastPingedAgentVersion);
  if (result.alive && !result.busy) lastPingedAgentVersion = result.agentVersion;
  return result;
}

// A pre-flight ping that found the screen in use: the caller is about to drive the screen itself, so it
// answers BUSY (retryable) now rather than queueing behind, or being mistaken for a dead agent.
function pingBusyError(ping: GuiAgentPingResult): ReturnType<typeof errorResult> | null {
  if (!ping.busy) return null;
  return errorResult('BUSY', { message: ping.busy.message, extra: { retryAfterSec: ping.busy.retryAfterSec, holderTool: ping.busy.holderTool } });
}

// Polls the Tally XML server until it responds successfully, or timeout elapses.
async function waitForTallyReady(timeoutMs: number, logs: string[]): Promise<boolean> {
  const ping = '<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>List of Companies</ID></HEADER></ENVELOPE>';
  const start = Date.now();
  let attempt = 0;
  while (Date.now() - start < timeoutMs) {
    attempt++;
    try {
      await postTallyXML(ping);
      logs.push(`  Tally XML server ready after ${Math.round((Date.now() - start) / 1000)}s (attempt ${attempt})`);
      return true;
    } catch {}
    await sleep(2000);
  }
  logs.push(`  Tally XML server did not respond within ${Math.round(timeoutMs / 1000)}s (${attempt} attempts)`);
  return false;
}

// Wraps handlePull — injects activeCompany as targetCompany fallback when the caller did not specify one.
async function pull(reportName: string, inputParams: Map<string, any>) {
  // Default to activeCompany if caller didn't specify one. activeCompany was
  // resolved by set-active-company (which does fuzzy + user-confirmation), so
  // it's always an exact Tally name by the time it lands here. We do NOT
  // silently fuzzy-resolve a user-supplied targetCompany — that would risk
  // running the report against the wrong company. If targetCompany is
  // imprecise, Tally returns empty data; the user is expected to first call
  // set-active-company which guides them through the fuzzy-match confirmation.
  if (!inputParams.has('targetCompany') && activeCompany) {
    inputParams.set('targetCompany', activeCompany);
  }
  return handlePull(reportName, inputParams);
}

// ── reverse-voucher / delete-voucher shared locate + interpret helpers ───────────────────────────
// Resolve candidate vouchers by exact type + number within a date range via the voucher-lookup report.
async function locateVouchers(voucherType: string, voucherNumber: string, fromDate: string, toDate: string, company?: string): Promise<{ rows: any[] } | { error: string }> {
  const p = new Map<string, any>([['voucherType', voucherType], ['voucherNumber', voucherNumber], ['fromDate', fromDate], ['toDate', toDate]]);
  if (company) p.set('targetCompany', company);
  const resp = await pull('voucher-lookup', p);
  if (resp.error) return { error: resp.error };
  return { rows: Array.isArray(resp.data) ? resp.data : [] };
}

// Resolve a single voucher by its immutable master_id (all-time). Returns the row, or null if no such
// voucher exists in the company — so a destructive caller can fail closed BEFORE the irreversible write
// instead of trusting a stale/cross-company id.
async function locateByMasterId(masterId: string, company?: string): Promise<{ voucher: any | null } | { error: string }> {
  const idNum = Number(masterId);
  if (!Number.isFinite(idNum)) return { error: `master_id must be numeric (got "${masterId}").` };
  // $MasterID uniquely identifies the voucher, so use the widest window — a narrow "today" bound would
  // exclude post-dated vouchers (e.g. post-dated cheques) and misreport them as non-existent.
  const p = new Map<string, any>([['masterId', idNum], ['fromDate', '1990-04-01'], ['toDate', '2099-03-31']]);
  if (company) p.set('targetCompany', company);
  const resp = await pull('voucher-by-masterid', p);
  if (resp.error) return { error: resp.error };
  const rows = Array.isArray(resp.data) ? resp.data : [];
  return { voucher: rows[0] ?? null };
}

// Every voucher id Tally reports for one date. This is the baseline a GUI deletion is proved
// against, so it deliberately uses a filter-free collection: a snapshot that quietly excluded some
// vouchers would let exactly the deletion it exists to catch slip through as "nothing else changed".
async function snapshotVoucherIdsForDate(isoDate: string, company?: string): Promise<{ ids: string[] } | { error: string }> {
  const p = new Map<string, any>([['fromDate', isoDate], ['toDate', isoDate]]);
  if (company) p.set('targetCompany', company);
  const resp = await pull('voucher-day-snapshot', p);
  if (resp.error) return { error: resp.error };
  const rows = Array.isArray(resp.data) ? resp.data : [];
  return { ids: rows.map((r: any) => String(r.master_id)).filter(Boolean) };
}

// Parse a voucher's durable delete keys (REMOTEID/GUID + VCHKEY) out of Tally's NATIVE Day Book export
// XML. A live probe showed the collection scalar $Guid/$VoucherKey come back empty on some builds, but
// the native export carries both as attributes on the <VOUCHER> tag — this reads them from there.
// Matches the block by exact VOUCHERNUMBER + voucher type (attribute or child). Pure/testable.
export function parseVoucherKeysFromExport(exportXml: string, voucherType: string, voucherNumber: string): { remoteId?: string; vchKey?: string } {
  const esc = (s: string) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blocks = String(exportXml || '').match(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/g) || [];
  const numRe = new RegExp(`<VOUCHERNUMBER>\\s*${esc(voucherNumber)}\\s*</VOUCHERNUMBER>`);
  const typeAttrRe = new RegExp(`VCHTYPE="${esc(voucherType)}"`);
  const typeChildRe = new RegExp(`<VOUCHERTYPENAME>\\s*${esc(voucherType)}\\s*</VOUCHERTYPENAME>`);
  const target = blocks.find(b => numRe.test(b) && (typeAttrRe.test(b) || typeChildRe.test(b)));
  if (!target) return {};
  const tag = (target.match(/<VOUCHER\b[^>]*>/) || [''])[0];
  return {
    remoteId: (tag.match(/\bREMOTEID="([^"]*)"/) || [])[1] || undefined,
    vchKey: (tag.match(/\bVCHKEY="([^"]*)"/) || [])[1] || undefined,
  };
}

// A date-filtered Voucher collection — the reliable way to read vouchers on these builds.
//
// THE DAY BOOK REPORT CANNOT BE USED FOR THIS. Verified live: on the TallyPrime Edit Log build these
// books run on, `<REPORTNAME>Day Book</REPORTNAME>` returns exactly ONE voucher (number
// "INPUT NOT CLAIM", dated the company's ENDINGAT) no matter what SVFROMDATE/SVTODATE, envelope shape,
// date format or company scoping is sent — even for a full-year range. A TDL Voucher collection over the
// same period returns 13,269. Every code path that reached for voucher identity through the Day Book
// therefore found nothing and concluded the voucher had no durable keys, which is how a legitimately
// keyed voucher got misdiagnosed as "legacy/hand-keyed, GUI only" and how an alter keyed on nothing
// became a create.
function voucherCollectionRequest(id: string, filterFormula: string, tallyDate?: string, company?: string): string {
  const svCompany = company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : '';
  const dates = tallyDate ? `<SVFROMDATE>${tallyDate}</SVFROMDATE><SVTODATE>${tallyDate}</SVTODATE>` : '';
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>` +
    `<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${dates}${svCompany}</STATICVARIABLES>` +
    `<TDL><TDLMESSAGE><COLLECTION NAME="${id}" ISINITIALIZE="Yes"><TYPE>Voucher</TYPE><FILTER>${id}F</FILTER></COLLECTION>` +
    `<SYSTEM TYPE="Formulae" NAME="${id}F">${filterFormula}</SYSTEM></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

// Fetch a voucher's REMOTEID/VCHKEY (the durable keys the importer needs for ACTION="Delete"/"Alter").
// Returns {} if the keys can't be found, or {error} on a transport failure — the caller decides whether
// to proceed. Reads via the collection, never the Day Book; see voucherCollectionRequest.
async function fetchVoucherKeys(voucherType: string, voucherNumber: string, isoDate: string, company?: string): Promise<{ remoteId?: string; vchKey?: string } | { error: string }> {
  const tallyDate = (isoDate || '').replace(/-/g, '');
  if (!tallyDate) return { error: 'Missing voucher date for the key export.' };
  const req = voucherCollectionRequest('ClaudallyVchKeys', `$Date = $$Date:"${tallyDate}"`, tallyDate, company);
  let resp: string | undefined;
  try { resp = await postTallyXML(req); } catch { return { error: 'Voucher collection request to Tally failed.' }; }
  if (!resp) return { error: 'Empty voucher collection response from Tally.' };
  return parseVoucherKeysFromExport(resp, voucherType, voucherNumber);
}

const VOUCHER_BLOCK_RE = /<VOUCHER\b[\s\S]*?<\/VOUCHER>/g;
const grabVoucherBlocks = (xml: string): string[] => String(xml || '').match(VOUCHER_BLOCK_RE) || [];
const reEsc = (s: string) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Approach A (the permanent delete): fetch the voucher's OWN native export block, which carries Tally's
// real REMOTEID + VCHKEY as attributes on the <VOUCHER> tag plus the full body. Re-importing that exact
// block with ACTION="Delete" is the only form this TallyPrime build accepts — MASTERID (child/attr) →
// "unnamed object", REMOTEID/VCHKEY attribute or <GUID> child on a MINIMAL envelope → rejected, and
// $VoucherKey is an internal DsList key. We isolate the block UNAMBIGUOUSLY by MasterID so a duplicate
// voucher number can never delete the wrong voucher: first a server-side $MasterID collection filter,
// then a Day Book export matched on the <MASTERID> child.
async function fetchVoucherExportBlock(masterId: string, voucherType: string, voucherNumber: string | undefined, isoDate: string, company?: string): Promise<{ block?: string; candidates?: string[]; error?: string }> {
  const tallyDate = (isoDate || '').replace(/-/g, '');
  if (!tallyDate) return { error: 'Missing voucher date for the export.' };
  const svCompany = company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : '';
  const hasRemote = (b: string) => /\bREMOTEID="[^"]+"/i.test(b);
  const midRe = new RegExp(`<MASTERID>\\s*${reEsc(masterId)}\\s*</MASTERID>`);

  // 1) Collection filtered by $MasterID — Tally returns exactly this voucher, no number ambiguity.
  // The native methods MUST be listed explicitly. A collection with only a FILTER returns a ~1.2 KB
  // block with no ALLLEDGERENTRIES.LIST at all — re-importing that as an Alter would blank the voucher.
  //
  // Two wildcard shapes look like they solve it and do not: `<NATIVEMETHOD>*</NATIVEMETHOD>`,
  // `*.*` and `<FETCH>*</FETCH>` all return ~24 KB — big enough to pass any size check — while STILL
  // carrying no ledger entries. And `AllLedgerEntries` on its own returns the entries but drops
  // PARTYLEDGERNAME, so a re-import would silently unset the party. Only the explicit list below returns
  // a block that is complete enough to re-import (verified live: 37 KB / 17 KB on real vouchers, with
  // entries, inventory and party all present).
  //
  // This is why the safety check is blockHasLedgerEntries() and not a byte threshold — the dangerous
  // shapes are the large ones.
  const NATIVE = ['Date', 'EffectiveDate', 'VoucherTypeName', 'VoucherNumber', 'Reference', 'ReferenceDate',
    'Narration', 'PartyLedgerName', 'MasterId', 'IsCancelled', 'AllLedgerEntries', 'LedgerEntries',
    'AllInventoryEntries'].map(m => `<NATIVEMETHOD>${m}</NATIVEMETHOD>`).join('');
  const collReq = `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>ClaudallyVchDel</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVFROMDATE>${tallyDate}</SVFROMDATE><SVTODATE>${tallyDate}</SVTODATE>${svCompany}</STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="ClaudallyVchDel" ISINITIALIZE="Yes"><TYPE>Voucher</TYPE><FILTER>ClaudallyMidF</FILTER>${NATIVE}</COLLECTION><SYSTEM TYPE="Formulae" NAME="ClaudallyMidF">$MasterId = ${reEsc(masterId)}</SYSTEM></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  try {
    const r = await postTallyXML(collReq);
    const b = grabVoucherBlocks(r).find(hasRemote);
    if (b) return { block: b };
  } catch { /* fall through to Day Book */ }

  // 2) Same-date collection, matched on the <MASTERID> child. This replaces a Day Book export, which
  // returns a single fixed voucher on these builds and so could never match anything — see
  // voucherCollectionRequest.
  const dbReq = voucherCollectionRequest('ClaudallyVchDay', `$Date = $$Date:"${tallyDate}"`, tallyDate, company);
  let db: string | undefined;
  try { db = await postTallyXML(dbReq); } catch { return { error: 'Voucher export request to Tally failed.' }; }
  const all = grabVoucherBlocks(db || '');
  const byMid = all.find(b => midRe.test(b) && hasRemote(b));
  if (byMid) return { block: byMid };
  // Couldn't isolate by id — surface the candidate opening tags (never guess which duplicate to delete).
  const numRe = voucherNumber ? new RegExp(`<VOUCHERNUMBER>\\s*${reEsc(voucherNumber)}\\s*</VOUCHERNUMBER>`) : null;
  const typeRe = new RegExp(`VCHTYPE="${reEsc(voucherType)}"`);
  const candidates = all.filter(b => typeRe.test(b) && (!numRe || numRe.test(b))).map(b => (b.match(/<VOUCHER\b[^>]*>/) || [''])[0]);
  return { candidates };
}

// Turn an exported <VOUCHER>…</VOUCHER> block into a delete-import: force ACTION="Delete" on the tag and
// wrap it in the Vouchers import envelope. Tally matches on the block's own REMOTEID/VCHKEY. Pure/testable.
function wrapVoucherImport(inner: string, company?: string): string {
  const svCompany = company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>` +
    `<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>` +
    `<BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>` +
    `<STATICVARIABLES>${svCompany}</STATICVARIABLES></REQUESTDESC>` +
    `<REQUESTDATA><TALLYMESSAGE xmlns:UDF="TallyUDF">${inner}</TALLYMESSAGE></REQUESTDATA>` +
    `</IMPORTDATA></BODY></ENVELOPE>`;
}
const setDeleteAction = (block: string): string => {
  const openTag = (block.match(/<VOUCHER\b[^>]*>/) || ['<VOUCHER>'])[0];
  const newOpen = /\bACTION="[^"]*"/i.test(openTag)
    ? openTag.replace(/\bACTION="[^"]*"/i, 'ACTION="Delete"')
    : openTag.replace(/^<VOUCHER\b/, '<VOUCHER ACTION="Delete"');
  return block.replace(openTag, newOpen);
};

// Different TallyPrime builds accept a voucher DELETE keyed differently, and every minimal form we tried
// on the ALG build was rejected (MASTERID/GUID → "unnamed object"; REMOTEID → "does not exist"). Rather
// than keep guessing one form per redeploy, build the candidate delete envelopes from the voucher's own
// export block and let the tool try them in order until one returns deleted>=1 — self-healing across
// builds. Ordered most-to-least likely (dropping REMOTEID first, since it makes Tally attempt a
// synced-object match that fails for locally-created vouchers). All variants key on THIS voucher's own
// block/keys, so none can touch a duplicate. Pure/testable.
export function buildDeleteVariants(block: string, voucherType: string, voucherNumber: string | undefined, isoDate: string | undefined, company?: string, reference?: string, partyLedger?: string): Array<{ name: string; xml: string }> {
  const tallyDate = (isoDate || '').replace(/-/g, '');
  const openTag = (block.match(/<VOUCHER\b[^>]*>/) || ['<VOUCHER>'])[0];
  const remoteId = (openTag.match(/\bREMOTEID="([^"]*)"/) || [])[1] || '';
  const vchKey = (openTag.match(/\bVCHKEY="([^"]*)"/) || [])[1] || '';
  const blockNoRemote = block.replace(openTag, openTag.replace(/\s*REMOTEID="[^"]*"/i, ''));
  const kids = `${tallyDate ? `<DATE>${tallyDate}</DATE>` : ''}<VOUCHERTYPENAME>${xmlName(voucherType)}</VOUCHERTYPENAME>${voucherNumber ? `<VOUCHERNUMBER>${escapeXml(voucherNumber)}</VOUCHERNUMBER>` : ''}`;
  const minimal = (attrs: string) => `<VOUCHER${attrs} VCHTYPE="${xmlName(voucherType)}" ACTION="Delete">${kids}</VOUCHER>`;
  const out: Array<{ name: string; xml: string }> = [];
  // FIRST, the reliable form for a voucher WE authored: the REMOTEID we derive from its reference is the
  // exact key we stamped at create-time, so this matches without needing the export block at all. For
  // legacy/hand-keyed vouchers deriveRemoteId returns undefined (no reference → no stamp) and this is
  // skipped, falling through to the export-block forms (which do not work for such vouchers — GUI only).
  // Both derivations are tried: vouchers stamped BEFORE the party-aware key carry the legacy shape,
  // and a Delete that fails to match is a harmless no-op — so spraying both shapes is safe and keeps
  // old vouchers deletable.
  const derivedNew = deriveRemoteId(voucherType, reference, partyLedger);
  const derivedLegacy = deriveRemoteId(voucherType, reference);
  for (const derived of [...new Set([derivedNew, derivedLegacy])]) {
    if (derived && derived !== remoteId) out.push({ name: derived === derivedLegacy && derived !== derivedNew ? 'derived-remoteid-legacy' : 'derived-remoteid', xml: wrapVoucherImport(minimal(` REMOTEID="${escapeXml(derived)}"`), company) });
  }
  out.push({ name: 'block-minus-remoteid', xml: wrapVoucherImport(setDeleteAction(blockNoRemote), company) });
  if (vchKey) out.push({ name: 'vchkey-only', xml: wrapVoucherImport(minimal(` VCHKEY="${escapeXml(vchKey)}"`), company) });
  out.push({ name: 'block-verbatim', xml: wrapVoucherImport(setDeleteAction(block), company) });
  if (remoteId) out.push({ name: 'remoteid-only', xml: wrapVoucherImport(minimal(` REMOTEID="${escapeXml(remoteId)}"`), company) });
  return out;
}

// Candidate ALTER envelopes for one voucher, ordered most-to-least likely: different TallyPrime builds
// accept a different keying, so rather than pinning one form per redeploy we try each until one reports
// altered>=1.
//
// ALTER IS NOT SYMMETRIC WITH DELETE, and the difference decides the shape of this function. A Delete
// that fails to match is a no-op — the delete path can therefore afford to throw every form at Tally and
// see what sticks. An Alter that fails to match is NOT a no-op: Tally falls back to CREATING a new
// voucher, so a form that cannot possibly match does not merely fail, it writes a duplicate into the
// books. interpretAlterResponse can only observe that after the fact.
//
// So every variant here must carry an identity attribute that Tally can match on:
//   • no REMOTEID and no VCHKEY  → NO variants at all. A legacy/hand-keyed voucher has no stored
//     identity, so no XML form can target it; returning [] is what lets the caller abort BEFORE writing
//     rather than discover it from a created>0 response. Such vouchers are GUI-only (Alt+D), exactly as
//     on the delete path.
//   • REMOTEID-stripped is emitted ONLY when a VCHKEY survives to identify the voucher. The delete path
//     strips REMOTEID first because a stale synced-object id can make a match fail there harmlessly;
//     doing that here when REMOTEID is the only key removes the very thing being matched on, which is
//     precisely how an alter turns into a create.
// Verbatim leads because it carries Tally's own identity attributes plus every field we never modelled.
// Pure/testable.
export function buildAlterVariants(
  block: string,
  patch: VoucherPatch,
  voucherType: string,
  voucherNumber: string | undefined,
  isoDate: string | undefined,
  company?: string
): Array<{ name: string; xml: string }> {
  const openTag = (block.match(/<VOUCHER\b[^>]*>/) || ['<VOUCHER>'])[0];
  const remoteId = (openTag.match(/\bREMOTEID="([^"]*)"/) || [])[1] || '';
  const vchKey = (openTag.match(/\bVCHKEY="([^"]*)"/) || [])[1] || '';
  const out: Array<{ name: string; xml: string }> = [];
  if (!remoteId && !vchKey) return out;   // unkeyed → every form would create, not alter
  const blockNoRemote = block.replace(openTag, openTag.replace(/\s*REMOTEID="[^"]*"/i, ''));
  // One resolution for every candidate form, so an alter cannot reorder lines differently depending
  // on which envelope Tally happens to accept. Keyed on the voucher's own type, so an altered
  // Receipt keeps reading the way the user asked Receipts to read.
  const entryOrder = resolveEntryOrderFor(voucherType).order;
  const minimal = (id: { remoteId?: string; vchKey?: string }) =>
    buildAlterVoucherXml({ ...patch, ...id, voucherType, voucherNumber, date: patch.date || isoDate }, company, entryOrder);
  out.push({ name: 'block-verbatim', xml: wrapVoucherImport(applyPatchToBlock(block, patch, entryOrder), company) });
  if (remoteId && vchKey) out.push({ name: 'minimal-remoteid-vchkey', xml: minimal({ remoteId, vchKey }) });
  if (vchKey) out.push({ name: 'minimal-vchkey', xml: minimal({ vchKey }) });
  if (remoteId) out.push({ name: 'minimal-remoteid', xml: minimal({ remoteId }) });
  if (vchKey) out.push({ name: 'block-minus-remoteid', xml: wrapVoucherImport(applyPatchToBlock(blockNoRemote, patch, entryOrder), company) });
  return out;
}

export type AlterOutcome =
  | { status: 'altered'; altered: number }
  | { status: 'created_instead'; created: number }
  | { status: 'failed'; message: string };

// An Alter that fails to MATCH is the dangerous case: Tally falls back to creating a brand-new voucher,
// leaving the mis-booked original in place plus a duplicate. created>0 is therefore treated as a hard
// abort, never as success — the same guard the cancel/delete paths carry.
export function interpretAlterResponse(resp: ModelPushResponse, masterId: string): AlterOutcome {
  if (resp.created > 0) return { status: 'created_instead', created: resp.created };
  if (!resp.success || resp.altered === 0) {
    return { status: 'failed', message: resp.error || `Alter did not take effect for master_id ${masterId} (altered=${resp.altered}).` };
  }
  return { status: 'altered', altered: resp.altered };
}

// Normalize a located voucher's date (a parsed Date from the pull layer, or a string) to YYYY-MM-DD
// for the Tally delete/cancel envelope. Uses LOCAL date parts to avoid a UTC day-shift.
export function toIsoDate(d: any): string | undefined {
  if (d instanceof Date && !isNaN(d.getTime())) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d ?? ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
}

// Find LIVE (non-cancelled, non-optional) vouchers carrying an exact Reference (a NEFT UTR / cheque no)
// within a period. This is the natural idempotency key for bank rows: the same instrument reference can
// only belong to one real transaction, so a non-empty result means it is already booked (by anyone).
async function findVouchersByReference(reference: string, fromDate: string, toDate: string, company?: string): Promise<{ rows: any[] } | { error: string }> {
  const p = new Map<string, any>([['reference', reference], ['fromDate', fromDate], ['toDate', toDate]]);
  if (company) p.set('targetCompany', company);
  const resp = await pull('find-voucher-by-reference', p);
  if (resp.error) return { error: resp.error };
  return { rows: Array.isArray(resp.data) ? resp.data : [] };
}

// Binds findVouchersByReference to a company for skipIfExists (all-time). Returns matching LIVE rows,
// or null on a read error so a failed dedupe check never blocks a legitimate write.
function makeReferenceChecker(company?: string): (reference: string) => Promise<any[] | null> {
  return async (reference: string) => {
    const r = await findVouchersByReference(reference, '1990-04-01', '2099-03-31', company);
    return 'error' in r ? null : r.rows;
  };
}

// Every voucher bound to a REMOTEID (all-time), CANCELLED AND OPTIONAL ONES INCLUDED (voucher-by-remoteid).
// This is the key Tally's import matches on: a voucher sent with a REMOTEID some voucher already holds
// ALTERS that voucher instead of creating one. find-voucher-by-reference cannot answer "would this alter
// something?": it filters the exact $Reference text and skips cancelled/optional vouchers, while the
// REMOTEID is a slug of the reference (deriveRemoteId), so "INV/55", "INV 55" and "INV-55" of the same type
// and party share one — and a voucher whose reference was edited in Tally keeps its REMOTEID. Null on a
// read error. An empty answer is only as good as this build's $RemoteID: undo-batch therefore trusts it
// only once the same lookup has been seen to find the batch's own voucher (planUndo's proof of newness).
function makeRemoteIdChecker(company?: string): (remoteId: string) => Promise<any[] | null> {
  return async (remoteId: string) => {
    const p = new Map<string, any>([['remoteId', remoteId], ['fromDate', '1990-04-01'], ['toDate', '2099-03-31']]);
    if (company) p.set('targetCompany', company);
    try {
      const resp = await pull('voucher-by-remoteid', p);
      if (resp.error) return null;
      return Array.isArray(resp.data) ? resp.data : [];
    } catch {
      return null;
    }
  };
}

export type VoucherLookupOutcome =
  | { status: 'ok'; voucher: any }
  | { status: 'not_found' }
  | { status: 'ambiguous'; masterIds: string[] }
  | { status: 'already_cancelled'; voucher: any };

// Pure decision over the rows locateVouchers returned: not_found / ambiguous / already_cancelled / ok.
// The network happens in locateVouchers so this stays unit-testable.
export function interpretVoucherLookup(rows: any[]): VoucherLookupOutcome {
  if (!rows || rows.length === 0) return { status: 'not_found' };
  if (rows.length > 1) return { status: 'ambiguous', masterIds: rows.map(r => String(r.master_id)) };
  const v = rows[0];
  if (String(v.is_cancelled).toLowerCase() === 'yes') return { status: 'already_cancelled', voucher: v };
  return { status: 'ok', voucher: v };
}

export type CancelOutcome =
  | { status: 'cancelled'; cancelled: number }
  | { status: 'duplicate_created'; created: number; altered: number; cancelled: number }
  | { status: 'failed'; message: string };

// Classify a cancel import's response. The load-bearing guard is duplicate_created: if Tally reports
// CREATED>0 it made a NEW cancelled voucher instead of cancelling the target — that must NEVER read as
// success (it is the exact junk-duplicate bug). Otherwise success iff something was cancelled/altered.
export function interpretCancelResponse(resp: ModelPushResponse, masterId: string): CancelOutcome {
  if (resp.created > 0) {
    return { status: 'duplicate_created', created: resp.created, altered: resp.altered, cancelled: resp.cancelled };
  }
  if (!resp.success || (resp.cancelled === 0 && resp.altered === 0)) {
    return { status: 'failed', message: resp.error || `Cancel did not take effect for master_id ${masterId} (cancelled=${resp.cancelled}, altered=${resp.altered}).` };
  }
  return { status: 'cancelled', cancelled: resp.cancelled || resp.altered };
}

export type DeleteOutcome =
  | { status: 'deleted'; deleted: number }
  | { status: 'created_instead'; created: number }
  | { status: 'failed'; message: string };

// Classify a hard-delete import's response using PR #141's DELETED counter. created_instead guards the
// same gotcha as cancel (a mis-keyed delete could spawn a voucher); success requires deleted>0.
export function interpretDeleteResponse(resp: ModelPushResponse, masterId: string): DeleteOutcome {
  if (resp.created > 0) {
    return { status: 'created_instead', created: resp.created };
  }
  if (!resp.success || resp.deleted === 0) {
    return { status: 'failed', message: resp.error || `Delete did not take effect for master_id ${masterId} (deleted=${resp.deleted}). The voucher may not exist, or this Tally build needs a delete reason / different flags — verify with a live probe.` };
  }
  return { status: 'deleted', deleted: resp.deleted };
}

// The delete-voucher safety gate (pure). 'proceed' — the only path that actually deletes — REQUIRES
// both confirm:true AND a master_id, so a destructive call can never be bound to a voucher number
// (which Tally can renumber between the preview and the confirm). Everything else previews.
export type DeleteGate = 'dryRun' | 'needs_confirm' | 'proceed';
export function decideDeleteGate(a: { dryRun?: boolean; confirm?: boolean; hasMasterId: boolean }): DeleteGate {
  if (a.dryRun) return 'dryRun';
  if (a.confirm === true && a.hasMasterId) return 'proceed';
  return 'needs_confirm';
}

// Attempts the XML delete of an ALREADY-RESOLVED voucher (from locateByMasterId / locateVouchers): fetch
// its own export block, then try the candidate delete forms until one takes — identical to the single
// delete-voucher handler's loop, factored out so delete-vouchers (batch) can't drift from it. Returns a
// discriminated outcome; 'requires_gui' means every XML form was a no-op (a legacy/hand-keyed voucher
// with no stored REMOTEID — those delete only via the GUI Alt+D path). 'created_instead' is the danger
// signal (a mis-keyed delete that made Tally CREATE a row) and the batch caller MUST halt on it.
export type ResolvedDeleteResult =
  | { status: 'deleted'; deleted: number; deleteForm: string; attempts: any[] }
  | { status: 'created_instead'; form: string; created: number; attempts: any[] }
  | { status: 'requires_gui'; attempts: any[]; message: string }
  // Another AI window is reloading Tally (#26): nothing was written; the caller stops and reports BUSY.
  | { status: 'busy'; message: string; retryAfterSec: number; holderTool: string; attempts: any[] }
  | { status: 'error'; message: string };

async function deleteResolvedVoucher(located: any, company?: string): Promise<ResolvedDeleteResult> {
  const masterId = String(located.master_id);
  const isoDate = toIsoDate(located.date);
  const voucherNumber = located.voucher_number != null && String(located.voucher_number).length ? String(located.voucher_number) : undefined;
  if (!isoDate) return { status: 'error', message: `Missing/invalid date for master_id ${masterId}; cannot isolate its export block.` };
  const ex = await fetchVoucherExportBlock(masterId, String(located.voucher_type), voucherNumber, isoDate, company);
  if (ex.error) return { status: 'error', message: `${ex.error} (master_id ${masterId})` };
  if (!ex.block) {
    const n = ex.candidates?.length ?? 0;
    return { status: 'error', message: `Could not isolate the export block for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'})${n ? `; ${n} candidate block(s)` : ''}.` };
  }
  const variants = buildDeleteVariants(ex.block, String(located.voucher_type), voucherNumber, isoDate, company, located.reference ? String(located.reference) : undefined, located.party_ledger ? String(located.party_ledger) : undefined);
  const attempts: Array<{ form: string; deleted: number; created: number; error?: string }> = [];
  for (const v of variants) {
    const resp = await pushXml(v.xml);
    if (resp.busy) return { status: 'busy', message: resp.error || 'Another AI window is reloading Tally; nothing was written.', retryAfterSec: resp.busy.retryAfterSec, holderTool: resp.busy.tool, attempts };
    attempts.push({ form: v.name, deleted: resp.deleted, created: resp.created, error: resp.error ? String(resp.error).slice(0, 140) : undefined });
    if (resp.created > 0) return { status: 'created_instead', form: v.name, created: resp.created, attempts };
    if (interpretDeleteResponse(resp, masterId).status === 'deleted') return { status: 'deleted', deleted: resp.deleted, deleteForm: v.name, attempts };
  }
  return { status: 'requires_gui', attempts, message: `No XML delete form worked for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'}) — a legacy/hand-keyed voucher with no stored REMOTEID. Delete it via the GUI (Alt+D).` };
}

// Pure gate for delete-vouchers (batch). 'proceed' (the only writing path) requires: confirm:true, EVERY
// target masterId-bound (no number-only rows — same TOCTOU protection as single delete, since a number
// can be renumbered), and an expectedCount that exactly equals the target count (the caller asserts the
// batch size, so a wrong or oversized list aborts before any write). Anything short of that previews.
export type BatchDeleteGate = { gate: 'dryRun' | 'needs_confirm' | 'proceed'; error?: string };
export function decideBatchDeleteGate(a: { dryRun?: boolean; confirm?: boolean; total: number; withMaster: number; expectedCount?: number }): BatchDeleteGate {
  if (a.dryRun) return { gate: 'dryRun' };
  if (a.confirm !== true) return { gate: 'needs_confirm' };
  if (a.withMaster !== a.total) return { gate: 'needs_confirm', error: 'Every target must include masterId to delete (run with dryRun:true first to resolve them). Refusing a number-only batch delete.' };
  if (a.expectedCount == null) return { gate: 'needs_confirm', error: 'expectedCount is required to confirm — set it to the number of vouchers you intend to delete.' };
  if (a.expectedCount !== a.total) return { gate: 'needs_confirm', error: `expectedCount ${a.expectedCount} does not equal ${a.total} target(s). Aborting so a mis-sized list can never delete the wrong set.` };
  return { gate: 'proceed' };
}

// Resolves ONE batch target against Tally (mirrors the single delete-voucher resolution). A masterId is
// re-verified (and its type/number cross-checked); an absent master_id resolves by number+date. Returns a
// normalized status so the batch handler can decide row-by-row without duplicating the lookup logic.
type DeleteTargetInput = { voucherType: string; masterId?: string; voucherNumber?: string; date?: string };
async function resolveDeleteTarget(t: DeleteTargetInput, company?: string): Promise<{ status: 'resolved' | 'already_gone' | 'not_found' | 'ambiguous' | 'error' | 'mismatch'; located?: any; message?: string; masterIds?: string[] }> {
  const mid = (t.masterId || '').trim();
  if (mid) {
    const loc = await locateByMasterId(mid, company);
    if ('error' in loc) return { status: 'error', message: loc.error };
    if (!loc.voucher) return { status: 'already_gone', message: `master_id ${mid} no longer exists (already deleted?).` };
    if (String(loc.voucher.voucher_type) !== t.voucherType) return { status: 'mismatch', message: `master_id ${mid} is a ${loc.voucher.voucher_type} (#${loc.voucher.voucher_number}), not a ${t.voucherType}.` };
    if ((t.voucherNumber || '').trim() && String(loc.voucher.voucher_number) !== String(t.voucherNumber)) return { status: 'mismatch', message: `master_id ${mid} is #${loc.voucher.voucher_number}, but you passed voucherNumber ${t.voucherNumber}.` };
    return { status: 'resolved', located: loc.voucher };
  }
  if (!(t.voucherNumber || '').trim()) return { status: 'error', message: 'Each target needs masterId, or voucherNumber (+ optional date).' };
  const from = t.date || '1990-04-01';
  const to = t.date || '2099-03-31';
  const loc = await locateVouchers(t.voucherType, t.voucherNumber!, from, to, company);
  if ('error' in loc) return { status: 'error', message: loc.error };
  const outcome = interpretVoucherLookup(loc.rows);
  if (outcome.status === 'not_found') return { status: 'not_found', message: `Could not locate ${t.voucherType} #${t.voucherNumber}${t.date ? ' dated ' + t.date : ''}.` };
  if (outcome.status === 'ambiguous') return { status: 'ambiguous', masterIds: outcome.masterIds, message: `${outcome.masterIds.length} vouchers match ${t.voucherType} #${t.voucherNumber} (master_ids: ${outcome.masterIds.join(', ')}); pass masterId to disambiguate.` };
  return { status: 'resolved', located: outcome.voucher };
}

// Compact preview row for a resolved target (what dryRun/needs_confirm surface, and what each result row
// echoes) — enough for the caller to build the master_id-bound confirm call and to audit the outcome.
function deleteTargetPreview(input: DeleteTargetInput, r: { status: string; located?: any; message?: string; masterIds?: string[] }): any {
  if (r.located) {
    const v = r.located;
    return { status: r.status, master_id: String(v.master_id), voucher_type: v.voucher_type, voucher_number: v.voucher_number, date: toIsoDate(v.date) || v.date, reference: v.reference, party_ledger: v.party_ledger, amount: v.amount, is_cancelled: v.is_cancelled };
  }
  return { status: r.status, voucher_type: input.voucherType, voucher_number: input.voucherNumber, date: input.date, masterId: input.masterId, candidates: r.masterIds, message: r.message };
}

// Wraps handlePush — injects activeCompany as targetCompany fallback when the caller did not specify one.
// Reconciles the intended company (a targetCompany arg, or activeCompany — which may be a registry
// alias/displayName that differs from the exact loaded name) to the EXACT name currently loaded in
// Tally. Writes MUST be stamped with a name Tally will match: a Tally IMPORT whose SVCURRENTCOMPANY
// doesn't exactly match a loaded company is accepted and writes into the void ("0 error(s)", nothing
// created) — whereas a read (Export) falls back to the open company, which is why reads work but
// writes silently no-op. Returns the exact name, or a message to fail closed on.
export type LoadedCompanyPick = { ok: true; name: string } | { ok: false; message: string };

// Pure decision (unit-tested): given the intended name and the live loaded list, pick the EXACT
// loaded name to stamp a write with, or fail closed. Blank intended + exactly one loaded → that one.
export function pickLoadedCompany(intended: string | null, loaded: string[]): LoadedCompanyPick {
  if (loaded.length === 0) {
    return { ok: false, message: 'No company is loaded in Tally — a write would go into the void. Load a company (use-company / load-company) first.' };
  }
  if (!intended || !intended.trim()) {
    if (loaded.length === 1) return { ok: true, name: loaded[0]! };
    return { ok: false, message: `No active company set and ${loaded.length} are loaded (${loaded.join(', ')}). Call set-active-company or pass targetCompany.` };
  }
  const match = findMatchingLoadedCompany(intended, loaded);
  if (!match) {
    return { ok: false, message: `"${intended}" is not currently loaded in Tally (loaded: ${loaded.join(', ')}). A master/voucher import stamped with a non-loaded name silently no-ops — load/activate it (use-company) or pass the exact loaded name.` };
  }
  return { ok: true, name: match };
}

async function resolveExactLoadedCompany(intended: string | null): Promise<LoadedCompanyPick> {
  let loaded: string[] = [];
  try { loaded = await listLoadedCompanies(); } catch {}
  return pickLoadedCompany(intended, loaded);
}

// Master-name template variables that must ROUND-TRIP to match a Tally master. We entity-decode them
// to their literal form so the template's `| escape` applies exactly once — a caller passing an already
// escaped name ("LEGAL &amp; PROFESSIONAL FEES") isn't double-escaped into "&amp;amp;" (which Tally
// would store/look up literally, making the ledger unreferenceable). Free text (narration, gstin, hsn)
// is intentionally excluded. (P0-1)
const PUSH_NAME_KEYS = [
  'name', 'parentGroup', 'debitLedger', 'creditLedger', 'partyLedger',
  'salePurchaseLedger', 'cgstLedger', 'sgstLedger', 'igstLedger', 'unit', 'voucherType', 'mailingName',
];

async function push(templateName: string, inputParams: Map<string, any>) {
  for (const k of PUSH_NAME_KEYS) {
    const v = inputParams.get(k);
    if (typeof v === 'string' && v.length) inputParams.set(k, decodeXmlEntities(v));
  }
  // Stamp the write with the EXACT loaded company name (not a registry alias/displayName), and fail
  // closed if the target isn't actually loaded — otherwise Tally accepts the import and no-ops.
  const intended = (inputParams.has('targetCompany') ? String(inputParams.get('targetCompany')) : activeCompany) ?? null;
  const target = await resolveExactLoadedCompany(intended);
  if (!target.ok) {
    return { success: false, created: 0, altered: 0, lastVchId: 0, error: target.message };
  }
  inputParams.set('targetCompany', target.name);
  return handlePush(templateName, inputParams);
}

// Static list of external preconditions surfaced by get-context so a fresh agent
// can learn what must be running before it loads a company — without hitting walls.
export function getTallyRequirements(): { requirement: string; why: string }[] {
  return [
    { requirement: 'Tally Prime open, with its data connection switched on (F1 > Settings > Connectivity > Client/Server Configuration: acts as Server, port 9000)', why: 'Every data read (ledgers, vouchers, GST, balance sheet) goes through that connection. It is OFF in a fresh Tally install, so on a new setup this is the step that has usually been missed.' },
    { requirement: 'GUI automation agent (tally-gui-agent-v2.ps1) running in the interactive desktop session', why: 'Required to load/switch companies and to unlock password-protected companies. Not needed for read-only queries against an already-loaded company.' },
    { requirement: 'Credentials for password-protected companies', why: 'load-company / load-company-by-alias need userName+password for protected companies; list-available-companies flags which folders require them.' },
    { requirement: 'Edition awareness (Silver vs Gold)', why: 'Silver keeps only one company resident at a time — loading another replaces it; Gold allows several.' },
  ];
}

// Server-level tool-selection guidance delivered to the MCP client (like GitHub's MCP does).
const TALLY_MCP_INSTRUCTIONS = `Tally Prime MCP server — exposes a local Tally Prime ERP as typed tools (GST returns, balance sheet, vouchers, ledgers, masters).

Getting started:
- Call \`status\` first: is Tally reachable, is the GUI agent alive, what is the active company, edition (silver/gold), and readonly mode. \`get-context\` returns the same plus the list of external requirements.
- Find a company with \`list-available-companies\` (flags which need credentials) or \`list-companies\`; switch an already-loaded one with \`set-active-company\`.
- To change which company is RESIDENT during a session, prefer \`switch-company\` — it uses Tally's Select Company screen and does NOT restart Tally (keeps the XML port and this session up). Use \`load-company\` / \`load-company-by-alias\` only for a first-time cold load of a never-loaded company: they relaunch tally.exe, which drops the connection.
- Cold-load with \`load-company\` / \`load-company-by-alias\` (edition-aware; supply userName+password for protected companies). \`open-company\`'s verify-* strategies only check — they do not load.
- Once a company is active, all query tools target it unless you pass targetCompany.

Hard preconditions (discover via \`status\`/\`get-context\`, don't hit walls):
- The Tally XML server must be running for any data read.
- The GUI automation agent must be running to load/switch companies or unlock protected ones.
- On Silver only one company is resident at a time; loading another replaces it.
- Write tools are refused when readonly is true (READONLY_MODE). So is \`gui-send-keys\` — free-form keystrokes can change data; in read-only mode open companies with \`load-company\` / \`switch-company\` / \`unlock-stored-credentials\` and use \`gui-screenshot\` only to look.
- Purchase, Sales, Receipt and Payment ship with a default (the party line leads, matching how Tally prompts). Those write without asking, but the result carries \`entryOrderNote\` — RELAY IT to the user the first time, and when they confirm or change it call \`set-entry-order\` so the note stops. Every OTHER type has no default.
- Entry order is PER VOUCHER TYPE, and a type with no answer is REFUSED on write (ENTRY_ORDER_UNSET). Receipts, payments, sales and purchases genuinely differ in which side an accountant expects to lead, so do not assume one answer covers the others. \`status\`/\`get-context\` report \`entryOrder.byVoucherType\` and \`entryOrder.default\`. When a type is unanswered, ASK THE USER "for <type> vouchers, should the credit line or the debit line come first?", say that it changes only how the voucher READS when opened (the posting, signs and balance are identical), then call \`set-entry-order\` with that \`voucherType\`. Omit \`voucherType\` ONLY if they say the same order applies to every type. Never guess, and never re-ask a type that is already answered.

Driving the Tally GUI (on by default; disabled only if the operator set ENABLE_GUI_CONTROL=false) — YOU drive it, look-verify-act, never blind:
- Use \`gui-screenshot\` as your eyes and \`gui-send-keys\` as your hands. Screenshot → confirm which screen you're on → send ONE step → screenshot → confirm the transition. Never send a relative sequence into an unknown screen.
- \`open-company\` returning code GUI_HANDOFF is not a failure: the XML routes are exhausted, Tally is up, and it is handing you the window. Start the loop above — it will NOT navigate for you, by design.
- Anchor first: press Escape back to the Gateway of Tally and confirm you're there before navigating.
- Keystrokes are for LOGIN and COMPANY SELECTION only. NEVER keystroke a data write. All vouchers/masters go through the deterministic tools (create-voucher, create-ledger, …) which use Tally's XML API — never the GUI.
- Removing a mis-booked voucher when delete-voucher reports Tally refused every XML form (normal on Edit Log builds): prefer \`alter-voucher\` to correct it in place. If it must actually be removed, use \`gui-delete-voucher\` — navigate to the voucher, CONFIRM IT BY SCREENSHOT, then confirm; the server checks that exactly that voucher disappeared. Never tell the user a voucher cannot be deleted without saying which of these you tried.
- Fail closed: if a screenshot shows an unexpected screen (especially any Create/Alter master screen), STOP, press Escape back to the anchor, and return the problem — do NOT push more keys into the void.
- Unlocking a protected company: when the password prompt is visible (confirm via screenshot first), call \`unlock-stored-credentials\` — the SERVER decrypts and types the vaulted password locally; the plaintext never comes to you and is never logged. If it returns noStoredCredentials or failed, ask the user for the password, then type it and verify by screenshot.`;

// Shared liveness probe used by both `status` and `get-context`. Retries each
// probe so a single transient blip doesn't flip the reported state.
// A ping that found the screen in use by another AI window reports the agent alive (it is working)
// and busy, instead of "not responding": the ping was deliberately not sent (see callGuiAgent).
async function probeLiveness(): Promise<{ tallyReachable: boolean; agentAlive: boolean; agentBusy: GuiAgentPingResult['busy'] }> {
  const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
  const tallyReachable = await probeWithRetry(() => pingTally());
  let agentBusy: GuiAgentPingResult['busy'];
  const agentAlive = await probeWithRetry(async () => {
    const ping = await pingGuiAgent(tallyDataPath, 2);
    agentBusy = ping.busy;
    return ping.alive;
  }, 2);
  return { tallyReachable, agentAlive, agentBusy };
}

// Whether Tally is in Educational mode (#57). One checker for the process: its answer is cached.
const isEducationalMode = makeEducationalModeChecker(xml => postTallyXML(xml, { timeoutMs: 5000 }));

// The fields status and get-context add on top of their original contract (epic #44). Every probe is
// best-effort: a failure leaves a field null, never fails the call.
async function probeEnvironment(tallyReachable: boolean, agentAlive: boolean, agentBusy?: GuiAgentPingResult['busy']): Promise<Record<string, unknown>> {
  const remote = isRemoteTallyHost();
  const out: Record<string, unknown> = {
    // #29: which machine answered, and which books are open — compare with the instruction sheet.
    machine: tallyMachineName(),
    // #37: where Tally is.
    tallyHost: process.env.TALLY_HOST || 'localhost',
    tallyLocation: remote ? 'another-computer' : 'this-computer',
  };
  // #33: "Tally is closed" and "Tally is open but its XML server is off" need different fixes.
  let tallyRunning: boolean | null = null;
  if (!remote && process.platform === 'win32') {
    try { tallyRunning = parseTasklistCsvPids(runCmd('tasklist /FI "IMAGENAME eq tally.exe" /FO CSV /NH')).length > 0; } catch { tallyRunning = null; }
  }
  if (tallyReachable) tallyRunning = remote ? null : true;
  out.tallyRunning = tallyRunning;
  out.xmlServer = tallyReachable ? 'answering' : tallyRunning === true ? 'not-answering' : tallyRunning === false ? 'tally-closed' : 'unknown';
  // #57: say so up front, so the assistant picks dates Tally will honour and tells the user.
  if (tallyReachable) {
    const educational = await isEducationalMode();
    if (educational === true) {
      out.educationalMode = true;
      out.educationalModeNote = 'Tally is in Educational mode (no licence activated): it accepts only the 1st, 2nd and 31st of a month, for voucher dates and for report periods. Tools refuse other dates with EDUCATIONAL_MODE. Tell the user.';
    } else if (educational === false) {
      out.educationalMode = false;
    }
  }
  // #29
  if (tallyReachable) {
    const id = await fetchCompanyIdentity(activeCompany || null);
    out.company = id.company;
    out.companyId = id.companyId;
    out.companyGuid = id.companyGuid;
    out.companyNumber = id.companyNumber;
  } else {
    out.companyId = null;
  }
  // #35: can the screen be driven right now? (XML tools work regardless.)
  // idle-status, like the ping, takes the machine lock under IPC; when the screen is in use it is not
  // sent at all and comes back busy.
  let session: IdleStatus['session'] = null;
  let busy = agentBusy;
  if (agentAlive && !remote && !busy) {
    try {
      const idle = await queryIdleStatus(process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data', []);
      session = idle.session;
      busy = idle.busy;
    } catch { session = null; }
  }
  Object.assign(out, describeGuiAvailability(agentAlive, session, remote, busy ? busy.holderTool : undefined));
  // #26: another AI window holding Tally right now. A passive probe's hold (another window's status
  // call) lasts one round-trip and is not "busy".
  const holder = readLockHolder();
  if (holder && !holder.probe) out.busy = { tool: holder.tool, kind: holder.kind, since: holder.startedAt, sameProcess: holder.pid === process.pid };
  return out;
}

// Server version, read from package.json (single source of truth). Falls back to
// 0.0.0 if the file can't be read.
export function getServerVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf-8'));
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// The HTTP /status endpoint (#25) is opt-in: disabled unless STATUS_ENDPOINT_PUBLIC
// is "1" or "true". Pure so the gating can be unit-tested.
export function isStatusEndpointEnabled(raw: string | undefined = process.env.STATUS_ENDPOINT_PUBLIC): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

// Builds the health report served by the HTTP GET /status endpoint. Richer than the
// MCP `status` tool's stable contract: includes version, agent version handshake,
// loaded companies, and optional build info. Reuses the retried Tally probe.
export async function getHttpStatusReport(): Promise<{
  ok: boolean;
  version: string;
  edition: 'silver' | 'gold';
  readonly: boolean;
  activeCompany: string | null;
  agent: { responding: boolean; version: string | null; versionOk: boolean; busy: boolean };
  tally: { reachable: boolean; loadedCompanies: string[] };
  build: { commit: string | null; builtAt: string | null };
}> {
  const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
  const tallyReachable = await probeWithRetry(() => pingTally());
  const agentPing = await pingGuiAgent(tallyDataPath, 2);
  let loadedCompanies: string[] = [];
  if (tallyReachable) {
    try { loadedCompanies = await listLoadedCompanies(); } catch { /* leave empty */ }
  }
  return {
    ok: tallyReachable,
    version: getServerVersion(),
    edition: getTallyEdition(),
    readonly: process.env.READONLY_MODE === 'true',
    activeCompany: activeCompany || null,
    agent: { responding: agentPing.alive, version: agentPing.agentVersion ?? null, versionOk: agentPing.versionOk, busy: !!agentPing.busy },
    tally: { reachable: tallyReachable, loadedCompanies },
    build: { commit: process.env.GIT_COMMIT ?? null, builtAt: process.env.BUILD_TIME ?? null },
  };
}

// ── Typed, machine-readable tool errors (#61) ──────────────────────────────
// Tool failures used to be free-text log dumps the model had to read "like prose"
// to decide what to do next. A ToolError gives a machine-readable `code` plus
// `retryable` and a concrete `remedy`, so callers can branch deterministically;
// the raw transcript is demoted to a `logs` field instead of being the payload.
// The spec's fixed code enum (H-14): 10 codes the session can branch on deterministically.
// The first block is the 10 spec codes; the second is documented HOST EXTENSIONS that predate the
// spec and stay for backward-compat (they are NOT part of the spec-10):
//   - AGENT_TOO_OLD    — version-handshake failure (a specific AGENT_UNREACHABLE sub-case)
//   - COMPANY_NOT_FOUND— company-scoped not-found (distinct from master-scoped MASTER_NOT_FOUND)
//   - AMBIGUOUS        — company-match ambiguity (distinct from the general, host-deterministic AMBIGUOUS_INPUT)
//   - UNKNOWN          — unclassified fallback; every use is a candidate to reclassify onto a typed code
export type ToolErrorCode =
  | 'EDUCATIONAL_MODE'
  // ── spec-10 (H-14) ──
  | 'AGENT_UNREACHABLE'
  | 'TALLY_DOWN'
  | 'PASSWORD_REQUIRED'
  | 'OUT_OF_PERIOD'
  | 'MASTER_NOT_FOUND'
  | 'AMBIGUOUS_INPUT'
  | 'UNBALANCED'
  | 'DUPLICATE'
  | 'READONLY'
  | 'PRECONDITION_FAILED'
  // ── host extensions (not in the spec-10) ──
  | 'AGENT_TOO_OLD'
  | 'COMPANY_NOT_FOUND'
  | 'AMBIGUOUS'
  | 'UNSAVED_ENTRY_OPEN'
  | 'GUI_HANDOFF'
  | 'ENTRY_ORDER_UNSET'
  // ── concurrency, data safety and visibility (epic #44) ──
  | 'USER_ACTIVE'
  | 'BUSY'
  | 'RESTART_NEEDS_CONFIRMATION'
  | 'RESTART_CANCELLED_BY_USER'
  | 'DUPLICATE_NUMBER'
  | 'COMPANY_MISMATCH'
  | 'SESSION_LOCKED'
  | 'SESSION_DISCONNECTED'
  | 'WRONG_USER'
  | 'NOT_AVAILABLE_REMOTE_TALLY'
  | 'VOUCHER_CHANGED'
  | 'UNKNOWN';

export type ToolErrorEnvelope = {
  code: ToolErrorCode;
  message: string;
  retryable: boolean;
  remedy?: string;
  logs?: string;
  // Code-specific machine-readable fields, e.g. BUSY's retryAfterSec / holderTool, DUPLICATE_NUMBER's
  // existing vouchers. Spread at the top level so a caller reads env.retryAfterSec directly.
  [extra: string]: unknown;
};

// Sensible default message / retryable / remedy per code so call sites stay terse.
const TOOL_ERROR_DEFAULTS: Record<ToolErrorCode, { retryable: boolean; message: string; remedy?: string }> = {
  PASSWORD_REQUIRED: { retryable: true, message: 'The company appears to be password-protected.', remedy: 'Retry with userName and password arguments.' },
  AGENT_UNREACHABLE: { retryable: true, message: 'The Tally GUI automation agent is not responding.', remedy: 'Start tally-gui-agent-v2.ps1 in the interactive desktop session (Task Scheduler "At logon"), then retry.' },
  TALLY_DOWN: { retryable: true, message: 'Tally Prime is not answering on its data connection.', remedy: `Check that Tally Prime is open, then that its connection is switched on. ${TALLY_CONNECTIVITY_STEPS}` },
  AGENT_TOO_OLD: { retryable: true, message: 'The GUI agent is older than the required version.', remedy: 'Restart the agent to pick up the on-disk update (schtasks /End /TN TallyMCPAgent; schtasks /Run /TN TallyMCPAgent).' },
  COMPANY_NOT_FOUND: { retryable: false, message: 'No company matched the given identifier.', remedy: 'Use resolve-company or list-available-companies to find the exact id, name, or alias.' },
  AMBIGUOUS: { retryable: false, message: 'The identifier matched more than one company.', remedy: 'Re-call with the exact folder id or a configured alias.' },
  UNSAVED_ENTRY_OPEN: { retryable: true, message: 'Tally has an unsaved data-entry screen or modal open, so switching companies was refused to avoid discarding it.', remedy: 'Save or close the open voucher/master (or gui-screenshot then Escape back to the Gateway), then retry.' },
  // Not a failure — an explicit transfer of control. The XML/TDL routes are exhausted, the GUI agent
  // is alive, and the remaining work needs eyes. YOU drive it from here, one verified step at a time.
  // The server deliberately does NOT guess a keystroke sequence on the caller's behalf.
  // Asked once per install, before the first voucher is written. Not a fault: the server is refusing
  // to decide, on the user's behalf, how every voucher in their books will read.
  ENTRY_ORDER_UNSET: { retryable: true, message: 'Nobody has said yet whether this kind of voucher should list credits or debits first.', remedy: 'ASK THE USER which side should lead for THIS voucher type — the answer legitimately differs between receipts, payments, sales and purchases. Explain it only changes how the voucher reads when opened; the posting is identical either way. Then call set-entry-order (with voucherType for just this type, or without it to apply to every type) and retry. An operator can instead set ENTRY_ORDER=credit-first in .env as a blanket default.' },
  GUI_HANDOFF: { retryable: true, message: 'This needs the Tally GUI, which you drive yourself.', remedy: 'Call gui-screenshot to see the current screen, send ONE step with gui-send-keys, screenshot again to confirm the transition, and repeat. Never send a relative sequence into a screen you have not looked at.' },
  PRECONDITION_FAILED: { retryable: true, message: 'A required precondition is not met.' },
  EDUCATIONAL_MODE: { retryable: true, message: 'Tally is in Educational mode, which accepts only the 1st, 2nd and 31st of a month.', remedy: 'Use dates on the 1st, 2nd or 31st, or activate the Tally licence.' },
  READONLY: { retryable: false, message: 'Write operations are disabled (READONLY_MODE=true).', remedy: 'Unset READONLY_MODE on the server to allow writes.' },
  // spec-10 deterministic-invariant codes (H-14 / H-9)
  OUT_OF_PERIOD: { retryable: false, message: 'The voucher date is outside the company\'s open period.', remedy: 'Use get-period and date the voucher within booksFrom..fyTo.' },
  MASTER_NOT_FOUND: { retryable: false, message: 'A referenced ledger or stock item does not exist.', remedy: 'Create the master first (create-ledger / create-stock-item) or correct the exact name via search-master.' },
  AMBIGUOUS_INPUT: { retryable: false, message: 'The input matched more than one master on an exact key.', remedy: 'Disambiguate with the exact, fully-qualified name.' },
  UNBALANCED: { retryable: false, message: 'Voucher entries do not balance (total debits != total credits).', remedy: 'Adjust the entries so debits equal credits before retrying.' },
  DUPLICATE: { retryable: false, message: 'A voucher or master with the same deterministic key already exists.', remedy: 'Use a different voucher number / master name, or reverse-voucher to cancel the existing one.' },
  // epic #44: people working in Tally, several AI windows, and the wrong books.
  USER_ACTIVE: { retryable: true, message: 'Someone is using the keyboard or mouse on the Tally PC, so the screen was not touched.', remedy: 'Someone is using the keyboard or mouse on the Tally PC. Ask them to stop for a moment, then try again.' },
  BUSY: { retryable: true, message: 'Another AI window is using Tally right now.', remedy: 'Wait a few seconds and try again. Only one screen action or company load runs at a time across all AI apps on this PC.' },
  RESTART_NEEDS_CONFIRMATION: { retryable: true, message: 'Loading this company closes and reopens Tally.', remedy: 'ASK THE USER first, in these words: "Tally will close and reopen to load the company. Anyone entering data in Tally will lose unsaved work. Shall I go ahead?" Only if they say yes, call again with confirmRestart: true.' },
  RESTART_CANCELLED_BY_USER: { retryable: false, message: 'The person at the Tally PC cancelled the restart. Tally was not touched.', remedy: 'Tell the user the restart was cancelled at the PC. Do not retry unless they ask you to.' },
  DUPLICATE_NUMBER: { retryable: false, message: 'A voucher of this type already has this number.', remedy: 'Use a different voucherNumber, leave it out so Tally numbers it, or pass allowDuplicateNumber: true if the user confirms a repeated number is intended.' },
  COMPANY_MISMATCH: { retryable: false, message: 'The loaded company is not the one this request was made for.', remedy: 'STOP and ask the user: the instruction sheet was made for a different machine or company. Do not write until they confirm which books to use.' },
  SESSION_LOCKED: { retryable: true, message: 'The Tally PC is locked, so the screen cannot be driven.', remedy: 'Unlock the Tally PC, then try again. Posting and reports still work while it is locked.' },
  SESSION_DISCONNECTED: { retryable: true, message: 'The Windows session on the Tally PC is disconnected, so the screen cannot be driven.', remedy: 'Sign back in to the Tally PC (reconnect the remote desktop session), then try again. Posting and reports still work.' },
  WRONG_USER: { retryable: true, message: 'A different Windows user is signed in at the Tally PC.', remedy: 'Sign in to Windows on the Tally PC as the user Tally runs under, then try again.' },
  NOT_AVAILABLE_REMOTE_TALLY: { retryable: false, message: 'Tally runs on another computer, so this tool is not available.', remedy: 'Screen control, company loading and folder scanning need Tally on this PC. Do this at the Tally computer; posting and reports still work from here.' },
  VOUCHER_CHANGED: { retryable: false, message: 'A voucher was changed after it was posted, so it was not touched.', remedy: 'Show the user which voucher changed. Delete it by hand in Tally, or with delete-voucher after they confirm.' },
  UNKNOWN: { retryable: false, message: 'An unexpected error occurred.' },
};

// Pure builder — returns the envelope object (tested directly).
export function buildToolError(
  code: ToolErrorCode,
  opts?: { message?: string; retryable?: boolean; remedy?: string; logs?: string; extra?: Record<string, unknown> }
): ToolErrorEnvelope {
  const d = TOOL_ERROR_DEFAULTS[code];
  const remedy = opts?.remedy ?? d.remedy;
  const env: ToolErrorEnvelope = {
    ...(opts?.extra ?? {}),
    code,
    message: opts?.message ?? d.message,
    retryable: opts?.retryable ?? d.retryable,
  };
  if (remedy) env.remedy = remedy;
  if (opts?.logs) env.logs = opts.logs;
  return env;
}

// The single helper all classified failures route through: emits the envelope as
// JSON text (machine-parseable) and as structuredContent, with isError set.
export function errorResult(
  code: ToolErrorCode,
  opts?: { message?: string; retryable?: boolean; remedy?: string; logs?: string; extra?: Record<string, unknown> }
) {
  // Through toolJson so a voucher date inside an error reads as a plain local date, in the text and
  // in the structured copy alike.
  const text = toolJson(buildToolError(code, opts), null, 2);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
    structuredContent: JSON.parse(text) as ToolErrorEnvelope,
  };
}

// A write refused by guardedWrite because another AI window is reloading Tally (#26). Nothing was
// written and retrying shortly is safe, so it is BUSY (retryable) and never "Tally rejected it". Every
// caller of pushXml / push checks this FIRST, before it reads counters or tries another form: a busy
// response has every counter at 0, which a delete or alter loop would otherwise read as "this form was
// refused", try the next form (waiting out the load again each time) and finally report a permanent
// Tally restriction, steering the caller to the riskier screen path for a write XML would have done.
export function busyWriteResult(resp: { busy?: { retryAfterSec: number; tool: string }; error?: string }, extra: Record<string, unknown> = {}) {
  if (!resp.busy) return null;
  return errorResult('BUSY', {
    message: resp.error || `Another AI window is reloading Tally, so nothing was written. Try again in about ${resp.busy.retryAfterSec}s.`,
    extra: { ...extra, retryAfterSec: resp.busy.retryAfterSec, holderTool: resp.busy.tool },
  });
}

// ── voucher schemas + shared executor (#94 H-8, #97 H-11) ──────────────────
const voucherEntrySchema = z.object({
  ledger: z.string().describe('exact ledger name (already resolved — no fuzzy matching host-side)'),
  drCr: z.enum(['dr', 'cr']).describe('dr = debit, cr = credit'),
  amount: z.number().positive().describe('positive amount; the sign is derived from drCr'),
  billwise: z.array(z.object({
    name: z.string(),
    billType: z.enum(['New Ref', 'Agst Ref', 'Advance', 'On Account']).optional(),
    amount: z.number()
  })).optional().describe('bill-wise allocations for a receivable/payable line'),
  costCentres: z.array(z.object({ category: z.string(), centre: z.string(), amount: z.number() })).optional()
});
const inventoryLineSchema = z.object({
  stockItem: z.string(),
  quantity: z.number(),
  rate: z.number().optional(),
  amount: z.number().optional(),
  unit: z.string().optional(),
  godown: z.string().optional(),
  batch: z.string().optional(),
  accountingLedger: z.string().optional().describe('sales/purchase ledger this stock value posts to')
});
const gstBlockSchema = z.object({
  placeOfSupply: z.string().optional(),
  isReverseCharge: z.boolean().optional(),
  registrationType: z.string().optional()
});
// The full voucher shape, shared by create-voucher and create-vouchers.
const voucherInputShape = {
  voucherType: z.string().min(1).describe('exact voucher type as it exists in the company — a base type ("Sales", "Payment") or a company-specific one ("RM Purchase", "Contra - Mahad"). Validated at runtime against the company\'s own voucher types; list them with list-master collection=vouchertype.'),
  date: z.string().describe('voucher date in YYYY-MM-DD format'),
  entries: z.array(voucherEntrySchema).optional().describe('fully-resolved ledger lines; MUST balance (sum of dr amounts == sum of cr amounts). Preferred over the deprecated debitLedger/creditLedger/amount form.'),
  debitLedger: z.string().optional().describe('DEPRECATED shim — use entries[]. Kept for back-compat: forms a 2-line voucher with creditLedger + amount.'),
  creditLedger: z.string().optional().describe('DEPRECATED shim — use entries[].'),
  amount: z.number().optional().describe('DEPRECATED shim — use entries[]. Amount for the debit/credit shim.'),
  narration: z.string().optional(),
  voucherNumber: z.string().optional().describe('optional; blank for auto-numbering'),
  reference: z.string().optional().describe('voucher Reference / Ref No (Tally <REFERENCE>) — put the bank instrument id here (NEFT UTR / IMPS RRN / RTGS ref / cheque no) so the row is dedupe-able'),
  skipIfExists: z.boolean().optional().describe('if true AND reference is set, first check Tally for a LIVE voucher with that reference; if one exists, SKIP posting (report skipped) instead of creating a duplicate. Makes re-runs / concurrent posting idempotent on the bank reference.'),
  allowDuplicateNumber: z.boolean().optional().describe('only with voucherNumber on a MANUALLY numbered voucher type: if the number is already used by another voucher of that type in the same financial year (or by another row of the batch), the write is refused with DUPLICATE_NUMBER. Pass true ONLY after the user confirms that a repeated number is intended. Ignored for automatically numbered types.'),
  partyLedger: z.string().optional().describe('party ledger for GST/invoice vouchers (PARTYLEDGERNAME)'),
  inventory: z.array(inventoryLineSchema).optional(),
  gst: gstBlockSchema.optional()
};
type VoucherArgs = {
  voucherType: string; date: string;
  entries?: VoucherEntry[];
  debitLedger?: string; creditLedger?: string; amount?: number;
  narration?: string; voucherNumber?: string; reference?: string; skipIfExists?: boolean; partyLedger?: string;
  inventory?: VoucherInput['inventory']; gst?: VoucherInput['gst'];
  allowDuplicateNumber?: boolean;
};

// Normalizes a voucher's ledger lines: prefer entries[]; else fold the deprecated
// debitLedger/creditLedger/amount shim into a 2-line balanced entry set. Returns a typed error
// string when neither form is usable. Pure — no I/O.
export function normalizeVoucherEntries(args: VoucherArgs): { entries: VoucherEntry[] } | { error: string } {
  if (args.entries && args.entries.length > 0) return { entries: args.entries };
  if (args.debitLedger && args.creditLedger && typeof args.amount === 'number') {
    return { entries: [
      { ledger: args.debitLedger, drCr: 'dr', amount: args.amount },
      { ledger: args.creditLedger, drCr: 'cr', amount: args.amount },
    ] };
  }
  return { error: 'Provide entries[] (preferred) or the debitLedger + creditLedger + amount shim.' };
}

// The four base types a GST voucher can behave as. A company-specific type ("RM Purchase") posts
// exactly like its base type but its NAME carries no reliable signal — "Service Purchase" is a
// purchase, "PERFORMA INVOICE" is a sale, and no substring rule separates them. So the class is
// stated by the caller and only inferred when the name IS a base type. Getting this wrong would book
// input tax on a sale (or vice versa), so it fails closed rather than guessing. Pure — no I/O.
export const GST_BASE_VOUCHER_CLASSES = ['Sales', 'Purchase', 'Debit Note', 'Credit Note'] as const;
export type GstVoucherClass = typeof GST_BASE_VOUCHER_CLASSES[number];

export function resolveGstVoucherClass(
  voucherType: string,
  voucherClass?: string
): { class: GstVoucherClass } | { error: string } {
  const match = (s: string | undefined) =>
    s ? GST_BASE_VOUCHER_CLASSES.find(b => b.toLowerCase() === s.trim().toLowerCase()) : undefined;
  const stated = match(voucherClass);
  if (stated) return { class: stated };
  const base = match(voucherType);
  if (base) return { class: base };
  return { error: `Voucher type "${voucherType}" is not one of the base GST types (${GST_BASE_VOUCHER_CLASSES.join(', ')}), so the GST posting direction is ambiguous. Pass voucherClass to say which one it behaves as.` };
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: any };

// Assembles + posts a single voucher, applying the deterministic host invariants (#94/#95). Shared by
// create-voucher, create-vouchers (#97), and the dryRun path (#96). With opts.dryRun it echoes the
// exact posting (voucher + rendered XML) and does NOT call Tally. #95 extends the invariant set
// (date-in-period, master-existence, idempotency) via optional opts.
export type VoucherExecOpts = {
  dryRun?: boolean;
  // Duplicate MANUAL voucher numbers (#28, see voucher-numbering.mts). numberingFor returns the type's
  // numbering method (null = unknown); checkDuplicateNumber returns the vouchers already holding the
  // number in the voucher's financial year (null = read failed). Both fail open. Injected by the handler.
  numberingFor?: (voucherType: string) => Promise<string | null>;
  checkDuplicateNumber?: DuplicateNumberChecker;
  // Active company's open period for the OUT_OF_PERIOD check (fetched by the handler via get-period).
  period?: { fyFrom: string | null; fyTo: string | null; booksFrom?: string | null } | null;
  // Exact known master names for the MASTER_NOT_FOUND check. Empty/omitted → skip (don't block on an
  // unavailable list). Fetched by the handler via list-master.
  knownLedgers?: string[];
  knownStockItems?: string[];
  // Exact voucher-type names for this company (list-master collection=vouchertype). Empty/omitted →
  // skip, same tolerance as the other master lists.
  knownVoucherTypes?: string[];
  // Idempotency: replay the stored result for a repeated key instead of re-posting (#95/#97).
  idempotency?: { store: IdempotencyStore; now: string };
  // The EXACT loaded company name to stamp the import with (resolved by the handler). When provided,
  // executeVoucher skips its own reconciliation. When resolution failed, companyError holds why.
  exactCompany?: string;
  companyError?: string;
  // Company-bound reference-existence lookup for skipIfExists. Returns the matching LIVE vouchers, or
  // null on a read failure (so a failed check never blocks a legitimate write). Injected by the handler
  // (bound to findVouchersByReference for the resolved company) to keep executeVoucher I/O-agnostic.
  checkExisting?: (reference: string) => Promise<any[] | null>;
  // Company-bound REMOTEID lookup (makeRemoteIdChecker): every voucher bound to a REMOTEID, cancelled and
  // optional ones included, or null on a read failure. Only a journalled batch uses it, to record which
  // voucher Tally would ALTER rather than create (executeVoucherBatch's onBeforeSend).
  checkRemoteId?: (remoteId: string) => Promise<any[] | null>;
};

// A replay of an idempotency key whose first call is still posting (#27 follow-up). Retryable: once the
// first call finishes, the same key replays its stored result.
export function idempotencyInProgressResult(key: string, retryAfterSec: number, what = 'A call') {
  return errorResult('BUSY', {
    message: `${what} with idempotencyKey "${key}" is still running, so this one posted nothing (it would have posted the same voucher(s) twice).`,
    remedy: `Wait about ${retryAfterSec}s and send the SAME call again with the same idempotencyKey: once the first call has finished it returns that call's result without posting anything. Do not change the key to get round this.`,
    extra: { retryAfterSec, inProgress: true, idempotencyKey: key },
  });
}

// Runs `post` under the idempotency contract for `key`: a stored result is replayed; otherwise the key is
// reserved for the duration of the post (#27 follow-up) so a concurrent replay cannot post it a second
// time. `post` is responsible for store.put() on success, which writes the final record BEFORE the
// reservation is released here, so a reader never sees neither. A dry run posts nothing and reserves
// nothing. Every exit releases the reservation, so a failed first attempt never blocks a retry.
export async function withIdempotencyKey(
  store: IdempotencyStore, key: string,
  opts: { dryRun?: boolean; what?: string; onReplay?: () => void },
  post: () => Promise<ToolResult>
): Promise<ToolResult> {
  const { dryRun, what } = opts;
  const replay = (rec: { result: unknown }): ToolResult => {
    opts.onReplay?.();
    return { content: [{ type: 'text', text: toolJson({ idempotentReplay: true, result: rec.result }) }] };
  };
  const prior = store.get(key);
  if (prior) return replay(prior);
  if (dryRun) return post();
  const claim = store.reserve(key);
  if (!claim.ok) {
    // The holder may be in the gap between writing its record and releasing the reservation.
    const done = store.get(key);
    return done ? replay(done) : idempotencyInProgressResult(key, claim.retryAfterSec, what);
  }
  try {
    // A first call that finished (record written, reservation released) after our get() above: replay it.
    const done = store.get(key);
    if (done) return replay(done);
    return await post();
  } finally {
    claim.reservation.release();
  }
}

// The vouchers a skipIfExists hit or a DUPLICATE_NUMBER refusal found, as the result reports them.
// reference is included so a batch journal can tell its own earlier attempt from someone else's voucher.
function existingSummary(rows: any[]): Array<{ master_id: unknown; voucher_number: unknown; date: unknown; amount: unknown; reference?: string }> {
  return rows.map((e: any) => ({
    master_id: e?.master_id, voucher_number: e?.voucher_number, date: e?.date, amount: e?.amount,
    ...(e?.reference != null && String(e.reference) !== '' ? { reference: String(e.reference) } : {}),
  }));
}

export async function executeVoucher(
  args: VoucherArgs & { targetCompany?: string; idempotencyKey?: string; remoteId?: string },
  opts: VoucherExecOpts = {}
): Promise<ToolResult> {
  // Idempotent replay: a repeated key returns the prior result, posts nothing; a key still in flight is
  // refused as BUSY instead of posted twice.
  if (args.idempotencyKey && opts.idempotency) {
    return withIdempotencyKey(opts.idempotency.store, args.idempotencyKey, { dryRun: opts.dryRun }, () => executeVoucherOnce(args, opts));
  }
  return executeVoucherOnce(args, opts);
}

async function executeVoucherOnce(
  args: VoucherArgs & { targetCompany?: string; idempotencyKey?: string; remoteId?: string },
  opts: VoucherExecOpts
): Promise<ToolResult> {
  const norm = normalizeVoucherEntries(args);
  if ('error' in norm) return errorResult('PRECONDITION_FAILED', { message: norm.error, retryable: false });
  const entries = norm.entries;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
    return errorResult('PRECONDITION_FAILED', { message: 'Date must be in YYYY-MM-DD format.', retryable: false });
  }
  if (entries.some(e => !(e.amount > 0))) {
    return errorResult('PRECONDITION_FAILED', { message: 'Every entry amount must be greater than 0.', retryable: false });
  }
  // (a) balance invariant (#94 H-8): total debits must equal total credits.
  const bal = voucherBalance(entries);
  if (!bal.balanced) {
    return errorResult('UNBALANCED', { message: `Voucher does not balance: debits ${bal.debit} != credits ${bal.credit}.` });
  }
  // Stamp the import with the EXACT loaded company name (not a registry alias/displayName) and fail
  // closed if it isn't loaded — otherwise Tally accepts the voucher and writes into the void. The
  // reconciliation happens at the handler boundary (buildVoucherExecOpts / the batch handler) and is
  // passed in via opts.exactCompany / opts.companyError; a direct caller without it uses the raw name.
  if (opts.companyError) {
    return errorResult('COMPANY_NOT_FOUND', { message: opts.companyError, retryable: false });
  }
  const company: string | undefined = opts.exactCompany ?? args.targetCompany ?? activeCompany ?? undefined;
  // Stamp a durable REMOTEID so this voucher can later be altered/deleted by re-deriving the same key
  // from its reference (no lookup) — an explicit args.remoteId wins; otherwise derive from the reference.
  // A voucher with no reference gets none (undefined) and stays GUI-delete-only, like a hand-keyed one.
  const remoteId = args.remoteId ?? deriveRemoteId(args.voucherType, args.reference, args.partyLedger);
  let voucher: VoucherInput = {
    voucherType: args.voucherType, date: args.date, entries,
    narration: args.narration, voucherNumber: args.voucherNumber, reference: args.reference,
    partyLedger: args.partyLedger, inventory: args.inventory, gst: args.gst, remoteId,
  };
  // (b) date within the open period (#95 H-9 → OUT_OF_PERIOD).
  if (opts.period && !isDateInOpenPeriod(args.date, opts.period)) {
    const d = describeOutOfPeriod(args.date, opts.period);
    return errorResult('OUT_OF_PERIOD', { message: d.message, remedy: d.remedy, extra: { openPeriod: { booksFrom: opts.period.booksFrom ?? null, fyFrom: opts.period.fyFrom, fyTo: opts.period.fyTo } } });
  }
  // (c) referenced masters exist (#95 H-9 → MASTER_NOT_FOUND). Exact-name only; skipped when the
  // known list is unavailable so a fetch failure never blocks a legitimate write.
  // The voucher type is one of those masters: the valid set is per-company, not a fixed list. Real
  // books routinely define their own ("RM Purchase", "Service Purchase", "Contra - Mahad"), so a
  // compile-time enum here would reject types that exist and accept types that don't.
  if (opts.knownVoucherTypes?.length) {
    const missing = findMissingMasters([args.voucherType], opts.knownVoucherTypes);
    if (missing.length) {
      return errorResult('MASTER_NOT_FOUND', {
        message: `Unknown voucher type: "${args.voucherType}" does not exist in this company.`,
        remedy: `Use one of the company's ${opts.knownVoucherTypes.length} voucher types: ${opts.knownVoucherTypes.join(', ')}.`,
        retryable: false,
      });
    }
  }
  if (opts.knownLedgers?.length) {
    const missing = findMissingMasters(referencedLedgers(voucher), opts.knownLedgers);
    if (missing.length) return errorResult('MASTER_NOT_FOUND', { message: `Unknown ledger(s): ${missing.join(', ')}.` });
  }
  if (opts.knownStockItems?.length && voucher.inventory?.length) {
    const missing = findMissingMasters(voucher.inventory.map(i => i.stockItem), opts.knownStockItems);
    if (missing.length) return errorResult('MASTER_NOT_FOUND', { message: `Unknown stock item(s): ${missing.join(', ')}.` });
  }
  // (c2) Rewrite every accepted master name to the EXACT bytes Tally stores. The checks above compare on
  // masterKey — entity-decoded, case-folded, EDGE-trimmed — so a name differing from the stored one only
  // in that normalization PASSES them, and is then rejected by Tally's exact-equality importer with the
  // posting landing in suspense. Ledgers carrying a pasted-in trailing CRLF are the live case; see
  // resolveMasterNames. Canonicalizing here (rather than at the read boundary) keeps the read surfaces
  // showing the human-readable name while the import carries the real one.
  const canon = canonicalizeVoucherMasters(
    voucher, opts.knownLedgers ?? [], opts.knownStockItems ?? [], opts.knownVoucherTypes ?? []);
  if (canon.ambiguous.length) {
    const detail = canon.ambiguous
      .map(a => `${JSON.stringify(a.name)} → ${a.candidates.map(c => JSON.stringify(c)).join(' | ')}`).join('; ');
    return errorResult('MASTER_NOT_FOUND', {
      message: `Ambiguous master name(s): ${detail}.`,
      remedy: 'Two masters in this company differ only by case or edge whitespace, so there is no safe pick. Pass the name exactly as stored (the candidates above are JSON-quoted to show the difference), or rename one of them in Tally.',
      retryable: false,
    });
  }
  voucher = canon.voucher;
  // (e) skipIfExists: reference-keyed idempotency. Checked LIVE here — the last step before the write —
  // to narrow the Gold multi-user race between our check and our post. A read failure returns null and
  // does NOT block the write. On a hit we skip (or, in dryRun, report wouldSkip) rather than duplicate.
  if (args.skipIfExists && args.reference && opts.checkExisting) {
    const existing = await opts.checkExisting(args.reference);
    if (existing && existing.length > 0) {
      const summary = existingSummary(existing);
      const body = opts.dryRun
        ? { dryRun: true, wouldSkip: true, reason: 'ALREADY_EXISTS', reference: args.reference, existing: summary }
        : { skipped: true, reason: 'ALREADY_EXISTS', reference: args.reference, existing: summary };
      return { content: [{ type: 'text', text: toolJson(body) }] };
    }
  }
  // (e2) Duplicate manual voucher number (#28). After skipIfExists (an already-booked reference is a skip,
  // not a clash) and as late as possible before the write. dryRun refuses too, so an atomic batch's
  // pre-validation catches it. Read failures return null and never block.
  if (args.voucherNumber && !args.allowDuplicateNumber) {
    const clash = await findManualNumberClash(voucher.voucherType, args.voucherNumber, args.date, opts);
    // The clashing vouchers travel with the refusal (existing[]): a batch journal re-sending a row whose
    // first attempt may have landed reads them to recognise that attempt's own voucher (batch-journal.mts).
    if (clash) return errorResult('DUPLICATE_NUMBER', { message: describeExistingNumber(voucher.voucherType, args.voucherNumber, clash), extra: { existing: existingSummary(clash) } });
  }
  // Ask before the first voucher OF THIS TYPE, not after. Entry order changes how the voucher reads
  // when the user opens it, it legitimately differs between receipts, payments, sales and purchases,
  // and silently picking one means they discover our choice by opening their own accounts later.
  // dryRun is exempt: it writes nothing, so it can still show what would be posted while the
  // question is open.
  const entryOrder = resolveEntryOrderFor(voucher.voucherType);
  if (!entryOrder.configured && !opts.dryRun) {
    return errorResult('ENTRY_ORDER_UNSET', {
      message: `No entry order recorded for "${voucher.voucherType}" vouchers, so nothing was written.`,
      remedy: `ASK THE USER: "For ${voucher.voucherType} vouchers, should the credit line or the debit line come first?" Tell them it only changes how the voucher READS when they open it in Tally - the posting, the signs and the balance are identical either way - and that the answer can differ per voucher type, so you are asking about ${voucher.voucherType} specifically. Then call set-entry-order with voucherType="${voucher.voucherType}", or omit voucherType if they say to use the same order for every type. Then retry.`,
    });
  }

  // A voucher written under a default WE shipped is the one case where the user has not agreed to
  // anything. Say so in the result, once, with the way to change it — and say it as a fact about
  // what was written, not a question, because the voucher is already posted by the time this is
  // read. Once they confirm or change it, set-entry-order records an explicit answer and the source
  // stops being 'built-in', so this note stops appearing.
  const builtInNote = entryOrder.source === 'built-in'
    ? `Written with ${voucher.voucherType} = ${entryOrder.order} (our default: the party line leads, which is how Tally prompts for it). Only affects how the voucher reads when opened — the posting is identical. If you want ${voucher.voucherType} the other way round, say so and it will be changed for future vouchers; if it is right, say so once and this note will stop.`
    : undefined;

  const xml = buildVoucherXml(voucher, company, entryOrder.order);
  if (opts.dryRun) {
    // Echo exactly what would be posted; mutate nothing (#96 H-10).
    return { content: [{ type: 'text', text: toolJson({ dryRun: true, wouldPost: true, balance: bal, voucher, xml }, null, 2) }] };
  }
  const resp = await pushXml(xml);
  if (!resp.success) {
    // Another AI window is reloading Tally (#26): nothing was written, and retrying shortly is safe.
    const busy = busyWriteResult(resp);
    if (busy) return busy;
    // Re-map Tally's duplicate-voucher signal to the typed DUPLICATE code (#95/#99).
    if (/duplicat/i.test(resp.error || '')) return errorResult('DUPLICATE', { message: resp.error });
    return errorResult('UNKNOWN', { message: resp.error || 'Failed to create voucher.' });
  }
  // Report EVERY counter Tally moved, not just `created`.
  //
  // A create-voucher call can legitimately come back CREATED=0, ALTERED=1. It happens when a previous
  // attempt at the same voucher was REJECTED (e.g. "Ledger 'X' does not exist!"): deriveRemoteId is
  // deterministic from (voucherType, reference), so the retry carries the identical REMOTEID, and Tally
  // completes the write as an alter of the binding the failed attempt left behind — at the masterid that
  // attempt reserved. Confirmed live: three vouchers retried after a ledger-name failure landed at
  // masterids 14699/14700/14710 (= 14699 + their index in the original batch) reporting created:0.
  //
  // Reporting only `created` turned that into `{success:true, created:0}` — which reads as "nothing was
  // written" while a voucher WAS written. A caller that retries on it duplicates a real transaction. The
  // voucher is identified by `masterId` (Tally's LASTVCHID is the new voucher's master id), so a caller
  // can confirm the write by reading that id back rather than inferring anything from a counter.
  const written = resp.created + resp.altered;
  const result = {
    success: true,
    written,                       // total records Tally actually touched — never 0 on this path
    created: resp.created,
    altered: resp.altered,         // >0 means Tally matched an existing binding instead of making a new row
    masterId: resp.lastVchId,      // the voucher's master id; read it back to verify
    lastVchId: resp.lastVchId,     // kept for back-compat with existing callers
    ...(resp.created === 0 && resp.altered > 0
      ? { note: 'Tally ALTERED an existing binding rather than creating a new row — typically a retry of a voucher whose earlier attempt was rejected. The voucher IS written; do not retry. Verify by reading master id ' + resp.lastVchId + '.' }
      : {}),
    // Separate key from `note` above, which is about what Tally did. RELAY THIS ONE TO THE USER: it
    // is the only moment they learn which way round a default we shipped has written their voucher.
    ...(builtInNote ? { entryOrderNote: builtInNote } : {}),
  };
  // (d) record the idempotency key so a replay short-circuits (#95/#97).
  if (args.idempotencyKey && opts.idempotency) {
    try { opts.idempotency.store.put(args.idempotencyKey, result, opts.idempotency.now); } catch {}
  }
  return { content: [{ type: 'text', text: toolJson(result) }] };
}

// File-backed idempotency store singleton (lives in TALLY_DATA_PATH when set, else the state folder: next to dist/, or CLAUDALLY_STATE_DIR).
// One file per key under <dir>/.tally-mcp-idempotency/ (#27); the old single .json is migrated on first use.
let _idempotencyStore: IdempotencyStore | null = null;
function getIdempotencyStore(): IdempotencyStore {
  if (!_idempotencyStore) {
    const dir = process.env.TALLY_DATA_PATH || STATE_ROOT;
    _idempotencyStore = makeIdempotencyStore(dir);
  }
  return _idempotencyStore;
}

// Fetches master names for the MASTER_NOT_FOUND check and for write-path canonicalization.
// Tolerant: any failure → [] (skip), so an unavailable master list never blocks a legitimate write.
//
// Reads the RAW COLLECTION, not the list-master template. Verified live against a 3,632-ledger company:
// both paths return the same masters, but the template projection TRIMS a name's trailing CRLF while the
// collection preserves it (as numeric character references in the NAME attribute). Since Tally matches
// masters on import by exact string equality, a trimmed name is a different master as far as the
// importer is concerned — reading through the template makes a malformed name indistinguishable from a
// clean one, the existence check passes, and the posting is rejected into suspense.
//
// Falls back to the template path only when the collection read yields nothing, so a Tally build that
// dislikes the raw query degrades to the old behaviour rather than blocking writes entirely.
async function fetchMasterNames(collection: string, company?: string): Promise<string[]> {
  const collectionType = MASTER_COLLECTION_TYPES[collection];
  const tag = MASTER_TAGS[collection];
  if (collectionType && tag) {
    try {
      const resp = await postTallyXML(buildMasterNamesCollectionXml(collectionType, company));
      const names = parseMasterNamesFromCollection(resp, tag);
      if (names.length) return names;
    } catch { /* fall through to the template path */ }
  }
  try {
    const p = new Map<string, any>([['collection', collection]]);
    if (company) p.set('targetCompany', company);
    const resp = await pull('list-master', p);
    if (resp.error || !Array.isArray(resp.data)) return [];
    // Decode XML entities so the known-master list holds LITERAL names ("A & B", not "A &amp; B"),
    // matching what a caller types and keeping MASTER_NOT_FOUND messages readable. (P0-1)
    return resp.data.map((r: any) => decodeXmlEntities(String(r?.name ?? ''))).filter((s: string) => s.length > 0);
  } catch { return []; }
}

// Every Sundry Debtor / Creditor with its party details (the party-details report), for reading a party's
// current details before an update and checking them after a write.
async function readPartyRows(company?: string): Promise<{ rows?: PartyRow[]; error?: string }> {
  const p = new Map<string, string>([['partyType', 'all']]);
  if (company) p.set('targetCompany', company);
  const resp = await pull('party-details', p);
  if (resp.error) return { error: resp.error };
  // No parties at all comes back as no data rather than an empty list.
  return { rows: Array.isArray(resp.data) ? resp.data : [] };
}

// Fetches the active/target company's open period for the OUT_OF_PERIOD check. Tolerant: null on error.
async function fetchPeriodForWrite(company?: string): Promise<{ fyFrom: string | null; fyTo: string | null; booksFrom: string | null } | null> {
  try {
    const p = await fetchCompanyPeriod(company ?? activeCompany ?? null);
    return { fyFrom: p.fyFrom, fyTo: p.fyTo, booksFrom: p.booksFrom };
  } catch { return null; }
}

// Assembles the deterministic write-invariant context (#95 H-9) for a voucher write: open period +
// known ledger names (+ stock item names only when inventory is present). All fetches are tolerant.
async function buildVoucherExecOpts(args: { targetCompany?: string; inventory?: unknown[]; idempotencyKey?: string }): Promise<VoucherExecOpts> {
  // Resolve the EXACT loaded company FIRST so the invariant fetches (period, masters) run against the
  // same company the import will be stamped with — and so a not-loaded target fails closed.
  const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
  if (!target.ok) {
    return { companyError: target.message, idempotency: { store: getIdempotencyStore(), now: new Date().toISOString() } };
  }
  const company = target.name;
  const [period, knownLedgers, knownStockItems, knownVoucherTypes] = await Promise.all([
    fetchPeriodForWrite(company),
    fetchMasterNames('ledger', company),
    (args.inventory && (args.inventory as unknown[]).length) ? fetchMasterNames('stockitem', company) : Promise.resolve<string[]>([]),
    fetchMasterNames('vouchertype', company),
  ]);
  return { exactCompany: company, period, knownLedgers, knownStockItems, knownVoucherTypes, checkExisting: makeReferenceChecker(company), idempotency: { store: getIdempotencyStore(), now: new Date().toISOString() },
    ...numberingExecOpts(company, period) };
}

// Echoes the exact posting a write WOULD make, without calling Tally (#96 H-10). Used by
// create-ledger / create-stock-item / create-gst-voucher after their invariants pass.
function dryRunEcho(template: string, inputParams: Map<string, any>, extra?: object): ToolResult {
  return { content: [{ type: 'text', text: toolJson({ dryRun: true, wouldPost: true, template, posting: Object.fromEntries(inputParams), ...(extra || {}) }, null, 2) }] };
}

// ── batch voucher execution (#97 H-11) ─────────────────────────────────────
// existing: the vouchers a skipIfExists hit (skipped) or a DUPLICATE_NUMBER refusal (error) found in Tally,
// as master id + reference. The batch journal reads them when it re-sends a row whose first attempt may
// have landed: that attempt's own voucher is then among them (runJournaledBatch).
export type BatchRow = { index: number; status: 'success' | 'error' | 'skipped'; code?: string; message?: string; retryable?: boolean; written?: number; created?: number; altered?: number; masterId?: number; lastVchId?: number; reference?: string; note?: string; existing?: BatchRowExisting[] };
export type BatchRowExisting = { masterId: string; reference?: string };

const existingOf = (list: unknown): BatchRowExisting[] | undefined => {
  if (!Array.isArray(list)) return undefined;
  const out = list
    .map((e: any) => ({ masterId: String(e?.master_id ?? '').trim(), ...(e?.reference != null && String(e.reference) !== '' ? { reference: String(e.reference) } : {}) }))
    .filter(e => e.masterId !== '');
  return out.length ? out : undefined;
};

// Flattens a single executeVoucher result into a per-row batch entry.
//
// Carries `altered` and `written` through, not just `created`. A retried voucher whose earlier attempt
// was rejected comes back created:0 / altered:1 — a row reporting only created:0 reads as "not posted"
// and invites a retry that would duplicate it. This is exactly what the batch results recorded for the
// three vouchers reposted after their ledger names were repaired.
export function rowResult(index: number, r: ToolResult): BatchRow {
  if (r.isError) {
    const e: any = r.structuredContent || {};
    const existing = e.code === 'DUPLICATE_NUMBER' ? existingOf(e.existing) : undefined;
    return { index, status: 'error', code: e.code ?? 'UNKNOWN', message: e.message, retryable: e.retryable, ...(existing ? { existing } : {}) };
  }
  const body = JSON.parse(r.content[0]!.text) as { written?: number; created?: number; altered?: number; masterId?: number; lastVchId?: number; skipped?: boolean; wouldSkip?: boolean; reference?: string; note?: string; existing?: unknown };
  // A skipIfExists hit (real 'skipped' or dryRun 'wouldSkip') is neither a success nor a failure.
  if (body.skipped || body.wouldSkip) {
    const existing = existingOf(body.existing);
    return { index, status: 'skipped', reference: body.reference, ...(existing ? { existing } : {}) };
  }
  return {
    index, status: 'success',
    written: body.written ?? ((body.created ?? 0) + (body.altered ?? 0)),
    created: body.created, altered: body.altered,
    masterId: body.masterId ?? body.lastVchId, lastVchId: body.lastVchId,
    ...(body.note ? { note: body.note } : {}),
  };
}

export type BatchResult = { atomic: boolean; aborted: boolean; posted: number; skipped: number; results: BatchRow[]; batchId?: string };

// What pushXml (tally.mts) reports when the import request itself failed AFTER it may have reached Tally:
// postTallyXML's timeout destroys the socket once the envelope is written, a dropped connection throws,
// and a reply that is empty or not a Tally RESPONSE says nothing about what was saved. All three come
// back from executeVoucher as UNKNOWN with exactly these messages. A ping that failed, the busy guard and
// a RESPONSE with ERRORS are definite "not saved" answers and are NOT in this list.
const TRANSPORT_OUTCOME_UNKNOWN = /^(Server exception|Empty response received from Tally|Unexpected response format from Tally)$/;

/** True for a row whose post failed in a way that does not say whether Tally saved the voucher. */
export function isTransportOutcomeUnknown(row: BatchRow): boolean {
  return row.status === 'error' && row.code === 'UNKNOWN' && TRANSPORT_OUTCOME_UNKNOWN.test(String(row.message ?? '').trim());
}

// Executes a batch of vouchers. atomic=true: validate ALL rows first (via the deterministic dryRun
// path); if any fails, abort and post NOTHING. Otherwise post each and report per row (best-effort).
// Reuses the shared per-voucher invariants (executeVoucher). Note: Tally has no cross-voucher
// rollback, so an atomic batch guarantees "don't start posting unless all rows pass deterministic
// validation" — a mid-batch WRITE failure (Tally-side) can still leave earlier rows posted; that is
// surfaced in the per-row results.
//
// Journalled runs (#31, batch-journal.mts) also pass:
//  - onBeforeSend: called just before each real post with the master ids of the vouchers that already
//    hold the row's reference, so undo can tell a voucher Tally ALTERED (same REMOTEID) from one the batch
//    created. The lookup is the skipIfExists one, reused by executeVoucher for that row, so a row with
//    skipIfExists costs no extra Tally read. With checkRemoteId it also passes the vouchers already bound
//    to the row's REMOTEID (cancelled and optional ones included): the key Tally's alter really matches.
//  - signal: the tool call's abort signal; once it fires, no further row is sent (NOT_SENT).
// A real post whose request failed with an unknown outcome is reported as OUTCOME_UNKNOWN (retryable
// false), never as a plain error: the journal must not re-send it blindly.
export async function executeVoucherBatch(
  vouchers: Array<VoucherArgs & { targetCompany?: string }>,
  opts: { atomic?: boolean; onRow?: (row: BatchRow) => void; onBeforeSend?: BeforeSend; signal?: AbortSignal } & VoucherExecOpts
): Promise<BatchResult> {
  const { atomic, dryRun, onRow, onBeforeSend, signal, ...baseOpts } = opts;
  const countSkipped = (rows: BatchRow[]) => rows.filter(r => r.status === 'skipped').length;
  // Two rows of the batch carrying the same MANUAL voucher number in the same financial year (#28): the
  // later ones are refused before anything posts. The Tally lookup in executeVoucher cannot catch this on
  // its own — the second row's lookup only sees the first once it is posted, and in an atomic
  // pre-validation never. The company's FY start is the one the Tally lookup is scoped by.
  const numberRefusals = await inBatchNumberRefusals(vouchers, baseOpts.numberingFor, baseOpts.period?.fyFrom);
  const validate = async (i: number): Promise<BatchRow> => {
    const refusal = numberRefusals.get(i);
    return rowResult(i, refusal ? errorResult('DUPLICATE_NUMBER', { message: refusal }) : await executeVoucher(vouchers[i]!, { ...baseOpts, dryRun: true }));
  };
  const post = async (i: number): Promise<BatchRow> => {
    if (signal?.aborted) return { index: i, status: 'error', code: NOT_SENT, retryable: true, message: 'Not sent: the call was cancelled before this row was reached. Nothing was posted for it; resume the batch with resumeBatchId.' };
    const refusal = numberRefusals.get(i);
    if (refusal) return rowResult(i, errorResult('DUPLICATE_NUMBER', { message: refusal }));
    const v = vouchers[i]!;
    let o: VoucherExecOpts = baseOpts;
    if (onBeforeSend) {
      let preExisting: any[] | null = null;
      const ref = (v.reference ?? '').trim();
      const explicitRemoteId = (v as unknown as { remoteId?: string }).remoteId;
      if (!ref) {
        // No reference: no derived REMOTEID, so Tally can only create. An explicit REMOTEID without a
        // reference could bind anything and cannot be looked up: unknown (null).
        preExisting = explicitRemoteId ? null : [];
      } else if (baseOpts.checkExisting) {
        try { preExisting = await baseOpts.checkExisting(v.reference!); } catch { preExisting = null; }
        if (preExisting) {
          const found = preExisting;
          const lookup = baseOpts.checkExisting;
          // executeVoucher's skipIfExists check for this row reads the same thing: answer it from here.
          o = { ...baseOpts, checkExisting: async (r: string) => (r === v.reference ? found : lookup(r)) };
        }
      }
      // The reference lookup above is exact-text and live-only; what Tally actually keys an alter on is the
      // REMOTEID, which a slug-equivalent reference ("INV/55" vs "INV 55"), a cancelled or optional voucher,
      // or a voucher whose reference was edited in Tally can share. So look that up too (no REMOTEID: Tally
      // can only create, nothing to find).
      const remoteId = explicitRemoteId ?? deriveRemoteId(v.voucherType, v.reference, v.partyLedger);
      let byRemoteId: any[] | null = remoteId ? null : [];
      if (remoteId && baseOpts.checkRemoteId) {
        try { byRemoteId = await baseOpts.checkRemoteId(remoteId); } catch { byRemoteId = null; }
      }
      const ids = (list: any[] | null) => (list ? list.map((e: any) => String(e?.master_id ?? '').trim()).filter(Boolean) : null);
      try {
        onBeforeSend(i, { preExistingMasterIds: ids(preExisting), remoteIdMasterIds: ids(byRemoteId) });
      } catch { /* the journal is best-effort */ }
    }
    const row = rowResult(i, await executeVoucher(v, o));
    if (isTransportOutcomeUnknown(row)) {
      return {
        ...row, code: OUTCOME_UNKNOWN, retryable: false,
        message: `Sent, but the request failed before Tally answered (${row.message}), so it is not known whether the voucher was saved. Do not re-send it blindly: check the Day Book first.`,
      };
    }
    return row;
  };
  // onRow (#31) sees each row the moment it is settled for real, so a batch journal written from it is
  // accurate even if the process dies mid-batch. Never called for validation-only (dryRun) passes, nor for
  // a row that was never sent.
  const settled = (row: BatchRow): BatchRow => {
    if (onRow && row.code !== NOT_SENT) { try { onRow(row); } catch { /* journal is best-effort */ } }
    return row;
  };
  if (atomic) {
    const checks: BatchRow[] = [];
    for (let i = 0; i < vouchers.length; i++) {
      checks.push(await validate(i));
    }
    if (checks.some(c => c.status === 'error')) {
      return { atomic: true, aborted: true, posted: 0, skipped: countSkipped(checks), results: checks };
    }
    if (dryRun) return { atomic: true, aborted: false, posted: 0, skipped: countSkipped(checks), results: checks };
    const results: BatchRow[] = [];
    for (let i = 0; i < vouchers.length; i++) {
      results.push(settled(await post(i)));
    }
    return { atomic: true, aborted: false, posted: results.filter(r => r.status === 'success').length, skipped: countSkipped(results), results };
  }
  const results: BatchRow[] = [];
  for (let i = 0; i < vouchers.length; i++) {
    results.push(dryRun ? await validate(i) : settled(await post(i)));
  }
  return { atomic: false, aborted: false, posted: results.filter(r => r.status === 'success').length, skipped: countSkipped(results), results };
}

// The duplicate-manual-number guard (#28) bound to one company: numbering methods from a VoucherType
// collection (cached per company), clashes via the same voucher-lookup report locate-voucher uses, within
// the voucher's financial year (the company's own FY start when the period is known).
function numberingExecOpts(company: string | undefined, period?: { fyFrom?: string | null } | null): Pick<VoucherExecOpts, 'numberingFor' | 'checkDuplicateNumber'> {
  return {
    numberingFor: makeNumberingResolver(company, xml => postTallyXML(xml)),
    checkDuplicateNumber: makeDuplicateNumberChecker((t, n, from, to) => locateVouchers(t, n, from, to, company), period?.fyFrom),
  };
}

// Batch journals (#31) live next to the idempotency records: TALLY_DATA_PATH, else the state folder.
let _batchJournalStore: BatchJournalStore | null = null;
function getBatchJournalStore(): BatchJournalStore {
  if (!_batchJournalStore) {
    _batchJournalStore = makeBatchJournalStore(process.env.TALLY_DATA_PATH || STATE_ROOT);
  }
  return _batchJournalStore;
}

// undo-batch's resolve: resolveDeleteTarget's master_id branch, but with the voucher type compared the way
// Tally matches masters (masterKey: entity-decoded, case-folded, edge-trimmed). The journal holds the type
// as the caller spelled it ('receipt'), which executeVoucher accepted and posted under Tally's own spelling
// ('Receipt'); resolveDeleteTarget's exact comparison refused every such voucher as VOUCHER_CHANGED, so the
// batch could not be undone. Loosening it here is safe: the master id already pins the voucher, and the
// posting fingerprint undo checks next compares the live voucher type too.
export async function resolveUndoTarget(
  masterId: string, voucherType: string, locate: (masterId: string) => Promise<{ voucher: any | null } | { error: string }>
): Promise<{ status: 'resolved' | 'already_gone' | 'mismatch' | 'error'; located?: any; message?: string }> {
  const loc = await locate(masterId);
  if ('error' in loc) return { status: 'error', message: loc.error };
  if (!loc.voucher) return { status: 'already_gone', message: `master_id ${masterId} no longer exists (already deleted?).` };
  if (masterKey(String(loc.voucher.voucher_type ?? '')) !== masterKey(voucherType)) {
    return { status: 'mismatch', message: `master_id ${masterId} is a ${loc.voucher.voucher_type} (#${loc.voucher.voucher_number}), not a ${voucherType}.` };
  }
  return { status: 'resolved', located: loc.voucher };
}

// What a stored create-vouchers idempotency record says to do on a replay: the batchId to resume, or null
// to replay the stored result. Resume when the run never recorded a result (the in-progress marker
// written at its start: a timeout or crash), or when rows were told they may simply be retried (BUSY and
// other retryable errors, rows never sent because the call was cancelled). An OUTCOME_UNKNOWN row is not
// retryable and does not trigger it: it needs a person to check the Day Book first.
export function idempotentResumeTarget(result: unknown): string | null {
  const r = result as { inProgress?: boolean; batchId?: unknown; results?: BatchRow[] } | null;
  if (!r || !isValidBatchId(r.batchId)) return null;
  if (r.inProgress === true) return r.batchId;
  const rows = Array.isArray(r.results) ? r.results : [];
  return rows.some(x => x?.status === 'error' && (x.retryable === true || x.code === NOT_SENT)) ? r.batchId : null;
}

type BatchRunResult = JournaledBatchResult & { journalError?: string; earlierBatch?: ReturnType<typeof findEarlierBatch> };

// Runs a create-vouchers / import-vouchers batch under its journal (#31): a fresh journal for a new write
// batch, or the existing one for resumeBatchId (refused unless it is the same batch). A dryRun without
// resumeBatchId runs unjournalled, exactly as before. If the journal cannot be written at all (data folder
// unwritable) the batch still posts as it always did, and the result says it has no batchId.
//
// The whole run holds the batch's lock (batch-journal.mts): a resume while another call is still working
// on the same batch is refused with BUSY instead of posting the same rows a second time. A new batch whose
// rows are exactly those of a recent batch that already put something in Tally is refused too, naming that
// batch to resume: that is the caller whose earlier result never arrived (newBatch:true overrides it).
// onStart is told the batchId as soon as the journal exists, before any row is sent.
async function runBatchWithJournal(
  rows: Array<VoucherArgs & { targetCompany?: string }>,
  ctx: VoucherExecOpts & {
    company: string; atomic?: boolean; dryRun?: boolean; resumeBatchId?: string; chunkSize?: number; tool: string;
    source?: BatchJournal['source']; sourceRows?: number[][]; preErrors?: Map<number, { code: string; message: string }>;
    confirmedNotPosted?: Set<number>; newBatch?: boolean; signal?: AbortSignal; onStart?: (batchId: string) => void;
  }
): Promise<{ ok: true; batch: BatchResult & Partial<BatchRunResult> } | { ok: false; error: ToolResult }> {
  const { company, atomic, dryRun, resumeBatchId, chunkSize, tool, source, sourceRows, preErrors, confirmedNotPosted, newBatch, signal, onStart, ...execOpts } = ctx;
  // The journalled run looks up each row's REMOTEID before sending it (executeVoucherBatch's onBeforeSend),
  // so undo can tell a voucher Tally altered from one this batch created.
  const checkRemoteId = execOpts.checkRemoteId ?? makeRemoteIdChecker(company);
  const execute = (r: typeof rows, o: { dryRun?: boolean; atomic?: boolean; onRow?: (row: BatchRow) => void; onBeforeSend?: BeforeSend; signal?: AbortSignal }) =>
    executeVoucherBatch(r, { ...execOpts, checkRemoteId, exactCompany: company, ...o });
  const store = getBatchJournalStore();
  const run = (journal: BatchJournal, s: BatchJournalStore = store) =>
    runJournaledBatch({ store: s, journal, rows, execute, atomic, dryRun, chunkSize, preErrors, confirmedNotPosted, signal });
  if (!resumeBatchId && dryRun) {
    // A preview says so when these rows were already sent as a batch, before the caller posts them again.
    let earlier: ReturnType<typeof findEarlierBatch> = null;
    try { earlier = findEarlierBatch(store, tool, company, rows); } catch { /* a preview never fails on this */ }
    const extra = earlier ? { earlierBatch: earlier } : {};
    if (!preErrors?.size) return { ok: true, batch: { ...await executeVoucherBatch(rows, { ...execOpts, exactCompany: company, atomic, dryRun }), ...extra } };
    // A preview with rows already refused: the journalled runner, on a journal that is never saved.
    return { ok: true, batch: { ...await run(buildJournal({ tool, company, rows, source, sourceRows })), ...extra } };
  }
  let journal: BatchJournal;
  let release: () => void = () => {};
  if (resumeBatchId) {
    // Lock first, then load: the journal read is then the final state of any run that finished before.
    if (isValidBatchId(resumeBatchId)) {
      const got = store.lock(resumeBatchId, tool);
      if (!got.ok) {
        return { ok: false, error: errorResult('BUSY', {
          message: describeBatchBusy(resumeBatchId, got.holder),
          remedy: `Wait for that call to finish, then resume again with resumeBatchId:"${resumeBatchId}" (rows it posted are not re-sent). Do NOT re-send the rows without resumeBatchId.`,
          extra: { retryAfterSec: got.retryAfterSec, batchId: resumeBatchId, ...(got.holder ? { holderTool: got.holder.tool } : {}) },
        }) };
      }
      release = got.release;
    }
    const opened = openJournalForResume(store, resumeBatchId, rows, company);
    if (!opened.ok) { release(); return { ok: false, error: errorResult(opened.code, { message: opened.message, remedy: opened.remedy, retryable: false }) }; }
    journal = opened.journal;
  } else {
    if (!newBatch) {
      let earlier: ReturnType<typeof findEarlierBatch> = null;
      try { earlier = findEarlierBatch(store, tool, company, rows); } catch { /* unreadable folder: create() decides */ }
      if (earlier) {
        const parts = [`${earlier.posted} posted`, earlier.outcomeUnknown ? `${earlier.outcomeUnknown} sent with an unknown outcome` : '', earlier.failed ? `${earlier.failed} failed` : '', earlier.notSent ? `${earlier.notSent} not sent yet` : ''].filter(Boolean);
        return { ok: false, error: errorResult('PRECONDITION_FAILED', {
          message: `These ${rows.length} row(s) were already sent to ${company} as batch ${earlier.batchId} (started ${earlier.createdAt}): ${parts.join(', ')}. Posting them as a new batch would book the posted ones twice. Nothing was posted.`,
          remedy: `To finish that batch, call again with the same rows and resumeBatchId:"${earlier.batchId}" (rows already in Tally are not re-sent). To take it back, use undo-batch with that batchId. Only if the user confirms these vouchers are meant to be booked a second time, pass newBatch:true.`,
          retryable: false,
          extra: { batchId: earlier.batchId, earlierBatch: earlier },
        }) };
      }
    }
    try {
      ({ journal, release } = store.createLocked({ tool, company, rows, source, sourceRows }, tool));
    } catch (err: any) {
      // Same run, on a journal kept only in memory, so pre-refused rows still never reach Tally.
      const { batchId: _none, ...batch } = await run(buildJournal({ tool, company, rows, source, sourceRows }), { ...store, save: () => {} });
      return { ok: true, batch: { ...batch, journalError: `No batch journal could be written (${err?.message ?? err}), so this batch has no batchId and cannot be resumed or undone with undo-batch.` } };
    }
  }
  try {
    try { onStart?.(journal.batchId); } catch { /* a marker must not stop the post */ }
    return { ok: true, batch: await run(journal) };
  } finally {
    release();
  }
}

export async function registerMcpServer(): Promise<McpServer> {
  const mcpServer = new McpServer({
    name: 'Claudally',
    title: 'Claudally',
    // getServerVersion() reads package.json, which the release build verifies against the git tag.
    // This was hardcoded to '1.0.0', so every MCP client saw a version unrelated to what shipped.
    version: getServerVersion(),
    description: 'Drive Tally Prime with an AI assistant — query reports, manage masters, post vouchers, and analyse GST.',
    websiteUrl: 'https://claudally.jinacode.systems',
    // Tell the client which logo to show (MCP icons). Hosted on the public landing site so any
    // MCP client can fetch it; the plain placeholder tile in some connector UIs is the fallback
    // shown when a server advertises no icon.
    icons: [
      { src: 'https://claudally.jinacode.systems/claudally-logo.png', mimeType: 'image/png', sizes: ['256x256'] }
    ]
  }, {
    instructions: `${TALLY_MCP_INSTRUCTIONS}\n\n${FEEDING_INSTRUCTIONS_LINE}`
  });

  // Cross-cutting rules applied at registration, so each one lives in one place rather than in every
  // handler (and covers tools added later):
  //  - #37: tools that need Tally's window, process or folders on this PC refuse when TALLY_HOST points
  //    at another computer.
  //  - #29: write tools accept expectedCompanyId and refuse with COMPANY_MISMATCH when the target books
  //    are not the ones the caller's instruction sheet was made for.
  //  - #23: voucher writes can show the posted voucher on Tally's screen afterwards.
  //  - #57: in Tally's Educational mode a date other than the 1st, 2nd or 31st does not fail, it
  //    quietly returns partial figures. Any tool that takes a date refuses such a call instead.
  const rawRegisterTool = mcpServer.registerTool.bind(mcpServer) as (...a: any[]) => any;
  (mcpServer as any).registerTool = (name: string, config: any, handler: (...a: any[]) => any) => {
    let wrapped = handler;
    const schema = config.inputSchema ?? {};
    if (name !== 'tally-raw-xml-probe' && (schema.fromDate || schema.toDate || schema.date || schema.vouchers)) {
      const inner = wrapped;
      wrapped = async (args: any, extra: any) => {
        // A dry run is refused too: saying "this would post" for a date Tally will reject misleads.
        const problems = educationalDateProblems(args);
        if (problems.length > 0 && await isEducationalMode() === true) {
          auditLog(name, args ?? {}, 'denied', 0);
          return errorResult('EDUCATIONAL_MODE', { ...describeEducationalRefusal(problems), extra: { dates: problems } });
        }
        return inner(args, extra);
      };
    }
    if (LOCAL_TALLY_ONLY_TOOLS.has(name)) {
      const inner = wrapped;
      wrapped = async (args: any, extra: any) => {
        if (isRemoteTallyHost()) {
          auditLog(name, args ?? {}, 'denied', 0);
          return errorResult('NOT_AVAILABLE_REMOTE_TALLY', { message: `${name} is not available: Tally runs on another computer (${process.env.TALLY_HOST}).` });
        }
        return inner(args, extra);
      };
    }
    if (COMPANY_GUARDED_WRITE_TOOLS.has(name)) {
      // The guard checks one company; the handler must then write to that same one. When the caller left
      // targetCompany out, hand the handler the exact company the guard checked, so a set-active-company
      // from another session between the check and the write cannot move the write to other books.
      // undo-batch is the exception: it writes to its journal's company, which the guard already checked.
      const injectTarget = !!config.inputSchema?.targetCompany && name !== 'undo-batch';
      config = { ...config, inputSchema: {
        ...(config.inputSchema ?? {}),
        expectedCompanyId: z.string().max(128).optional().describe('the company id recorded in the client\'s instruction sheet (companyId from status / get-context). When given, the write is refused with COMPANY_MISMATCH unless the target company has this id. Pass it whenever the sheet records one.'),
        expectedMachine: z.string().max(256).optional().describe('the machine recorded in the client\'s instruction sheet (machine from status / get-context). When given, the write is refused with COMPANY_MISMATCH unless this is that machine: a copy of the same books on another PC carries the same company id. Pass it with expectedCompanyId whenever the sheet records it; a company id that is a bare company number is only accepted with it.'),
      } };
      const inner = wrapped;
      wrapped = async (args: any, extra: any) => {
        const check = await checkExpectedCompany(name, args);
        if (check.refusal) return check.refusal;
        const named = typeof args?.targetCompany === 'string' && args.targetCompany.trim();
        return inner(injectTarget && check.checkedCompany && !named ? { ...args, targetCompany: check.checkedCompany } : args, extra);
      };
    }
    if (SHOW_AFTER_POST_TOOLS.has(name)) {
      config = { ...config, inputSchema: { ...(config.inputSchema ?? {}), show: z.boolean().optional().describe('after a successful post, open the voucher on Tally\'s screen for the person at the PC (display only; never changes data; skipped silently if someone is using the PC, and when the operator has turned GUI control off). Defaults to the SHOW_AFTER_POST setting.') } };
      const inner = wrapped;
      wrapped = async (args: any, extra: any) => showAfterPost(name, args, await inner(args, extra));
    }
    return rawRegisterTool(name, config, wrapped);
  };

  // The data-entry method, for every client: two prompts and a read-only tool. See feeding-guide.mts.
  registerFeedingGuide(mcpServer, (toolName, durationMs) => auditLog(toolName, {}, 'success', durationMs));
  registerUpdateCheck(mcpServer, getServerVersion, (toolName, durationMs) => auditLog(toolName, {}, 'success', durationMs));

  mcpServer.registerTool(
    'query-database',
    {
      title: 'Query Database',
      description: `executes sql query on DuckDB in-memory database for querying cached Tally Prime report data in table generated as output by other tools (in tableID property from tool output response). These tables are temporary and will be dropped after 15 minutes automatically. Use this tool to run complex analytical queries to aggregate, filter, sort results. Returns output in tab separated format`,
      inputSchema: {
        sql: z.string().describe('SQL query to execute on DuckDB in-memory database')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      // Validate SQL before execution — only SELECT allowed
      const sqlError = validateSQL(args.sql);
      if (sqlError) {
        auditLog('query-database', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: `SQL rejected: ${sqlError}`, retryable: false });
      }
      try {
        const resp = await executeSQL(args.sql);
        // resp is header-line + one line per row (header-only on empty). count = data rows so a
        // zero-row query is distinguishable from a failure (#92).
        const trimmed = resp.replace(/\n+$/, '');
        const count = trimmed.includes('\n') ? trimmed.split('\n').length - 1 : 0;
        auditLog('query-database', args, 'success', Date.now() - start);
        return {
          content: [{ type: 'text', text: toolJson({ count, rows: resp }) }]
        };
      } catch (err) {
        auditLog('query-database', args, 'error', Date.now() - start);
        throw err;
      }
    }
  );

  mcpServer.registerTool(
    'list-companies',
    {
      title: 'List Companies',
      description: `lists all company data folders found in the Tally Prime data directory. Does NOT require any company to be open. Returns folder numbers. Use open-company tool to load a company before querying it.`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        if (!tallyDataPath) {
          auditLog('list-companies', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: 'TALLY_DATA_PATH environment variable is not configured.', remedy: 'Set it to the Tally Prime data directory (e.g. C:\\Users\\Public\\TallyPrimeEditLog\\data).', retryable: false });
        }
        if (!fs.existsSync(tallyDataPath)) {
          auditLog('list-companies', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Data directory not found: ${tallyDataPath}`, retryable: false });
        }
        // Delegate to scanCompanyFolders so names are recovered the same robust way
        // as list-available-companies (BFS finds nested Edit Log Company.1800 too),
        // instead of the old flat-only Company.900 read that left names blank.
        const folders = scanCompanyFolders(tallyDataPath)
          .map(f => ({ folder: f.folder, name: f.name, path: path.join(tallyDataPath, f.folder) }));
        if (folders.length === 0) {
          auditLog('list-companies', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: 'No company folders found in the data directory.' }] };
        }
        const tsv = 'folder\tname\tpath\n' + folders.map(f => `${f.folder}\t${f.name}\t${f.path}`).join('\n');
        auditLog('list-companies', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: tsv }] };
      } catch (err) {
        auditLog('list-companies', args, 'error', Date.now() - start);
        throw err;
      }
    }
  );

  mcpServer.registerTool(
    'list-available-companies',
    {
      title: 'List Available Companies',
      description: `discovers companies on disk with enough metadata to drive a load-company call without trial and error. Returns one row per digit-named folder under the Tally data directory, with: folderId, folderPath, displayName (extracted from Company.900 / Company.1800), hasData (whether any company metadata file was found), dataFilePath, requiresCredentials (null if unknown, true/false if a credential-hint config exists), knownUsername, notes. Handles both layouts: stock Tally Prime (<data>/<id>/Company.900) and Tally Prime Edit Log (<data>/<id>/<id>/Company.1800 — one level deeper). Recursively walks each folder up to depth 3 so an LLM doesn't get fooled into thinking nested-layout folders are empty. CREDENTIAL HINTS: optional config file at <dataPath>/.tally-mcp-companies.json (or override via TALLY_COMPANIES_CONFIG env var) maps folder id → { requiresCredentials, knownUsername, notes }. The config never stores passwords; it only signals "the human will need to supply credentials before load-company succeeds for this folder." Use this tool BEFORE load-company instead of trying random folder ids and waiting for failures.`,
      inputSchema: {
        dataPath: z.string().optional().describe('override the data path to scan. By default, this is the value of TALLY_DATA_PATH env var; falls back to the documented Edit Log default. Pass an explicit path when scanning a backup folder or a secondary drive.'),
        configPath: z.string().optional().describe('override the credentials-hint config path. Default is <dataPath>/.tally-mcp-companies.json (or TALLY_COMPANIES_CONFIG env if set).')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const defaultRoot = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        // Confine caller-supplied dataPath/configPath to an allowlist so a
        // prompt-injected caller can't scan arbitrary directories or JSON-parse an
        // arbitrary file. Default allowed root is the configured Tally data path;
        // operators who need to scan a backup drive add roots via
        // TALLY_ALLOWED_DATA_ROOTS (comma/semicolon-separated).
        const allowedRoots = [
          defaultRoot,
          ...(process.env.TALLY_ALLOWED_DATA_ROOTS || '').split(/[;,]/).map(s => s.trim()).filter(Boolean)
        ];
        const tallyDataPath = args.dataPath || defaultRoot;
        if (args.dataPath && !isPathWithinRoots(tallyDataPath, allowedRoots).ok) {
          auditLog('list-available-companies', args, 'denied', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `dataPath "${tallyDataPath}" is outside the allowed Tally data root(s).`, remedy: 'Set TALLY_ALLOWED_DATA_ROOTS to permit additional locations.', retryable: false });
        }
        if (!fs.existsSync(tallyDataPath)) {
          auditLog('list-available-companies', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Data directory not found: ${tallyDataPath}`, retryable: false });
        }
        const configPath = args.configPath
          || process.env.TALLY_COMPANIES_CONFIG
          || path.join(tallyDataPath, '.tally-mcp-companies.json');
        // Confine an explicit configPath the same way (default/env-derived paths are trusted).
        if (args.configPath && !isPathWithinRoots(configPath, allowedRoots).ok) {
          auditLog('list-available-companies', args, 'denied', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `configPath "${configPath}" is outside the allowed Tally data root(s).`, remedy: 'Set TALLY_ALLOWED_DATA_ROOTS to permit additional locations.', retryable: false });
        }
        const companies = scanAvailableCompanies(tallyDataPath, configPath);

        if (companies.length === 0) {
          auditLog('list-available-companies', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: `No company folders found in ${tallyDataPath}.` }] };
        }

        const summary = {
          dataPath: tallyDataPath,
          configPath: fs.existsSync(configPath) ? configPath : `${configPath} (not present — credential hints unavailable)`,
          companies
        };
        auditLog('list-available-companies', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson(summary, null, 2) }] };
      } catch (err) {
        auditLog('list-available-companies', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'list-available-companies failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'open-company',
    {
      title: 'Open Company',
      description: `Verifies a company is active, or GUI-loads it, and sets it as the active company for subsequent queries. Tries strategies in order: (1) SVCURRENTCOMPANY probe — verifies the company is directly accessible (works in Tally server/multi-company mode; does NOT load), (2) loaded-list check — detects if the company is already loaded in the Tally UI (does NOT load), (3) GUI automation agent that controls the Tally UI via Alt+F3 → Select Company → type name → Enter (requires tally-gui-agent-v2.ps1 running in the interactive desktop session; this is the only strategy that actually loads). For a cold load prefer load-company / load-company-by-alias — open-company's non-gui strategies only verify. Once it succeeds, all other tools automatically target this company unless targetCompany is specified explicitly. Use list-companies first to find available company names.`,
      inputSchema: {
        companyName: z.string().describe('exact company name as shown in Tally (e.g. "My Company Pvt Ltd"). Use list-companies or list-master with collection=company to find names.'),
        strategy: z.enum(['auto', 'verify-svcurrentcompany', 'verify-in-loaded-list', 'gui-agent', 'tdl-load', 'tdl-connect']).optional().describe('which strategy to use. "auto" tries all in order (default). "verify-svcurrentcompany" reads SVCURRENTCOMPANY — succeeds only if the company is already resident (does NOT load). "verify-in-loaded-list" checks the loaded-company list (does NOT load). "gui-agent" performs the actual load via GUI automation (companion agent must be running). Deprecated aliases (still accepted this release): "tdl-load"→verify-svcurrentcompany, "tdl-connect"→verify-in-loaded-list.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const { strategy, deprecatedAlias } = normalizeOpenCompanyStrategy(args.strategy || 'auto');
      let companyName = args.companyName;
      const logs: string[] = [];
      if (deprecatedAlias) {
        logs.push(`[deprecation] strategy "${deprecatedAlias}" was renamed to "${strategy}"; the old name still works this release but will be removed. See issue #24.`);
      }

      // --- Resolve folder number to company name if needed ---
      // If input looks like a folder number, try to get the real company name from Tally's own company list
      if (/^\d+$/.test(companyName)) {
        logs.push(`[Pre-check] Input "${companyName}" looks like a folder number, trying to resolve company name...`);
        try {
          // Ask Tally for all company names (from its data directory)
          const listXml = `<?xml version="1.0" encoding="utf-8"?>
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Data</TYPE>
    <ID>MCPListCompaniesReport</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <REPORT NAME="MCPListCompaniesReport">
            <FORMS>MCPListCompaniesForm</FORMS>
          </REPORT>
          <FORM NAME="MCPListCompaniesForm">
            <PARTS>MCPListCompaniesPart</PARTS>
            <XMLTAG>DATA</XMLTAG>
          </FORM>
          <PART NAME="MCPListCompaniesPart">
            <LINES>MCPListCompaniesLine</LINES>
            <REPEAT>MCPListCompaniesLine : MCPAllCompaniesCol</REPEAT>
            <SCROLLED>Vertical</SCROLLED>
          </PART>
          <LINE NAME="MCPListCompaniesLine">
            <FIELDS>MCPCompanyNameFld, MCPCompanyNumFld</FIELDS>
            <XMLTAG>ROW</XMLTAG>
          </LINE>
          <FIELD NAME="MCPCompanyNameFld">
            <SET>$Name</SET>
            <XMLTAG>NAME</XMLTAG>
          </FIELD>
          <FIELD NAME="MCPCompanyNumFld">
            <SET>$$FolderName:$CompanyMailName</SET>
            <XMLTAG>NUMBER</XMLTAG>
          </FIELD>
          <COLLECTION NAME="MCPAllCompaniesCol">
            <TYPE>Company</TYPE>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
          const listResp = await postTallyXML(listXml);
          logs.push(`  Tally company list response received (${listResp.length} chars)`);
          // Extract company names from response
          const nameMatches = listResp.match(/<NAME>([^<]+)<\/NAME>/g);
          if (nameMatches && nameMatches.length > 0) {
            const names = nameMatches.map(m => m.replace(/<\/?NAME>/g, ''));
            logs.push(`  Found companies: ${names.join(', ')}`);
            // If there's only one company, use it; otherwise keep the folder number for later strategies
            if (names.length === 1) {
              companyName = names[0];
              logs.push(`  Resolved to: "${companyName}"`);
            } else if (names.length > 1) {
              // Use first company as best guess
              companyName = names[0];
              logs.push(`  Multiple companies found, using first: "${companyName}"`);
            }
          }
        } catch (err) {
          logs.push(`  Could not resolve company name from Tally: ${err}`);
        }
      }

      // --- Strategy 1: SVCURRENTCOMPANY probe — works in Tally server/multi-company mode ---
      const tryTdlLoad = async (): Promise<boolean> => {
        logs.push('[Strategy 1: SVCURRENTCOMPANY probe] Checking if company is directly accessible...');
        const accessible = await verifyCompanyLoaded(companyName);
        logs.push(`  ${accessible ? 'Company is accessible in Tally (server mode or already open).' : 'Company not accessible via SVCURRENTCOMPANY.'}`);
        return accessible;
      };

      // --- Strategy 2: open company list check — detects if company is already loaded in Tally UI ---
      const tryTdlConnect = async (): Promise<boolean> => {
        logs.push('[Strategy 2: open company list] Checking if company is in Tally open company list...');
        try {
          const openNames = await listLoadedCompanies();
          if (openNames.length === 0) {
            logs.push('  No companies returned from Tally.');
            return false;
          }
          logs.push(`  Open companies in Tally: ${openNames.join(', ')}`);
          const target = companyName.toLowerCase().trim();
          const found = openNames.some(n => n.toLowerCase().trim() === target);
          logs.push(`  ${found ? 'Company found in open list.' : 'Company not in open list.'}`);
          return found;
        } catch (err) {
          logs.push(`  Error: ${err}`);
          return false;
        }
      };

      // --- Strategy 3: hand the GUI to the caller ---
      //
      // This strategy used to dispatch 'select-company' / 'load-on-startup' to the companion agent,
      // which ran its OWN screenshot -> decide -> act loop against gpt-4o (or Claude) over HTTP,
      // using a separate API key. That was the wrong shape twice over: a second, weaker model drove
      // the window while the assistant session that asked for the work sat idle waiting, and its
      // decisions were invisible to the caller and to the user. It is gone.
      //
      // What remains is preparation plus an explicit hand-off. We make sure Tally is actually
      // running (starting it if not, which may load the company by itself via tally.ini) and that
      // the agent answers, then return GUI_HANDOFF so the caller drives with gui-screenshot /
      // gui-send-keys — looking before every single step.
      //
      // 'loaded'      — the company is open; nothing more to do.
      // 'handoff'     — Tally and the agent are ready; the caller takes the wheel.
      // 'unavailable' — we could not even get to a state worth handing over.
      const tryGuiAgent = async (): Promise<'loaded' | 'handoff' | 'unavailable'> => {
        logs.push('[Strategy 3: GUI hand-off] Preparing...');
        try {
          const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';

          // Check if Tally is running at all
          let tallyRunning = true;
          try {
            await postTallyXML('<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>List of Companies</ID></HEADER></ENVELOPE>');
          } catch {
            tallyRunning = false;
          }

          logs.push(`  Tally running: ${tallyRunning}`);

          // If Tally isn't running, try to start it first
          if (!tallyRunning) {
            // Never pass an env-supplied path through a shell, and never launch one we cannot
            // vouch for — .env is writable by the agent user while the service runs as LocalSystem.
            const exeCheck = resolveTallyExePath();
            if (!exeCheck.ok) {
              logs.push(`  Not starting Tally: ${exeCheck.reason}`);
            } else if (fs.existsSync(exeCheck.exe)) {
              logs.push('  Starting Tally...');
              try {
                const child = spawn(exeCheck.exe, [], { shell: false, detached: true, stdio: 'ignore' });
                // spawn reports ENOENT/EACCES/EAGAIN/EMFILE/ENFILE ASYNCHRONOUSLY, so the try/catch
                // around it cannot see them. Without this listener the 'error' event reaches an
                // EventEmitter with no handler, which is an uncaughtException — and index.mts now
                // exits the process on those. An AV lock on tally.exe, AppLocker, or the file
                // vanishing after the existsSync check would then kill the whole MCP session rather
                // than falling through to the GUI-agent strategy below. Log and carry on.
                child.on('error', err => logs.push(`  Could not start Tally: ${err.message}`));
                child.unref();
              } catch (err) {
                // Synchronous failures only (bad arguments, a non-executable image).
                logs.push(`  Could not start Tally: ${err instanceof Error ? err.message : String(err)}`);
              }
              await new Promise(resolve => setTimeout(resolve, 10000));
            }
          }

          // Starting Tally can be enough on its own: tally.ini may auto-load the company at launch.
          // Check before handing anything over, so the caller is not asked to drive a GUI that has
          // already arrived where it was going.
          if (!tallyRunning) {
            if (await verifyCompanyLoaded(companyName)) {
              logs.push('  Company loaded on Tally startup (tally.ini auto-load). No GUI work needed.');
              return 'loaded';
            }
          }

          // Route through the transport seam rather than hand-rolling IPC here. This block used to
          // write _mcp_gui_command.json and poll for the result itself, which meant it bypassed
          // callGuiAgent() entirely — and would therefore have kept writing files nobody reads once
          // the in-session transport is active. Same behaviour, one code path, both transports.
          const agentPing = await pingGuiAgent(tallyDataPath, 5, logs);
          if (!agentPing.alive) {
            logs.push(guiTransportNeedsVersionHandshake()
              ? '  GUI agent not running. Please start scripts/tally-gui-agent-v2.ps1 in the interactive desktop session.'
              : '  Could not run the GUI agent script in this session. Check that PowerShell can execute scripts/tally-gui-agent-v2.ps1.');
            return 'unavailable';
          }
          logs.push('  GUI agent is alive. Handing the window to the caller.');
          return 'handoff';
        } catch (err) {
          logs.push(`  Error: ${err}`);
          return 'unavailable';
        }
      };

      // --- Execute strategies ---
      try {
        let success = false;

        if (strategy === 'auto' || strategy === 'verify-svcurrentcompany') {
          success = await tryTdlLoad();
          if (success || strategy === 'verify-svcurrentcompany') {
            if (success) activeCompany = companyName;
            auditLog('open-company', args, success ? 'success' : 'error', Date.now() - start);
            return {
              isError: !success,
              content: [{ type: 'text', text: logs.join('\n') + (success ? `\n\nCompany "${companyName}" is now active. Subsequent tools will automatically target this company.` : '') }]
            };
          }
        }

        if (strategy === 'auto' || strategy === 'verify-in-loaded-list') {
          success = await tryTdlConnect();
          if (success || strategy === 'verify-in-loaded-list') {
            if (success) activeCompany = companyName;
            auditLog('open-company', args, success ? 'success' : 'error', Date.now() - start);
            return {
              isError: !success,
              content: [{ type: 'text', text: logs.join('\n') + (success ? `\n\nCompany "${companyName}" is now active. Subsequent tools will automatically target this company.` : '') }]
            };
          }
        }

        if (strategy === 'auto' || strategy === 'gui-agent') {
          if (isRemoteTallyHost()) {
            auditLog('open-company', args, 'denied', Date.now() - start);
            return errorResult('NOT_AVAILABLE_REMOTE_TALLY', {
              message: `"${companyName}" is not open in Tally on ${process.env.TALLY_HOST}, and loading a company there needs that computer's screen.`,
              remedy: 'Ask someone at the Tally computer to open the company, then call open-company again (its XML checks work from here).',
              logs: logs.join('\n'),
            });
          }
          const guiOutcome = await tryGuiAgent();
          if (guiOutcome === 'loaded') {
            activeCompany = companyName;
            auditLog('open-company', args, 'success', Date.now() - start);
            return {
              content: [{ type: 'text', text: logs.join('\n') + `\n\nCompany "${companyName}" is now active. Subsequent tools will automatically target this company.` }]
            };
          }
          if (guiOutcome === 'handoff') {
            // Audited as a hand-off, not an error: nothing failed, and recording it as a failure
            // would make the audit trail read as though open-company is broken on every protected
            // company that simply needs someone to look at the screen.
            auditLog('open-company', args, 'handoff', Date.now() - start);
            return errorResult('GUI_HANDOFF', {
              message: `The XML routes could not open "${companyName}" (it is typically password-protected, or not in Tally's auto-load list). Tally is running and the GUI agent is responding, so drive the Select Company screen yourself.`,
              logs: logs.join('\n')
            });
          }
          auditLog('open-company', args, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', { message: 'All strategies failed to open the company.', logs: logs.join('\n') });
        }

        auditLog('open-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'All open-company strategies exhausted.', logs: logs.join('\n') });
      } catch (err) {
        auditLog('open-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `Failed to open company: ${err}`, logs: logs.join('\n') });
      }
    }
  );

  mcpServer.registerTool(
    'open-company-debug',
    {
      title: 'Open Company Debug',
      description: `checks open-company readiness (paths, agent files, env flags, process status) and optionally includes the latest GUI agent result payload for troubleshooting.`,
      inputSchema: {
        includeRecentResult: z.boolean().optional().describe('include parsed contents of latest _mcp_gui_result.json if available'),
        watchDir: z.string().optional().describe('optional explicit watch/data directory override')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const tallyDataPath = args.watchDir || process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const tallyExePath = process.env.TALLY_EXE_PATH || 'C:\\Program Files\\TallyPrimeEditLog\\tally.exe';
        const commandFile = path.join(tallyDataPath, '_mcp_gui_command.json');
        const resultFile = path.join(tallyDataPath, '_mcp_gui_result.json');
        const guiScriptPath = resolveScriptPath('tally-gui-agent-v2.ps1');
        const guiDllPath = resolveScriptPath('TallyUI.dll');

        const report: Record<string, any> = {
          timestamp: new Date().toISOString(),
          tallyDataPath,
          tallyDataPathExists: fs.existsSync(tallyDataPath),
          tallyExePath,
          tallyExeExists: fs.existsSync(tallyExePath),
          guiScriptPath,
          guiScriptExists: fs.existsSync(guiScriptPath),
          guiDllPath,
          guiDllExists: fs.existsSync(guiDllPath),
          commandFile,
          commandFileExists: fs.existsSync(commandFile),
          resultFile,
          resultFileExists: fs.existsSync(resultFile),
          guiControlEnabled: process.env.ENABLE_GUI_CONTROL === 'true',
          configuredTimeoutSeconds: getOpenCompanyGuiTimeoutSeconds(),
          tallyEdition: getTallyEdition(),
          activeCompany: activeCompany || null
        };

        try {
          // Fast probe that does not require external commands.
          const pingEnvelope = '<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>List of Companies</ID></HEADER></ENVELOPE>';
          const pingResp = await postTallyXML(pingEnvelope);
          report.tallyXmlProbe = {
            reachable: true,
            sample: pingResp.substring(0, 160)
          };
        } catch (err) {
          report.tallyXmlProbe = {
            reachable: false,
            error: String(err)
          };
        }

        // Live probe of the GUI agent — separate from "is the script file present" since the agent could
        // be installed but not running (the most common Session 0 misconfiguration).
        const guiAgentLogs: string[] = [];
        const agentPing = await pingGuiAgent(tallyDataPath, 4, guiAgentLogs);
        report.guiAgentResponding = agentPing.alive;
        report.guiAgentVersion = agentPing.agentVersion;
        report.guiAgentVersionRequired = REQUIRED_AGENT_VERSION;
        report.guiAgentVersionOk = agentPing.versionOk;
        if (agentPing.busy) report.guiAgentBusy = agentPing.busy.message;
        if (!agentPing.alive) {
          report.guiAgentHint = 'Agent did not respond to ping. Start tally-gui-agent-v2.ps1 in the user session (Task Scheduler at logon is recommended; setup-windows.ps1 registers the task as TallyMCPAgent).';
        } else if (!agentPing.versionOk) {
          report.guiAgentHint = `Agent is running but reports version ${agentPing.agentVersion ?? '(none)'}, older than the server's required minimum ${REQUIRED_AGENT_VERSION}. Restart the agent to pick up the on-disk update (the agent self-restarts on script change unless launched with -NoSelfRestart; otherwise: 'schtasks /End /TN TallyMCPAgent; schtasks /Run /TN TallyMCPAgent').`;
        }

        if (args.includeRecentResult && fs.existsSync(resultFile)) {
          try {
            report.recentResult = JSON.parse(fs.readFileSync(resultFile, 'utf-8').replace(/^﻿/, ''));
          } catch (err) {
            report.recentResult = { parseError: String(err) };
          }
        }

        auditLog('open-company-debug', args, 'success', Date.now() - start);
        return {
          content: [{ type: 'text', text: toolJson(report, null, 2) }]
        };
      } catch (err) {
        auditLog('open-company-debug', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'open-company-debug failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'set-entry-order',
    {
      title: 'Set Entry Order',
      description: `Records which line comes first — CREDIT or DEBIT — when this server writes a voucher, and persists it so it survives a restart. Pass voucherType to answer for ONE type (receipts and payments genuinely differ, as do sales and purchases); omit it only when the user says the same order should apply to every type. Ask before calling, and tell them it changes only how the voucher READS when opened in Tally — the posting, the signs and the balance are identical either way. Until a type is answered (or a blanket default set), writes of that type are refused with ENTRY_ORDER_UNSET. Never changes anything already written.`,
      inputSchema: {
        order: z.enum(['credit-first', 'debit-first']).describe('credit-first lists credit lines before debit lines in each voucher; debit-first is the reverse.'),
        voucherType: z.string().optional().describe('the voucher type this answer applies to, e.g. "Receipt", "Payment", "Sales". Matched case-insensitively. OMIT to set the blanket default for every type the user has not answered individually — only do that when they explicitly say the same order applies everywhere.')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      // Only affects how this server WRITES vouchers, and persists a setting; neither belongs in read-only mode.
      if (process.env.READONLY_MODE === 'true') {
        auditLog('set-entry-order', args, 'denied', Date.now() - start);
        return errorResult('READONLY');
      }
      try {
        const cfgPath = entryOrderConfigPath();
        const updated = applyEntryOrderChoice(readEntryOrderConfig(cfgPath), args.order, args.voucherType);
        try {
          fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
          atomicWriteFile(cfgPath, JSON.stringify(updated, null, 2) + '\n');
        } catch (err) {
          auditLog('set-entry-order', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', {
            message: `Could not write ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`,
            remedy: `Set a blanket default instead by adding ENTRY_ORDER=${args.order} to the server's .env and restarting. (Per-type answers need this file to be writable.)`,
            retryable: false,
          });
        }
        auditLog('set-entry-order', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({
          scope: args.voucherType ? `${args.voucherType} vouchers only` : 'every voucher type without its own answer',
          entryOrder: args.order,
          persistedTo: cfgPath,
          byVoucherType: updated.byVoucherType,
          default: updated.default,
          appliesFrom: 'the next voucher written',
          note: 'Vouchers already in Tally are unchanged — this only affects how new ones are written.'
        }) }] };
      } catch (err) {
        auditLog('set-entry-order', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'set-entry-order failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'status',
    {
      title: 'Status',
      description: `Authoritative one-shot health/usability check for this Tally MCP server. Returns a stable five-field contract: { tallyReachable, agentAlive, activeCompany, edition, readonly }, and also { machine, company, companyId, tallyRunning, xmlServer, tallyLocation, guiAvailable, guiUnavailableReason?, busy? }. machine + companyId identify WHICH books answered: record them in a client's instruction sheet, and before the first write in a session compare them with the sheet — on a mismatch STOP and ask the user (the same account may be used on two PCs, each with its own Tally). xmlServer is 'answering', 'not-answering' (Tally open, connection off or a dialog blocking it) or 'tally-closed'. guiAvailable=false means screen actions will be refused (PC locked, session disconnected, other Windows user); posting and reports still work. busy names another AI window currently using Tally. Plus { tallyProblem: { message, remedy } } whenever tallyReachable is false — RELAY THAT REMEDY TO THE USER VERBATIM, it contains the exact Tally menu path they need and is written for a non-technical reader. Also returns { entryOrder }: when entryOrder.configured is false, ASK THE USER the question in entryOrder.action BEFORE attempting any voucher write — writes are refused until it is answered. Both liveness probes are retried briefly so a single transient blip doesn't flip the reported state. Call this to answer "is this usable right now, and in what mode?" instead of stitching list-loaded-companies + open-company-debug. Use open-company-debug for the verbose troubleshooting dump (paths, files, agent version, XML sample).`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const { tallyReachable, agentAlive, agentBusy } = await probeLiveness();
        const status: Record<string, unknown> = {
          tallyReachable,
          agentAlive,
          activeCompany: activeCompany || null,
          edition: getTallyEdition(),
          readonly: process.env.READONLY_MODE === 'true'
        };
        // A bare `tallyReachable: false` is the single least useful thing this server can say. It is
        // also the FIRST thing a new user ever sees, because callers are told to check status before
        // anything else — and the commonest reason it is false is not a fault at all, it is that
        // Tally ships with its data connection switched off and nobody told the user to turn it on.
        // Attach the diagnosis and the click-path so the caller can relay something actionable.
        if (!tallyReachable) status.tallyProblem = isRemoteTallyHost()
          ? { message: `Tally on ${process.env.TALLY_HOST} is not answering.`, remedy: `Check that Tally is open on that computer with its connection switched on, and that this PC can reach it on port ${process.env.TALLY_PORT || 9000} (firewall). ${TALLY_CONNECTIVITY_STEPS}` }
          : describeTallyUnreachable();
        Object.assign(status, await probeEnvironment(tallyReachable, agentAlive, agentBusy));
        // Reported ALWAYS, not only when unset: a caller that has already written vouchers this
        // session should still be able to see which way round they are going without asking again.
        // The whole map, because "is this configured?" now has a per-type answer. A caller about to
        // write a Receipt needs to know whether Receipt is answered, not whether anything is.
        const eoCfg = readEntryOrderConfig();
        status.entryOrder = {
          byVoucherType: eoCfg.byVoucherType ?? {},
          default: eoCfg.default ?? resolveEntryOrder().order ?? null,
          hasBlanketDefault: !!eoCfg.default || resolveEntryOrder().configured,
          builtInDefaults: BUILT_IN_ENTRY_ORDER,
          note: 'byVoucherType holds what the USER chose and always wins. builtInDefaults are ours, used only where the user has chosen nothing — they write without asking but the write result carries entryOrderNote to relay. Any type in NEITHER list, with no blanket default, is REFUSED on write: ask which side should lead for that type, then call set-entry-order. The answer may differ per type.'
        };
        auditLog('status', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson(status, null, 2) }] };
      } catch (err) {
        auditLog('status', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'status failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'get-context',
    {
      title: 'Get Context',
      description: `One-shot environment + requirements snapshot: { edition, readonly, activeCompany, agentAlive, tallyReachable, requirements, machine, company, companyId, tallyRunning, xmlServer, tallyLocation, guiAvailable }, plus { tallyProblem: { message, remedy } } when tallyReachable is false — relay that remedy to the user verbatim. Also returns { entryOrder }; when configured is false, ask the user and save it with set-entry-order before writing any voucher. Wraps status (live liveness, retried) and adds the static list of external requirements so a fresh agent can learn what must be running before it can load a company — without triggering a failure first.`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const { tallyReachable, agentAlive, agentBusy } = await probeLiveness();
        const context: Record<string, unknown> = {
          edition: getTallyEdition(),
          readonly: process.env.READONLY_MODE === 'true',
          activeCompany: activeCompany || null,
          agentAlive,
          tallyReachable,
          requirements: getTallyRequirements()
        };
        if (!tallyReachable) context.tallyProblem = isRemoteTallyHost()
          ? { message: `Tally on ${process.env.TALLY_HOST} is not answering.`, remedy: `Check that Tally is open on that computer with its connection switched on, and that this PC can reach it on port ${process.env.TALLY_PORT || 9000} (firewall). ${TALLY_CONNECTIVITY_STEPS}` }
          : describeTallyUnreachable();
        Object.assign(context, await probeEnvironment(tallyReachable, agentAlive, agentBusy));
        const ctxCfg = readEntryOrderConfig();
        context.entryOrder = {
          byVoucherType: ctxCfg.byVoucherType ?? {},
          default: ctxCfg.default ?? resolveEntryOrder().order ?? null,
          hasBlanketDefault: !!ctxCfg.default || resolveEntryOrder().configured,
          builtInDefaults: BUILT_IN_ENTRY_ORDER,
          note: 'byVoucherType holds what the USER chose and always wins. builtInDefaults are ours, used where the user has chosen nothing. A type in neither, with no blanket default, is REFUSED on write — ask, then call set-entry-order.'
        };
        auditLog('get-context', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson(context, null, 2) }] };
      } catch (err) {
        auditLog('get-context', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'get-context failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'get-period',
    {
      title: 'Get Period',
      description: `Returns the active company's period so you never have to infer valid dates: { company, fyFrom, fyTo, booksFrom, currentDate, lastEntryDate, fyToInferred }. fyFrom/fyTo are the financial year (ISO YYYY-MM-DD); booksFrom is the books-beginning date (the earliest valid voucher date — may be later than fyFrom if the company started mid-year); currentDate is Tally's working date; lastEntryDate is the most recent voucher's date. fyToInferred=true means Tally left the FY-end blank (ongoing year) and it was computed as fyFrom + 1 year − 1 day. Call this before posting a voucher (date it inside booksFrom..fyTo) or running a report, instead of guessing dates or reading them off a screenshot. Pass targetCompany to query a specific loaded company; defaults to the active company.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('Exact loaded-company name to query. Defaults to the active company.')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        if (!(await pingTally(4000))) {
          auditLog('get-period', args, 'error', Date.now() - start);
          // Diagnose rather than restate the symptom: say whether Tally is closed, open but not
          // serving, or ambiguous, and give the click-path for the one that applies.
          const diag = describeTallyUnreachable();
          return errorResult('TALLY_DOWN', { ...diag, logs: 'pingTally failed before get-period.' });
        }
        const company = (args.targetCompany && args.targetCompany.trim()) || activeCompany || null;
        const period = await fetchCompanyPeriod(company);
        if (!period.company && !period.fyFrom) {
          auditLog('get-period', args, 'error', Date.now() - start);
          return errorResult('COMPANY_NOT_FOUND', {
            message: company
              ? `No period returned for company "${company}" — is it loaded?`
              : 'No active company, and no targetCompany was given.',
            remedy: 'Load a company (load-company / load-company-by-alias) or pass targetCompany, then retry.'
          });
        }
        auditLog('get-period', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson(period, null, 2) }], structuredContent: period };
      } catch (err) {
        auditLog('get-period', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'get-period failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'tally-raw-xml-probe',
    {
      title: 'Tally Raw XML Probe (debug only)',
      description: `Posts a raw XML envelope to the Tally XML server and returns the raw response — bypasses all wrapper logic. Used for protocol reverse-engineering and undocumented verb discovery. NOT for normal use; the wrapped tools (list-master, trial-balance, etc.) construct XML safely. Disabled unless TALLY_DEBUG_XML=1 is set in the server env. Read-only by default: anything other than a single plain Export request (Import Data/Alter/Delete, an unknown or missing verb) is refused unless allowWrite=true is passed explicitly. The whole tool is refused when READONLY_MODE=true.`,
      inputSchema: {
        xml: z.string().describe('raw XML envelope to POST to the Tally XML server. Standard structure: <ENVELOPE><HEADER>...</HEADER><BODY>...</BODY></ENVELOPE>.'),
        label: z.string().optional().describe('optional label included in the audit log so probes can be correlated to experiment notes (e.g. "H1-import-variant").'),
        allowWrite: z.boolean().optional().describe('explicit opt-in required to POST a mutating envelope (TALLYREQUEST other than Export, i.e. Import/Alter/Delete). Defaults to false — without it, non-Export verbs are refused so a prompt-injected caller cannot silently mutate Tally data.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const verb = parseTallyRequestVerb(args.xml);
      // Log the full XML for this debug/write primitive so any mutation is auditable.
      const auditArgs = { xmlLength: args.xml.length, label: args.label, verb, xml: args.xml };
      // Read-only by default, and never a write in READONLY_MODE. Only a single plain Export
      // request counts as a read; anything else (including a missing or unrecognised verb) is a
      // write and needs allowWrite — see rawXmlProbeGate.
      const gate = rawXmlProbeGate(args.xml, args.allowWrite);
      if (!gate.allowed) {
        auditLog('tally-raw-xml-probe', auditArgs, 'denied', Date.now() - start);
        return errorResult(gate.code, { message: gate.message, remedy: gate.remedy, retryable: false });
      }
      try {
        const resp = await postTallyXML(args.xml);
        auditLog('tally-raw-xml-probe', { ...auditArgs, respLength: resp.length }, 'success', Date.now() - start);
        const cap = 50000;
        const body = resp.length > cap ? `${resp.slice(0, cap)}\n\n[TRUNCATED — full length ${resp.length} chars]` : resp;
        return {
          content: [{ type: 'text', text: `[response: ${resp.length} chars in ${Date.now() - start}ms${args.label ? `, label="${args.label}"` : ''}]\n\n${body}` }]
        };
      } catch (err) {
        auditLog('tally-raw-xml-probe', auditArgs, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'tally-raw-xml-probe failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'list-loaded-companies',
    {
      title: 'List Loaded Companies',
      description: `lists companies currently loaded in Tally Prime (i.e. accessible right now without an open-company call). Use this before set-active-company to confirm the target is loaded. Different from list-companies, which enumerates company folders on disk regardless of whether they are loaded. NOTE: on Silver edition (TALLY_EDITION=silver), Tally allows only one company resident at any time — this list will have at most 1 entry. On Gold, multiple entries can coexist.`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const names = await listLoadedCompanies();
        if (names.length === 0) {
          auditLog('list-loaded-companies', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: 'No companies are currently loaded in Tally. Use open-company to load one.' }] };
        }
        const tsv = 'name\tactive\n' + names.map(n => `${n}\t${activeCompany && n.toLowerCase() === activeCompany.toLowerCase() ? 'yes' : 'no'}`).join('\n');
        auditLog('list-loaded-companies', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: tsv }] };
      } catch (err) {
        auditLog('list-loaded-companies', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'list-loaded-companies failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'set-active-company',
    {
      title: 'Set Active Company',
      description: `sets the active company for subsequent tool calls without invoking the Tally UI. Cheap pointer flip — use this to switch between companies that are already loaded in Tally (e.g. for cross-referencing subsidiaries). Verifies the company is actually loaded via SVCURRENTCOMPANY probe; returns an error suggesting open-company if not. After this succeeds, every subsequent tool call automatically targets this company unless targetCompany is specified explicitly.`,
      inputSchema: {
        companyName: z.string().max(256).describe('exact company name as shown in Tally. Use list-loaded-companies to see what is currently loaded.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        // Tier 1: exact match against the authoritative loaded-companies list.
        // Case-insensitive + whitespace-normalized so hidden chars (NBSP, CR,
        // trailing whitespace) don't cause false negatives. This is what closes
        // the "user confirms the suggested name but still gets a fuzzy loop"
        // bug: when fuzzy Tier 3 suggests "ROSS COMPUTER PVT. LTD." and the
        // user re-calls with that exact string, this tier matches and accepts.
        const normalize = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
        const requestedNorm = normalize(args.companyName);
        const loaded = await listLoadedCompanies();
        const exactInLoaded = loaded.find(n => normalize(n) === requestedNorm);
        if (exactInLoaded) {
          activeCompany = exactInLoaded;
          auditLog('set-active-company', args, 'success', Date.now() - start);
          return {
            content: [{ type: 'text', text: `Active company set to "${exactInLoaded}". Subsequent tools will target this company unless targetCompany is specified explicitly.` }]
          };
        }

        // Tier 2: SVCURRENTCOMPANY probe — useful if listLoadedCompanies is
        // momentarily out of sync with Tally's actual current-company pointer.
        if (await verifyCompanyLoaded(args.companyName)) {
          activeCompany = args.companyName;
          auditLog('set-active-company', args, 'success', Date.now() - start);
          return {
            content: [{ type: 'text', text: `Active company set to "${args.companyName}". Subsequent tools will target this company unless targetCompany is specified explicitly.` }]
          };
        }

        // Tier 3: fuzzy match against the loaded list.
        // We DO NOT auto-resolve — risk of running tools against the wrong
        // company if the fuzzy match guesses wrong. Instead, surface the
        // closest candidate(s) so the caller (or the LLM) can confirm and
        // re-call set-active-company with the exact name (which Tier 1 will
        // then accept via normalized comparison).
        const closest = findMatchingLoadedCompany(args.companyName, loaded);
        auditLog('set-active-company', args, 'denied', Date.now() - start);

        if (closest) {
          // Fuzzy match found — surface the closest name as a suggested remedy.
          return errorResult('COMPANY_NOT_FOUND', {
            message: `Company "${args.companyName}" was not found as an exact match. Did you mean "${closest}"?`,
            remedy: `Re-call set-active-company with the EXACT name: set-active-company(companyName: "${closest}").`,
            logs: `Other companies currently loaded:\n${loaded.map(n => `  - "${n}"`).join('\n')}`,
          });
        }

        if (loaded.length === 0) {
          return errorResult('COMPANY_NOT_FOUND', { message: `Company "${args.companyName}" not found and no companies are currently loaded in Tally.`, remedy: 'Use open-company or load-company-by-alias to load one first.' });
        }

        // No fuzzy match either — surface the loaded list as context.
        return errorResult('COMPANY_NOT_FOUND', {
          message: `Company "${args.companyName}" not found in Tally — and no fuzzy match was close enough to suggest.`,
          remedy: 'Re-call set-active-company with one of the loaded names (exact), or use open-company to load a different one.',
          logs: `Companies currently loaded:\n${loaded.map(n => `  - "${n}"`).join('\n')}`,
        });
      } catch (err) {
        auditLog('set-active-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'set-active-company failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'load-company',
    {
      title: 'Load Company (via Tally Restart)',
      description: `loads a company into Tally Prime by editing tally.ini and restarting Tally. Use this when the target company is NOT in list-loaded-companies. Slow (~10-30s for restart) but reliable — Tally has no XML primitive for loading from disk, so a restart is the only option. Accepts either a folder ID (e.g. "100000") or a company name (e.g. "Ross Industries"); resolves names by reading Company.900 from each folder. If multiple folders share a name, returns an ambiguity error listing folder IDs so you can re-call with the specific ID. EDITION-AWARE: on Silver (set TALLY_EDITION=silver), this is always a SWAP — the new company replaces any current one (Silver allows only one company resident). On Gold (TALLY_EDITION=gold), additive by default; pass replace=true to force a swap. RESTART CONFIRMATION: the restart discards any unsaved entry open in Tally, so a call without confirmRestart: true changes nothing and returns RESTART_NEEDS_CONFIRMATION — ask the user, and only on their yes call again with confirmRestart: true. Even then it refuses with USER_ACTIVE if someone used the keyboard or mouse on the Tally PC in the last minute, and the person at the PC gets a 10-second countdown they can cancel (RESTART_CANCELLED_BY_USER). If the company is already loaded, nothing is restarted. Requires the GUI agent (tally-gui-agent-v2.ps1) running in the user's interactive session — the tool pings it before doing anything destructive and refuses to kill Tally if the agent is unreachable. After the restart, the tool verifies the requested company actually appears in the loaded list. CREDENTIAL HANDLING: if Tally's auto-load fails because the company is password-protected (common with Edit Log boxes — Tally drops to Select Company because it can't bypass the credential prompt), pass userName + password and the tool will use the GUI agent to deterministically keystroke through the Select Company → credentials prompt → Gateway sequence. Credentials are filtered from audit logs.`,
      inputSchema: {
        company: z.string().describe('folder ID (digits only, e.g. "100000") OR company name as stored in Company.900 (e.g. "Ross Industries"). Use list-companies to see both.'),
        waitTimeoutSec: z.number().optional().describe('seconds to wait for the Tally XML server to come back up after restart. Default 60, at most 300.'),
        replace: z.boolean().optional().describe('if true, only this company is loaded — all other Load= lines are removed from tally.ini. Default false (additive).'),
        dataPath: z.string().optional().describe('override the data path to scan for company folders. By default, this is read from tally.ini\'s Data= directive (the same path Tally itself uses). Pass this only when you know the data lives somewhere different — e.g. a backup folder or a secondary drive.'),
        userName: z.string().optional().describe('Tally username for the company (if user-based security is enabled). Used by the GUI agent to keystroke through the credential prompt when auto-load is blocked by Tally\'s login dialog. Filtered from audit logs.'),
        password: z.string().optional().describe('Tally password for the company. Filtered from audit logs. Lives in the IPC file briefly during the call (~5s) — acceptable on a single-user box, document carefully if multi-user.'),
        confirmRestart: z.boolean().optional().describe('REQUIRED to actually restart Tally. Without it the call only previews and returns RESTART_NEEDS_CONFIRMATION. Set it to true ONLY after asking the user "Tally will close and reopen to load the company; anyone entering data in Tally will lose unsaved work. Shall I go ahead?" and they said yes.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const logs: string[] = [];
      const company = args.company;
      // Bounded so the whole restart, which holds the machine lock, stays inside the lock's hard ceiling
      // (lockMaxHoldMs): past it, another window may take the lock over mid-restart.
      const waitTimeoutSec = Math.min(Math.max(0, args.waitTimeoutSec ?? 60), LOAD_COMPANY_MAX_WAIT_SEC);
      const timeoutMs = waitTimeoutSec * 1000;
      const edition = getTallyEdition();
      // Silver allows only one company resident, so any "add" semantics are meaningless — force replace.
      const replace = edition === 'silver' ? true : !!args.replace;
      const tallyIniPath = process.env.TALLY_INI_PATH || 'C:\\Program Files\\TallyPrimeEditLog\\tally.ini';
      const tallyExePath = process.env.TALLY_EXE_PATH || 'C:\\Program Files\\TallyPrimeEditLog\\tally.exe';
      try {
        if (!fs.existsSync(tallyIniPath)) {
          auditLog('load-company', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `tally.ini not found at ${tallyIniPath}.`, remedy: 'Set the TALLY_INI_PATH env var if it lives elsewhere.', retryable: false });
        }
        if (!fs.existsSync(tallyExePath)) {
          auditLog('load-company', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `tally.exe not found at ${tallyExePath}.`, remedy: 'Set the TALLY_EXE_PATH env var if it lives elsewhere.', retryable: false });
        }

        // Resolve data path: explicit override > tally.ini Data= > env var > built-in default.
        // Tally.ini is the canonical source — Tally itself reads from there.
        const ini = fs.readFileSync(tallyIniPath, 'utf-8');
        const iniDataPath = parseTallyIniDataPath(ini);
        const tallyDataPath = args.dataPath
          || iniDataPath
          || process.env.TALLY_DATA_PATH
          || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const dataPathSource = args.dataPath ? 'argument'
          : iniDataPath ? 'tally.ini'
          : process.env.TALLY_DATA_PATH ? 'TALLY_DATA_PATH env'
          : 'built-in default';

        // Resolve company input → folder id
        const folders = scanCompanyFolders(tallyDataPath);
        const resolved = resolveCompanyInput(company, folders);
        if (resolved.kind === 'not-found') {
          auditLog('load-company', args, 'error', Date.now() - start);
          const list = resolved.available.length === 0
            ? '(no folders found in data path)'
            : resolved.available.map(f => `  ${f.folder}\t${f.name || '(no name)'}`).join('\n');
          return errorResult('COMPANY_NOT_FOUND', {
            message: `Company "${company}" not found. Data path: ${tallyDataPath} (from ${dataPathSource}).`,
            remedy: 'Provide an exact folder id (digits) or a name matching Company.900 exactly; pass dataPath="<absolute path>" if the data lives elsewhere.',
            logs: `Available folders:\n${list}`,
          });
        }
        if (resolved.kind === 'ambiguous') {
          auditLog('load-company', args, 'error', Date.now() - start);
          const list = resolved.matches.map(f => `  ${f.folder}\t${f.name}`).join('\n');
          return errorResult('AMBIGUOUS', {
            message: `Multiple companies match the name "${company}".`,
            remedy: `Re-call load-company with the specific folder id (e.g. company: "${resolved.matches[0].folder}") to disambiguate.`,
            logs: list,
          });
        }
        const companyId = resolved.folderId;
        logs.push(`[load-company] input="${company}" matchedBy=${resolved.matchedBy} folderId=${companyId} companyName="${resolved.companyName}" edition=${edition} replace=${replace}${edition === 'silver' && args.replace === false ? ' (Silver: replace forced true)' : ''}`);
        logs.push(`  tallyIni=${tallyIniPath}`);
        logs.push(`  dataPath=${tallyDataPath} (source: ${dataPathSource})`);

        // Pre-flight: confirm the GUI agent is alive BEFORE we kill Tally. If we kill without an agent
        // to bring it back, the box is left in a worse state than it started.
        const agentWatchDir = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        logs.push('  Pinging GUI agent (must be alive before we kill Tally)...');
        const agentPing = await pingGuiAgent(agentWatchDir, 4, logs);
        const pingBusyLc = pingBusyError(agentPing);
        if (pingBusyLc) {
          auditLog('load-company', args, 'denied', Date.now() - start);
          return pingBusyLc;
        }
        if (!agentPing.alive) {
          auditLog('load-company', args, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', {
            message: `GUI agent did not respond at ${agentWatchDir}. Refusing to kill Tally without confirming we can restart it.`,
            logs: logs.join('\n'),
          });
        }
        // Version handshake: refuse to call select-and-unlock-company / start-tally on an agent that
        // predates the IPC fields they rely on. Better to fail fast here than silently mis-key
        // credentials into a stale agent. (issue #15 - option D)
        if (!agentPing.versionOk) {
          auditLog('load-company', args, 'error', Date.now() - start);
          const reportedVersion = agentPing.agentVersion ?? '(none reported)';
          return errorResult('AGENT_TOO_OLD', {
            message: `GUI agent is alive but reports version ${reportedVersion}, which is older than the required minimum ${REQUIRED_AGENT_VERSION}. The agent on disk has been updated by a deploy but the running process is stale.`,
            logs: logs.join('\n'),
          });
        }
        logs.push(`    GUI agent is alive (version ${agentPing.agentVersion ?? '(unknown)'}).`);

        // Already resident: there is nothing to gain from closing Tally (#25) — but only when the resident
        // company is provably THIS folder, not merely one with the same name (see decideAlreadyLoaded).
        const alreadyLoaded = await listLoadedCompanies();
        const targetName = resolved.companyName.trim().toLowerCase();
        const residentByName = targetName ? alreadyLoaded.find(n => n.trim().toLowerCase() === targetName) : undefined;
        if (residentByName) {
          const residentId = await fetchCompanyIdentity(residentByName);
          const decision = decideAlreadyLoaded({
            folderId: companyId, folderName: resolved.companyName, folders, loaded: alreadyLoaded, replace,
            residentNumber: residentId.companyNumber,
            scannedTallysDataPath: !args.dataPath || (!!iniDataPath && path.resolve(args.dataPath).toLowerCase() === path.resolve(iniDataPath).toLowerCase()),
          });
          if (decision.skip) {
            activeCompany = decision.resident;
            logs.push(`  Already loaded (matched by ${decision.via}); not restarting.`);
            auditLog('load-company', args, 'success', Date.now() - start);
            return { content: [{ type: 'text', text: toolJson({ success: true, alreadyLoaded: true, restarted: false, activeCompany: decision.resident, folderId: companyId, note: 'The company is already open in Tally, so Tally was not restarted.' }) }] };
          }
          logs.push(`  "${residentByName}" is loaded, but a restart is still needed: ${decision.reason}.`);
        }

        // Restart gate (#25): explicit confirmation from the user, and nobody at the keyboard. The agent
        // judges "a person was active" against the restart threshold, not its own 5 s default, and
        // leaves its own keystrokes out of it.
        const minIdleSec = restartUserIdleSec();
        const gateCompany = resolved.companyName || company;
        const gateRefusal = (decision: Exclude<RestartGateDecision, { proceed: true }>, messageSuffix = '') => errorResult(decision.code, {
          message: decision.message + messageSuffix,
          ...(decision.remedy ? { remedy: decision.remedy } : {}),
          extra: { company: gateCompany, folderId: companyId, ...(decision.idleMs !== undefined ? { idleMs: decision.idleMs } : {}) },
        });
        if (args.confirmRestart === true) {
          const idle = await queryIdleStatus(agentWatchDir, logs, minIdleSec);
          // Another window took the screen since the ping: say BUSY now rather than at the lock.
          if (idle.busy) {
            auditLog('load-company', args, 'denied', Date.now() - start);
            return errorResult('BUSY', { message: idle.busy.message, extra: { retryAfterSec: idle.busy.retryAfterSec, holderTool: idle.busy.holderTool } });
          }
          const gateDecision = decideRestartGate({ confirmRestart: true, ...idle, minIdleSec, company: gateCompany });
          if (!gateDecision.proceed) {
            auditLog('load-company', args, 'denied', Date.now() - start);
            return gateRefusal(gateDecision);
          }
        } else {
          const gateDecision = decideRestartGate({ confirmRestart: args.confirmRestart, idleMs: null, minIdleSec, company: gateCompany });
          if (!gateDecision.proceed) {
            auditLog('load-company', args, 'dryrun', Date.now() - start);
            return gateRefusal(gateDecision);
          }
        }

        // From here on Tally is restarted. Hold the machine-wide lock (#26) for the whole restart so no
        // other AI window drives the screen or posts while Tally goes away, and raise the "reopening
        // Tally" frame (#22). The countdown runs inside the lock so nothing sneaks in during it.
        try {
          return await withMachineLock('load-company', 'load', () => withActivity('loading', 'load-company', async () => {
            // An XML write from another window (or another request in this one) may have passed its load
            // check just before we took the lock; it is still on the wire and killing Tally now would
            // leave its outcome unknown. The lock stops new writes, so wait for those already in flight
            // to finish (see write-inflight.mts). This runs BEFORE the countdown and before tally.ini is
            // touched: the countdown's end then lines up with the restart, and giving up here leaves nothing to
            // undo. The lock is already held, so no new write can start during the countdown.
            const writing = await waitForInflightWrites({ maxWaitMs: LOAD_WAIT_FOR_WRITES_MS });
            if (writing.length) {
              auditLog('load-company', args, 'denied', Date.now() - start);
              return errorResult('BUSY', {
                message: `An XML write to Tally is still in progress (${writing.length}, from another AI window or another request in this one), so Tally was not restarted. Nothing was changed.`,
                remedy: 'Wait a few seconds and call load-company again (still with confirmRestart: true; the user already agreed).',
                extra: { retryAfterSec: 10, holderTool: writing[0]!.tool, company: resolved.companyName || company },
              });
            }
            logs.push('  No XML writes in flight; safe to restart Tally.');

            const countdown = await runRestartCountdown('load-company', resolved.companyName || company);
            if (countdown === 'cancelled') {
              auditLog('load-company', args, 'denied', Date.now() - start);
              return errorResult('RESTART_CANCELLED_BY_USER', { extra: { company: resolved.companyName || company } });
            }
            // The keyboard check above ran before the lock and the countdown. With no tray running (or
            // nobody looking at it) the countdown just elapses, and someone may have sat down and started
            // an entry meanwhile: check again, right before anything is changed. Not after "Restart
            // now": that click is itself mouse input from the person at the PC, who has said go.
            if (countdown === 'elapsed') {
              const again = await queryIdleStatus(agentWatchDir, logs, minIdleSec);
              // Inside our own lock a probe only comes back busy if that lock was taken over (judged stale)
              // by another window, which may now be driving the screen. Stop: never restart Tally unguarded.
              if (again.busy) {
                auditLog('load-company', args, 'denied', Date.now() - start);
                return errorResult('BUSY', {
                  message: 'Another AI window took over the Tally screen during the restart countdown, so Tally was not restarted. Nothing has been changed.',
                  remedy: 'Wait for it to finish, then call load-company again (still with confirmRestart: true; the user already agreed).',
                  extra: { retryAfterSec: 30, company: resolved.companyName || company },
                });
              }
              const recheck = decideRestartGate({ confirmRestart: true, ...again, minIdleSec, company: gateCompany });
              if (!recheck.proceed) {
                auditLog('load-company', args, 'denied', Date.now() - start);
                return gateRefusal(recheck, ' (Checked again at the end of the restart countdown; nothing has been changed.)');
              }
            }


            const currentLoads = parseTallyIniLoads(ini);
            logs.push(`  Current Load= entries: ${currentLoads.length === 0 ? '(none)' : currentLoads.join(', ')}`);

            const newLoads = replace ? [companyId] : Array.from(new Set([...currentLoads, companyId]));
            const noChange = newLoads.length === currentLoads.length && newLoads.every((id, i) => id === currentLoads[i]);

            if (!noChange) {
              const updated = rewriteTallyIniLoads(ini, newLoads);
              atomicWriteFile(tallyIniPath, updated);
              logs.push(`  Updated tally.ini Load= to: ${newLoads.join(', ')}`);
            } else {
              logs.push('  tally.ini already has the requested Load= entries — skipping rewrite.');
            }

            // Stop Tally — BY PID, never by image name.
            //
            // This used to be `taskkill /F /IM tally.exe`. /IM matches on the image name, so on any
            // machine running more than one Tally (an old version kept open for a closed financial
            // year, say) asking to load a company force-killed EVERY instance, discarding whatever
            // unsaved voucher was open in the others. That is data loss, from a tool the user thinks
            // of as "open a company".
            //
            // Kill only the instance we actually read from, and if we cannot identify it, do not kill
            // anything: a restart we cannot aim is worse than no restart.
            const target = resolveTallyInstance();
            if (!target.ok) {
              auditLog('load-company', args, 'error', Date.now() - start);
              return errorResult('PRECONDITION_FAILED', {
                message: `Refusing to restart Tally: ${target.reason} load-company force-closes Tally, so it will not run without knowing exactly which instance to close.`,
                remedy: `${target.remedy} Or use switch-company, which changes the resident company through Tally's own Select Company screen and never restarts anything.`,
                logs: logs.join('\n'),
              });
            }
            logs.push(`  Stopping Tally (pid ${target.pid}, identified via ${target.via})...`);
            try {
              execSync(`taskkill /F /PID ${target.pid}`, { timeout: 10000, windowsHide: true });
              logs.push('    Tally stopped.');
            } catch (err: any) {
              // Non-zero also covers "already gone", which is fine — we wanted it stopped.
              logs.push(`    taskkill: ${String(err?.stderr || err?.message || err).trim().split('\n')[0]} (proceeding)`);
            }
            await sleep(2000);

            // Start Tally via the GUI agent IPC. The MCP service typically runs in Windows Session 0 (no desktop),
            // so it can't spawn GUI apps directly. The agent (tally-gui-agent-v2.ps1) runs in the interactive
            // user session and does the Start-Process on our behalf.
            // The agent's watch directory comes from TALLY_DATA_PATH env (same as the agent's startup logic) —
            // it must match what the agent is watching, NOT what tally.ini's Data= says (those can differ).
            logs.push(`  Starting Tally via GUI agent (${tallyExePath})...`);
            const agentResp = await callGuiAgent('start-tally', { exePath: tallyExePath, waitSec: 30 }, 35, agentWatchDir, logs);
            if (!agentResp) {
              logs.push('    GUI agent did not respond — is tally-gui-agent-v2.ps1 running in the user session?');
            } else if (agentResp.status !== 'success') {
              logs.push(`    GUI agent reported failure: ${agentResp.message}`);
            } else {
              logs.push(`    GUI agent reports Tally window detected.`);
            }

            // Poll XML server until ready (or timeout)
            logs.push(`  Polling Tally XML server (timeout ${waitTimeoutSec}s${(args.waitTimeoutSec ?? 60) > waitTimeoutSec ? `, capped from ${args.waitTimeoutSec}s` : ''})...`);
            const ready = await waitForTallyReady(timeoutMs, logs);
            if (!ready) {
              auditLog('load-company', args, 'error', Date.now() - start);
              return errorResult('TALLY_DOWN', {
                message: 'Tally was restarted but never answered on its data connection.',
                remedy:
                  `The most likely cause on a new setup is that the connection is switched off — it is off by ` +
                  `default in a fresh Tally, and restarting does not turn it on. ${TALLY_CONNECTIVITY_STEPS} ` +
                  `(Engineering note: if this server runs as a Session 0 service, Tally has no desktop there and ` +
                  `will never show a window — the GUI agent must launch it in the user session.)`,
                logs: logs.join('\n'),
              });
            }

            // Verify load: Tally silently skips auto-load when data is missing/empty or password-protected,
            // so XML reachability alone isn't proof of success. We need the requested company to appear in the loaded list.
            const expectedName = resolved.companyName.trim();
            let loaded = await listLoadedCompanies();
            if (expectedName && !loaded.some(n => n.toLowerCase() === expectedName.toLowerCase())) {
              await sleep(2000);
              loaded = await listLoadedCompanies();
            }
            logs.push(`  Loaded companies after restart: ${loaded.length === 0 ? '(none)' : loaded.join(', ')}`);

            let verified = expectedName
              ? loaded.some(n => n.toLowerCase() === expectedName.toLowerCase())
              : loaded.length > 0;

            // Credential fallback: if auto-load failed AND credentials were provided, ask the GUI agent
            // to keystroke through the Select Company dialog + credential prompt. This handles user-based
            // security where Tally drops to Select Company because the credential dialog blocked auto-load.
            if (!verified && (args.userName || args.password)) {
              logs.push('  Auto-load did not complete — likely blocked by credential prompt. Trying keystroke fallback via GUI agent...');
              const unlockResp = await callGuiAgent(
                'select-and-unlock-company',
                { companyId, userName: args.userName || '', password: args.password || '' },
                20,
                agentWatchDir,
                logs
              );
              const refusedUnlockLc = agentErrorResult(unlockResp, logs);
              if (refusedUnlockLc) {
                // Tally has already been restarted at this point; say so alongside the refusal.
                auditLog('load-company', args, 'denied', Date.now() - start);
                logs.push('    Tally was restarted, but the login keystrokes were not sent. Retry load-company with the same credentials once the PC is free.');
                return agentErrorResult(unlockResp, logs)!;
              }
              if (!unlockResp || unlockResp.status !== 'success') {
                logs.push(`    GUI agent reported: ${unlockResp ? unlockResp.message : 'no response'}`);
              }
              // Re-verify after keystrokes settle
              await sleep(3000);
              loaded = await listLoadedCompanies();
              logs.push(`  Loaded companies after keystroke fallback: ${loaded.length === 0 ? '(none)' : loaded.join(', ')}`);
              verified = expectedName
                ? loaded.some(n => n.toLowerCase() === expectedName.toLowerCase())
                : loaded.length > 0;
            }

            if (!verified) {
              auditLog('load-company', args, 'error', Date.now() - start);
              const hint = (args.userName || args.password)
                ? 'Even with credentials, the company did not load. Verify the username/password are correct, and that the company is reachable via Alt+F3 → type id → Enter manually.'
                : 'If the company is password-protected, retry with userName and password arguments to use the keystroke fallback.';
              return errorResult('PASSWORD_REQUIRED', {
                message: `Tally restarted but the requested company is not in the loaded list. ${hint}`,
                logs: logs.join('\n'),
              });
            }

            // Pick activeCompany: prefer the verified name match; fall back to the only loaded company on Silver/single-load setups.
            if (expectedName && loaded.some(n => n.toLowerCase() === expectedName.toLowerCase())) {
              activeCompany = loaded.find(n => n.toLowerCase() === expectedName.toLowerCase()) || expectedName;
            } else if (loaded.length === 1) {
              activeCompany = loaded[0];
            }
            if (activeCompany) logs.push(`  Set activeCompany = "${activeCompany}".`);

            auditLog('load-company', args, 'success', Date.now() - start);
            return {
              content: [{ type: 'text', text: logs.join('\n') + `\n\nTally is back up with ${loaded.length} loaded company/companies (edition: ${edition}). Active company: ${activeCompany || '(unset)'}.` }]
            };
          }));
        } catch (lockErr) {
          if (!(lockErr instanceof MachineBusyError)) throw lockErr;
          auditLog('load-company', args, 'denied', Date.now() - start);
          return errorResult('BUSY', { message: lockErr.message, extra: { retryAfterSec: lockErr.retryAfterSec, holderTool: lockErr.holder?.tool ?? null } });
        }
      } catch (err) {
        auditLog('load-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `load-company failed: ${err}`, logs: logs.join('\n') });
      }
    }
  );

  mcpServer.registerTool(
    'list-master',
    {
      title: 'List Masters',
      description: `fetches list of masters from Tally Prime collection e.g. group, ledger, vouchertype, unit, godown, stockgroup, stockitem, costcategory, costcentre, attendancetype, company, currency, gstin, gstclassification returns output in tab separated format`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        collection: z.enum(['group', 'ledger', 'vouchertype', 'unit', 'godown', 'stockgroup', 'stockitem', 'costcategory', 'costcentre', 'attendancetype', 'company', 'currency', 'gstin', 'gstclassification'])
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map<string, any>([['collection', args.collection]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('list-master', inputParams);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ count: rowCount(resp.data), rows: jsonToTSV(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'search-master',
    {
      title: 'Search Masters',
      description: `Like list-master but filtered by a plain case-insensitive substring (or prefix) match on the master NAME — a convenience so you don't have to pull the whole collection. This is a DUMB filter: no ranking, no fuzzy scoring, no reordering; matches are returned in Tally's source order. For fuzzy/best-match selection, pull list-master and match session-side. Returns { count, rows } (TSV) — the same row shape as list-master, filtered. Blank query returns everything.`,
      inputSchema: {
        collection: z.enum(['group', 'ledger', 'vouchertype', 'unit', 'godown', 'stockgroup', 'stockitem', 'costcategory', 'costcentre', 'attendancetype', 'company', 'currency', 'gstin', 'gstclassification']),
        query: z.string().describe('case-insensitive substring (or prefix) to match against the master name. Blank returns all rows (same as list-master).'),
        mode: z.enum(['substring', 'prefix']).optional().describe('match mode; defaults to substring'),
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const inputParams = new Map<string, any>([['collection', args.collection]]);
      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);
      try {
        const resp = await pull('list-master', inputParams);
        if (resp.error) {
          auditLog('search-master', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: resp.error });
        }
        const filtered = filterMasterRows(Array.isArray(resp.data) ? resp.data : [], args.query, args.mode ?? 'substring');
        auditLog('search-master', args, 'success', Date.now() - start);
        return {
          content: [{ type: 'text', text: toolJson({ count: rowCount(filtered), rows: jsonToTSV(filtered) }) }]
        };
      } catch (err) {
        auditLog('search-master', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'search-master failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'repair-master-names',
    {
      title: 'Repair Master Names (invisible characters)',
      description: `Finds and fixes masters whose STORED name carries characters no Tally report can show you — a trailing CRLF from a spreadsheet paste, a stray tab, leading/trailing spaces. Such a master displays correctly everywhere and still fails every import, because Tally matches masters by exact string equality: the voucher is rejected and the posting lands in suspense. Defaults to a read-only scan; pass confirm:true to apply the renames. Internal spacing is never touched (double spaces are real, load-bearing parts of some names), and a rename that would collide with an existing master is refused rather than merging two ledgers.`,
      inputSchema: {
        collection: z.enum(['ledger', 'group', 'stockitem', 'stockgroup', 'vouchertype', 'costcentre', 'costcategory', 'godown', 'currency', 'unit']).optional().describe('master collection to scan; defaults to ledger'),
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        only: z.array(z.string()).optional().describe('optional: restrict the repair to masters whose cleaned name is one of these (exact, case-insensitive). Omit to act on every malformed master found.'),
        confirm: z.boolean().optional().describe('must be true to actually rename. Without it the tool only reports what it would do. Refused when READONLY_MODE=true.'),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const start = Date.now();
      const collection = args.collection ?? 'ledger';
      const tag = MASTER_TAGS[collection];
      if (!tag) {
        auditLog('repair-master-names', args, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `Unsupported collection "${collection}".`, retryable: false });
      }
      // Scanning and the dry-run only read; confirm:true renames masters, which is a write.
      if (args.confirm && process.env.READONLY_MODE === 'true') {
        auditLog('repair-master-names', args, 'denied', Date.now() - start);
        return errorResult('READONLY');
      }
      const company = (args.targetCompany && args.targetCompany.trim()) || activeCompany || undefined;

      // fetchMasterNames decodes entities WITHOUT trimming, so the list holds the exact stored bytes —
      // which is the only reason a malformed name is detectable here at all. Anything that trimmed on
      // the way in would hide precisely what we are looking for.
      const stored = await fetchMasterNames(collection, company);
      if (!stored.length) {
        auditLog('repair-master-names', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `Could not read the ${collection} list${company ? ` for "${company}"` : ''} (empty response). Nothing was changed.` });
      }

      let { repairs, blocked } = planMasterNameRepairs(stored);
      if (args.only?.length) {
        const want = new Set(args.only.map(s => s.trim().toLowerCase()));
        repairs = repairs.filter(r => want.has(r.proposed.trim().toLowerCase()));
        blocked = blocked.filter(r => want.has(r.proposed.trim().toLowerCase()));
      }
      // JSON-quote both forms: the whole point is characters the operator cannot otherwise see.
      const show = (rs: typeof repairs) => rs.map(r => ({
        stored: JSON.stringify(r.stored), proposed: JSON.stringify(r.proposed),
        issues: r.issues, ...(r.collidesWith ? { collidesWith: JSON.stringify(r.collidesWith) } : {}),
      }));

      if (!args.confirm) {
        auditLog('repair-master-names', args, 'dryrun', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({
          dryRun: true, collection, company: company ?? null, scanned: stored.length,
          wouldRepair: show(repairs), blocked: show(blocked),
          message: repairs.length
            ? `${repairs.length} master(s) would be renamed. Re-call with confirm:true to apply.`
            : 'No malformed master names found.',
        }, null, 2) }] };
      }

      const results: any[] = [];
      let renamed = 0;
      for (const r of repairs) {
        const resp = await pushXml(buildRenameMasterXml(tag, r.stored, r.proposed, company));
        const busy = busyWriteResult(resp, { renamed, attempted: repairs.length, results });
        if (busy) {
          auditLog('repair-master-names', args, 'error', Date.now() - start);
          return busy;
        }
        // Never trust the response counters to tell a match from a fallback create — re-read and compare.
        // An ACTION="Alter" that fails to match CREATES a master, exactly as it does for vouchers.
        const after = await fetchMasterNames(collection, company);
        const verdict = verifyRename(stored, after, r.stored, r.proposed);
        if (verdict.status === 'created_instead') {
          auditLog('repair-master-names', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', {
            message: `HALTED: renaming ${JSON.stringify(r.stored)} made Tally CREATE a master instead of renaming it (${verdict.before} → ${verdict.after}). A duplicate now exists and must be removed in Tally. ${renamed} rename(s) succeeded before this; the remaining ${repairs.length - renamed - 1} were NOT attempted.`,
            retryable: false,
          });
        }
        if (verdict.status === 'renamed') { renamed++; results.push({ from: JSON.stringify(r.stored), to: r.proposed, status: 'renamed' }); }
        else results.push({ from: JSON.stringify(r.stored), to: r.proposed, status: 'not_applied', reason: verdict.reason, tallyError: resp.error ?? undefined });
      }

      auditLog('repair-master-names', args, renamed === repairs.length ? 'success' : 'error', Date.now() - start);
      return { content: [{ type: 'text', text: toolJson({
        collection, company: company ?? null, renamed, attempted: repairs.length,
        results, blocked: show(blocked),
      }, null, 2) }] };
    }
  );

  mcpServer.registerTool(
    'chart-of-accounts',
    {
      title: 'Chart of Accounts',
      description: `fetches chart of accounts or group structure / GL hierarchywith fields group_name, group_parent, bs_pl, dr_cr, affects_gross_profit. the column bs_pl will have values BS = Balance Sheet / PL = Profit Loss. Column dr_cr as value D = Debit / C = Credit. columns group and parent are tree structure represented in flat format. The column affects_gross_profit has values Y = Yes / N = No, it is used to determine if ledger under this group will affect gross profit or not. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map();
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('chart-of-accounts', inputParams);
      const tableId = await cacheTable('chart-of-accounts', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'trial-balance',
    {
      title: 'Trial Balance',
      description: `fetches trial balance with fields ledger_name, group_name, opening_balance, net_debit, net_credit, closing_balance. kindly fetch data from chart-of-accounts tool to pull group hierarchy before calling this tool. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('trial-balance', inputParams);
      const tableId = await cacheTable('trial-balance', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'profit-loss',
    {
      title: 'Profit and Loss',
      description: `fetches profit and loss statement with fields like ledger_name, group_name, amount, parent_group. amount negative is debit or expense and positive is credit or income. group_name is the immediate parent group of the ledger. parent_group is the grandparent / top-level primary group under which the group_name falls (e.g. Indirect Expenses, Direct Expenses, Sales Accounts, Purchase Accounts etc.). Use parent_group to aggregate sub-groups under their primary category. Always use financial year end date (31-Mar) as toDate for full year reports, not today's date. kindly fetch data from chart-of-accounts tool to pull group hierarchy before calling this tool. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('profit-loss', inputParams);
      const tableId = await cacheTable('profit-loss', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'balance-sheet',
    {
      title: 'Balance Sheet',
      description: `fetches balance sheet with fields like ledger_name, group_name, closing_balance. closing balance negative is debit or asset and positive is credit or liability. kindly fetch data from chart-of-accounts tool to pull group hierarchy before calling this tool. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('balance-sheet', inputParams);
      const tableId = await cacheTable('balance-sheet', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'stock-summary',
    {
      title: 'Stock Summary',
      description: `fetches stock item summary with fields name, parent, opening_quantity, opening_value, inward_quantity, inward_value, outward_quantity, outward_value, closing_quantity, closing_value, returns output cached in DuckDB in-memory table (specified in tableID property). synonyms (name=stock item / parent=stock group) Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('stock-summary', inputParams);
      const tableId = await cacheTable('stock-summary', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'ledger-balance',
    {
      title: 'Ledger Balance',
      description: `fetches ledger closing balance as on date, negative is debit and positive is credit`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        ledgerName: z.string().describe('exact ledger name, validate it using list-master tool with collection as ledger'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['ledgerName', args.ledgerName], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('ledger-balance', inputParams);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ count: rowCount(resp.data), rows: resp.data }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'stock-item-balance',
    {
      title: 'Stock Item Balance',
      description: `fetches stock item remaining quantity balance as on date`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        itemName: z.string().describe('exact stock item name, validate it using list-master tool with collection as stockitem'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['itemName', args.itemName], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('stock-item-balance', inputParams);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ count: rowCount(resp.data), rows: resp.data }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'bills-outstanding',
    {
      title: 'Bills Outstanding',
      description: `fetches pending overdue outstanding bills receivable or payable as on date with fields bill_date,reference_number,outstanding_amount,party_name,overdue_days. outstanding_amount = Debit is negative and Credit is positive. party_name = ledger_name. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        nature: z.enum(['receivable', 'payable']),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['nature', args.nature], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('bills-outstanding', inputParams);
      const tableId = await cacheTable('bills-outstanding', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  // TallyPrime 3.0+ keeps mailing and GST registration details as dated sub-lists (LedMailingDetails /
  // LedGSTRegDetails, last entry = current) and party bank details in PaymentDetails (first entry taken);
  // the template falls back to the flat pre-3.0 ledger methods when those sub-lists are absent.
  mcpServer.registerTool(
    'party-details',
    {
      title: 'Party Details',
      description: `fetches master details of party ledgers (Sundry Debtors and/or Sundry Creditors, including their sub-groups) with fields party_name, party_type (Sundry Debtors / Sundry Creditors), group_name, mailing_name, address (lines joined with commas), state, country, pincode, pan, gst_registration_type, gstin, place_of_supply, other_territory_assessee, common_party, transporter, transporter_id, bank_account_holder, bank_account_number, bank_ifsc, bank_name, bank_branch. other_territory_assessee / common_party / transporter are Yes / No and together with place_of_supply and transporter_id make up the ledger's additional GST details. Empty values mean the field is not set on the ledger. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        partyType: z.enum(['all', 'debtors', 'creditors']).optional().describe('which parties to fetch: debtors = Sundry Debtors, creditors = Sundry Creditors, all = both (default)'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map<string, string>([['partyType', args.partyType ?? 'all']]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('party-details', inputParams);
      const tableId = await cacheTable('party-details', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'locate-voucher',
    {
      title: 'Locate Voucher',
      description: `Finds existing vouchers by exact voucherType + voucherNumber and returns each match's internal Tally master_id along with date, voucher_number, voucher_type, reference (the <REFERENCE> / $Reference field, e.g. a NEFT UTR or cheque no), party_ledger, amount, and is_cancelled. The master_id is the immutable key needed to unambiguously cancel or delete a specific voucher (voucher numbers can repeat across years/types). CANCELLED vouchers ARE included (so you can locate stray cancelled rows to clean up); optional vouchers are excluded. Read-only. If more than one row comes back, the number is ambiguous for that period — narrow the date range. Pass a single 'date' to search that day, or fromDate/toDate for a range; default is all-time.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; leave blank for the active company'),
        voucherType: z.string().min(1).describe('exact voucher type as it exists in the company, including company-specific ones ("RM Purchase"); list them with list-master collection=vouchertype'),
        voucherNumber: z.string().describe('exact voucher number as shown in Tally'),
        date: z.string().optional().describe('YYYY-MM-DD; if given, searches only that day (shorthand for fromDate=toDate=date)'),
        fromDate: z.string().optional().describe('YYYY-MM-DD; start of the search period (defaults to 2000-04-01)'),
        toDate: z.string().optional().describe('YYYY-MM-DD; end of the search period (defaults to today)')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const from = args.fromDate || args.date || '2000-04-01';
      const to = args.toDate || args.date || new Date().toISOString().slice(0, 10);
      const inputParams = new Map<string, any>([
        ['voucherType', args.voucherType],
        ['voucherNumber', args.voucherNumber],
        ['fromDate', from],
        ['toDate', to]
      ]);
      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);

      const resp = await pull('voucher-lookup', inputParams);
      if (resp.error) {
        auditLog('locate-voucher', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: resp.error });
      }
      const rows = Array.isArray(resp.data) ? resp.data : [];
      auditLog('locate-voucher', args, 'success', Date.now() - start);
      return {
        content: [{ type: 'text', text: toolJson({ count: rows.length, vouchers: rows }) }]
      };
    }
  );

  mcpServer.registerTool(
    'find-voucher-by-reference',
    {
      title: 'Find Voucher by Reference',
      description: `Finds LIVE vouchers whose Reference field (the <REFERENCE> / $Reference — a NEFT UTR, IMPS RRN, RTGS ref or cheque number) exactly equals the given value, within a period. Returns each match's master_id, date, voucher_number, voucher_type, reference, party_ledger, amount. Cancelled and optional vouchers are excluded, so a non-empty result means the transaction is already booked. Use this to dedupe before posting bank rows: a bank instrument reference is unique to one real transaction, so if it already exists you should NOT post it again (by you or anyone). Read-only. Exact, case/space-sensitive match. Default period is all-time.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; leave blank for the active company'),
        reference: z.string().describe('exact reference value to search for (e.g. the NEFT UTR / cheque number)'),
        fromDate: z.string().optional().describe('YYYY-MM-DD; start of the search period (defaults to 1990-04-01)'),
        toDate: z.string().optional().describe('YYYY-MM-DD; end of the search period (defaults to 2099-03-31)')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (!args.reference || !args.reference.trim()) {
        auditLog('find-voucher-by-reference', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'reference cannot be empty.', retryable: false });
      }
      const company = args.targetCompany || activeCompany || undefined;
      const loc = await findVouchersByReference(args.reference, args.fromDate || '1990-04-01', args.toDate || '2099-03-31', company);
      if ('error' in loc) {
        auditLog('find-voucher-by-reference', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: loc.error });
      }
      auditLog('find-voucher-by-reference', args, 'success', Date.now() - start);
      return { content: [{ type: 'text', text: toolJson({ count: loc.rows.length, exists: loc.rows.length > 0, vouchers: loc.rows }) }] };
    }
  );

  mcpServer.registerTool(
    'ledger-account',
    {
      title: 'Ledger Account',
      description: `fetches GL ledger account statement with voucher level details containing fields date, voucher_type, voucher_number, party_name, amount, narration, party_gstin, cgst_amount, sgst_amount, igst_amount. amount = debit is negative and credit is positive. party_name = ledger_name. GST tax amounts (cgst_amount, sgst_amount, igst_amount) are included per voucher entry where applicable. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        ledgerName: z.string().describe('exact ledger name, validate it using list-master tool with collection as ledger'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate], ['ledgerName', args.ledgerName]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }

      const resp = await pull('ledger-account', inputParams);
      const tableId = await cacheTable('ledger-account', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {

        //swap opening balance row to the top since it came at the end from Tally XML response
        if (Array.isArray(resp.data) && resp.data.length > 0) {
          const lastItem = resp.data.pop();
          resp.data.unshift(lastItem);
        }
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }

    }
  );

  mcpServer.registerTool(
    'stock-item-account',
    {
      title: 'Stock Item Account',
      description: `fetches GL stock item account statement with voucher level details containing fields date, voucher_type, voucher_number, party_name, quantity, amount, narration, tracking_number, voucher_category. party_name = ledger_name. quantity = inward as positive and outward as negative. amount = debit is negative and credit is positive, narration = notes / remarks. for calculating closing balance of quantity, consider rows with tracking_number as empty as it is, but for rows with tracking_number having text value, then duplicate rows need to be removed by preparing intermediate output with aggregation of tracking_number and voucher_category with sum of quantity and then comparing quantity of Receipt Note with Purchase and Delivery Note with Sales to identify and remove the rows with Receipt Note and Delivery Note if they are found to be tracked fully / partially . returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        itemName: z.string().describe('exact stock item name, validate it using list-master tool with collection as stockitem'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate], ['itemName', args.itemName]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }

      const resp = await pull('stock-item-account', inputParams);
      const tableId = await cacheTable('stock-item-account', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {

        //swap opening balance row to the top since it came at the end from Tally XML response
        if (Array.isArray(resp.data) && resp.data.length > 0) {
          const lastItem = resp.data.pop();
          resp.data.unshift(lastItem);
        }
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }

    }
  );

  mcpServer.registerTool(
    'gst-voucher-details',
    {
      title: 'GST Voucher Details',
      description: `fetches GST tax breakup of vouchers (Sales, Purchase, Debit Note, Credit Note) for a date range with fields date, voucher_type, voucher_number, party_name, party_gstin, place_of_supply, taxable_value, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, cess_amount, invoice_value, reverse_charge, narration. amounts negative = debit, positive = credit. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('gst-voucher-details', inputParams);
      const tableId = await cacheTable('gst-voucher-details', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'stock-item-gst',
    {
      title: 'Stock Item GST Details',
      description: `fetches GST configuration of all stock items with fields item_name, parent_group, hsn_code, gst_applicability, type_of_supply (Goods/Services), tax_classification, igst_rate, cgst_rate, sgst_rate, cess_rate. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map();
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('stock-item-gst', inputParams);
      const tableId = await cacheTable('stock-item-gst', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'gst-hsn-summary',
    {
      title: 'GST HSN Summary',
      description: `fetches HSN-wise summary of GST transactions for a date range with fields hsn_code, description, uqc (unit quantity code), quantity, taxable_value, cgst_amount, sgst_amount, igst_amount, cess_amount, total_tax, invoice_value. useful for GST return filing (GSTR-1 HSN summary). returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('gst-hsn-summary', inputParams);
      const tableId = await cacheTable('gst-hsn-summary', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'gstr1-summary',
    {
      title: 'GSTR-1 Outward Supplies Summary',
      description: `fetches GSTR-1 style outward supplies summary for a date range. Covers Sales and Debit Note / Credit Note vouchers with GST details. Fields: date, voucher_type, voucher_number, party_name, party_gstin, place_of_supply, taxable_value, cgst_amount, sgst_amount, igst_amount, cess_amount, invoice_value, reverse_charge, supply_type (B2B/B2C). Use supply_type to segregate B2B vs B2C invoices. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('gstr1-summary', inputParams);
      const tableId = await cacheTable('gstr1-summary', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  mcpServer.registerTool(
    'gstr2-summary',
    {
      title: 'GSTR-2 Inward Supplies Summary',
      description: `fetches GSTR-2 style inward supplies summary for a date range. Covers Purchase and Debit Note / Credit Note vouchers with GST details. Fields: date, voucher_type, voucher_number, party_name, party_gstin, place_of_supply, taxable_value, cgst_amount, sgst_amount, igst_amount, cess_amount, invoice_value, reverse_charge, itc_eligibility. Useful for ITC (Input Tax Credit) reconciliation and GSTR-2B matching. returns output cached in DuckDB in-memory table (specified in tableID property). Use query-database tool to run SQL queries against that table for further analysis`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company. validate it using list-master tool with collection as company if specified'),
        fromDate: z.string().describe('date in YYYY-MM-DD format'),
        toDate: z.string().describe('date in YYYY-MM-DD format')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      let inputParams = new Map([['fromDate', args.fromDate], ['toDate', args.toDate]]);
      if (args.targetCompany) {
        inputParams.set('targetCompany', args.targetCompany);
      }
      const resp = await pull('gstr2-summary', inputParams);
      const tableId = await cacheTable('gstr2-summary', resp.data);
      if (resp.error) {
        return errorResult('UNKNOWN', { message: resp.error });
      }
      else {
        return {
          content: [{ type: 'text', text: toolJson({ tableID: tableId, count: rowCount(resp.data) }) }]
        };
      }
    }
  );

  // ==================== PUSH TOOLS ====================

  mcpServer.registerTool(
    'create-voucher',
    {
      title: 'Create Voucher',
      description: `Posts one fully-resolved voucher to Tally. Preferred form: entries[] — an array of { ledger, drCr, amount } lines that MUST balance (sum of debits == sum of credits); the host rejects an unbalanced voucher with UNBALANCED. Supports optional inventory[], per-line billwise / costCentres, partyLedger, gst (placeOfSupply / reverse-charge), narration, voucherNumber, reference — so a plain journal, a GST invoice with stock, and a bill-wise receipt all post through this one tool. Ledger/stock names must already be exact (resolve them session-side; the host does no fuzzy matching). The legacy debitLedger/creditLedger/amount form still works as a 2-line shim. Returns { success, created, lastVchId }.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        ...voucherInputShape,
        idempotencyKey: z.string().optional().describe('optional; replaying the same key returns the prior result without re-posting'),
        dryRun: z.boolean().optional().describe('if true, run all invariants and echo the exact posting (voucher + XML) WITHOUT writing to Tally'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('create-voucher', args, 'denied');
        return errorResult('READONLY');
      }
      const execOpts = await buildVoucherExecOpts(args);
      const result = await executeVoucher(args, { ...execOpts, dryRun: args.dryRun });
      auditLog('create-voucher', args, args.dryRun ? 'dryrun' : (result.isError ? 'error' : 'success'), Date.now() - start);
      return result;
    }
  );

  mcpServer.registerTool(
    'create-vouchers',
    {
      title: 'Create Vouchers (batch)',
      description: `BULK GUIDANCE: post in chunks of about 50 vouchers per call and report each chunk's results before sending the next; always pass a reference (the bill or document number) with skipIfExists: true for vouchers from documents; after a partial failure resend the same rows with resumeBatchId, never the whole batch without it. For a CSV or Excel file use import-vouchers instead. Posts a batch of vouchers, each the same shape as create-voucher (entries[] + optional blocks). Returns per-row typed results aligned to the input, and a batchId: every real batch is journalled, so if rows failed re-send the SAME vouchers with resumeBatchId to post only the rows not yet in Tally, and undo-batch can delete exactly the vouchers this batch posted. If the call timed out and no batchId came back, re-send the SAME vouchers unchanged: the server recognises them, posts nothing, and names the batchId to resume (or pass the same idempotencyKey, which resumes that batch). A resume while the earlier call is still posting is refused with BUSY: wait and resume again. A row whose request failed after it may have reached Tally comes back OUTCOME_UNKNOWN: with a reference it is safely re-sent on resume; without one it is NOT re-sent until the user has checked the Day Book and you list it in resendUnknownRows. A voucherNumber on a manually numbered type that is already used (in Tally or earlier in the batch) is refused with DUPLICATE_NUMBER. For CSV/Excel files use import-vouchers instead. atomic=true validates EVERY row first (deterministic invariants) and posts NOTHING if any fails — but note Tally has no cross-voucher rollback, so a mid-batch Tally-side write failure can leave earlier rows posted (surfaced per-row). atomic=false (default) posts each independently; a failed row doesn't stop the rest. idempotencyKey makes a replayed batch return the prior result without re-posting; if that result still has rows to retry (BUSY, not sent) or the call never finished, the replay resumes the same batch instead. Session assembles the well-formed vouchers[]; the host executes deterministically.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        vouchers: z.array(z.object(voucherInputShape)).min(1).describe('array of vouchers, each the create-voucher shape (entries[] + optional blocks)'),
        atomic: z.boolean().optional().describe('true = all-or-nothing validation (post nothing if any row fails deterministic checks). Default false = best-effort per row.'),
        idempotencyKey: z.string().optional().describe('optional; replaying the same key returns the prior batch result without re-posting (or resumes that batch when rows are left to retry)'),
        dryRun: z.boolean().optional().describe('if true, validate all rows and echo per-row results WITHOUT writing to Tally'),
        resumeBatchId: z.string().optional().describe('batchId of an earlier create-vouchers call that did not finish (crash, timeout, some rows failed). Send the SAME vouchers[] in the same order: rows that batch already posted are not sent again, the rest are posted under the same batchId. Refused if any already-posted row was changed.'),
        resendUnknownRows: z.array(z.number().int().min(0)).optional().describe('with resumeBatchId: 0-based indexes of OUTCOME_UNKNOWN rows without a reference that the USER has checked are NOT in the Day Book, so they may be sent again. Never list a row without that check: it would be booked twice.'),
        newBatch: z.boolean().optional().describe('post as a new batch even though an earlier batch already sent these exact vouchers. Only when the user confirms they are meant to be booked a second time.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args, extra) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('create-vouchers', { count: args.vouchers.length }, 'denied');
        return errorResult('READONLY');
      }
      const store = getIdempotencyStore();
      const batchKey = args.idempotencyKey ? `batch:${args.idempotencyKey}` : '';
      // An explicit resumeBatchId is never short-circuited by the key: the caller asked to finish the batch.
      let resumeBatchId = args.resumeBatchId;
      if (batchKey && !resumeBatchId) {
        const prior = store.get(batchKey);
        if (prior) {
          // A settled result replays as before. One the key cannot settle (a run that never finished, or
          // rows told to try again: BUSY, cancelled) resumes its batch: the journal skips every row already
          // in Tally, so this still never re-posts, and the retryable rows finally get sent.
          const resumable = idempotentResumeTarget(prior.result);
          if (!resumable) {
            auditLog('create-vouchers', { count: args.vouchers.length, idempotentReplay: true }, 'success', Date.now() - start);
            return { content: [{ type: 'text', text: toolJson({ idempotentReplay: true, result: prior.result }) }] };
          }
          resumeBatchId = resumable;
        }
      }
      // A replay arriving while the first call with this key is still posting, before its journal exists
      // (a client timeout then a resend, #27): reserve the key for the duration so the replay is refused
      // as BUSY rather than starting a second batch of the same rows. A dry run reserves nothing.
      let keyClaim: ReturnType<IdempotencyStore['reserve']> | null = null;
      if (batchKey && !args.dryRun) {
        keyClaim = store.reserve(batchKey);
        if (!keyClaim.ok) {
          const done = store.get(batchKey);
          if (done && !idempotentResumeTarget(done.result)) {
            auditLog('create-vouchers', { count: args.vouchers.length, idempotentReplay: true }, 'success', Date.now() - start);
            return { content: [{ type: 'text', text: toolJson({ idempotentReplay: true, result: done.result }) }] };
          }
          return idempotencyInProgressResult(batchKey, keyClaim.retryAfterSec, 'A create-vouchers batch');
        }
      }
      try {
      // Resolve the EXACT loaded company once for the whole batch, and fail closed if not loaded.
      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('create-vouchers', { count: args.vouchers.length }, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;
      // One invariant context for the whole batch (fetch period + masters once).
      const anyInventory = args.vouchers.some(v => (v.inventory as unknown[] | undefined)?.length);
      const [period, knownLedgers, knownStockItems, knownVoucherTypes] = await Promise.all([
        fetchPeriodForWrite(company),
        fetchMasterNames('ledger', company),
        anyInventory ? fetchMasterNames('stockitem', company) : Promise.resolve<string[]>([]),
        fetchMasterNames('vouchertype', company),
      ]);
      const rows = args.vouchers.map(v => ({ ...(v as VoucherArgs), targetCompany: company }));
      // Two rows deriving the SAME REMOTEID is guaranteed data loss (the second re-keys the first
      // voucher instead of creating — created:0/altered:1, bill gone, no error), so the batch is
      // refused outright regardless of atomic mode. Distinct parties no longer collide on a shared
      // printed invoice number, so this now only fires for genuine duplicates within the batch.
      const idCollisions = findRemoteIdCollisions(rows);
      if (idCollisions.length) {
        auditLog('create-vouchers', { count: args.vouchers.length, collisions: idCollisions.length }, 'denied');
        return errorResult('PRECONDITION_FAILED', {
          message: `Refusing batch: ${idCollisions.length} REMOTEID collision(s) between rows — posting would silently replace the earlier voucher(s) instead of creating. Colliding rows (0-based): ${idCollisions.map(c => `[${c.rows.join(', ')}] -> ${c.remoteId}`).join('; ')}. NOTHING WAS POSTED.`,
          remedy: 'Give the colliding rows distinct references (e.g. party-suffixed), or post them in separate calls if they are genuinely the same bill being corrected.',
          retryable: false,
        });
      }
      // Every real batch is journalled (#31): the result carries a batchId for resumeBatchId / undo-batch.
      const ran = await runBatchWithJournal(rows, {
        tool: 'create-vouchers', company, atomic: args.atomic ?? false, dryRun: args.dryRun, resumeBatchId,
        confirmedNotPosted: new Set(args.resendUnknownRows ?? []), newBatch: args.newBatch, signal: extra?.signal,
        // With a key, the batchId is recorded under it BEFORE the first row is sent, so a replay after a
        // timeout or a crash finds (and resumes) this batch rather than starting a second one.
        onStart: batchKey && !args.dryRun ? (batchId) => { try { store.put(batchKey, { inProgress: true, batchId }, new Date().toISOString()); } catch {} } : undefined,
        period, knownLedgers, knownStockItems, knownVoucherTypes, checkExisting: makeReferenceChecker(company), ...numberingExecOpts(company, period),
      });
      if (!ran.ok) {
        auditLog('create-vouchers', { count: args.vouchers.length, resumeBatchId }, 'denied', Date.now() - start);
        return ran.error;
      }
      const batch = ran.batch;
      // Stored whatever its rows say: a replay decides from the rows whether to return it or resume it. An
      // aborted (atomic) batch keeps the in-progress marker instead, so a replay re-validates its rows.
      if (batchKey && !args.dryRun && !batch.aborted && batch.batchId) {
        try { store.put(batchKey, batch, new Date().toISOString()); } catch {}
      }
      // A skipped row (already-booked reference) is NOT a failure — only a real post error is. So the
      // batch is 'success' when every row either posted or was skipped.
      const status = args.dryRun ? 'dryrun' : (batch.aborted || (batch.posted + batch.skipped) < args.vouchers.length ? 'error' : 'success');
      auditLog('create-vouchers', { count: args.vouchers.length, atomic: args.atomic, dryRun: args.dryRun, batchId: batch.batchId, resumeBatchId }, status, Date.now() - start);
      return { content: [{ type: 'text', text: toolJson(batch, null, 2) }], isError: batch.aborted };
      } finally {
        if (keyClaim?.ok) keyClaim.reservation.release();
      }
    }
  );

  mcpServer.registerTool(
    'reverse-voucher',
    {
      title: 'Reverse / Cancel Voucher',
      description: `Cancels a posted voucher (mark-cancelled: ACTION="Cancel" + ISCANCELLED — Edit-Log-safe, keeps the row with a cancellation trail). The target is resolved to its immutable master_id first (via locate-voucher) and the cancel is keyed to that id, so Tally can NEVER create a duplicate cancelled voucher instead of cancelling the target. Pass masterId directly to skip the lookup. If the number matches more than one voucher in the period the call fails with the candidate master_ids rather than guessing. An already-cancelled voucher is a no-op success. mode defaults to 'cancel'; for a reversing contra entry, post a normal create-voucher with the dr/cr swapped. Refused when READONLY_MODE=true. Returns { success, cancelled, masterId }.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        voucherType: z.string().min(1).describe('voucher type of the target voucher, exactly as it exists in the company (company-specific types included)'),
        voucherNumber: z.string().describe('exact voucher number to cancel'),
        date: z.string().describe('the target voucher\'s original date (YYYY-MM-DD), used to locate it'),
        masterId: z.string().optional().describe('internal Tally master_id from locate-voucher; if given, skips the lookup and cancels exactly this voucher (recommended when the number is not unique)'),
        mode: z.enum(['cancel', 'reversing-entry']).optional().describe("defaults to 'cancel' (mark-cancelled). 'reversing-entry' is not posted here — use create-voucher with the dr/cr swapped.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('reverse-voucher', args, 'denied');
        return errorResult('READONLY');
      }
      if (args.mode === 'reversing-entry') {
        auditLog('reverse-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'reversing-entry mode is not posted here — create a contra voucher via create-voucher with the dr/cr swapped.', retryable: false });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
        auditLog('reverse-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Date must be in YYYY-MM-DD format.', retryable: false });
      }
      if (!args.voucherNumber.trim()) {
        auditLog('reverse-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'voucherNumber is required to locate the voucher.', retryable: false });
      }
      // Reconcile the EXACT loaded company first (fail closed), like every other write — so the locate
      // and the cancel run against the company the import stamps, instead of silently no-opping.
      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('reverse-voucher', args, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;

      // Resolve the exact voucher (immutable master_id) so the cancel targets it and can't spawn a
      // duplicate. A caller who already holds the id (e.g. from locate-voucher) may pass it directly.
      let masterId = (args.masterId || '').trim();
      if (!masterId) {
        const loc = await locateVouchers(args.voucherType, args.voucherNumber, args.date, args.date, company);
        if ('error' in loc) {
          auditLog('reverse-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        const outcome = interpretVoucherLookup(loc.rows);
        if (outcome.status === 'not_found') {
          auditLog('reverse-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Could not locate ${args.voucherType} #${args.voucherNumber} dated ${args.date}. Check the number/date, or pass masterId from locate-voucher.`, retryable: false });
        }
        if (outcome.status === 'ambiguous') {
          auditLog('reverse-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Ambiguous: ${outcome.masterIds.length} vouchers match ${args.voucherType} #${args.voucherNumber} on ${args.date} (master_ids: ${outcome.masterIds.join(', ')}). Pass masterId to pick one.`, retryable: false });
        }
        if (outcome.status === 'already_cancelled') {
          auditLog('reverse-voucher', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ success: true, alreadyCancelled: true, masterId: String(outcome.voucher.master_id), voucherNumber: args.voucherNumber, message: 'Voucher is already cancelled — no action taken.' }) }] };
        }
        masterId = String(outcome.voucher.master_id);
      }

      const xml = buildCancelVoucherXml({ voucherType: args.voucherType, voucherNumber: args.voucherNumber, date: args.date, masterId }, company);
      const resp = await pushXml(xml);
      const busy = busyWriteResult(resp, { masterId });
      if (busy) {
        auditLog('reverse-voucher', args, 'error', Date.now() - start);
        return busy;
      }
      const result = interpretCancelResponse(resp, masterId);
      if (result.status === 'duplicate_created') {
        auditLog('reverse-voucher', args, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `Refusing to report success: Tally CREATED ${result.created} new voucher(s) instead of cancelling master_id ${masterId} (created=${result.created}, altered=${result.altered}, cancelled=${result.cancelled}). The target was NOT cancelled and a duplicate may now exist — check the Day Book.`, retryable: false });
      }
      if (result.status === 'failed') {
        auditLog('reverse-voucher', args, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: result.message, retryable: false });
      }
      auditLog('reverse-voucher', args, 'success', Date.now() - start);
      return { content: [{ type: 'text', text: toolJson({ success: true, cancelled: result.cancelled, masterId, voucherNumber: args.voucherNumber }) }] };
    }
  );

  mcpServer.registerTool(
    'delete-voucher',
    {
      title: 'Delete Voucher (permanent)',
      description: `PERMANENTLY deletes a voucher (ACTION="Delete"), leaving NO row — unlike reverse-voucher which only marks it cancelled. Irreversible. TWO-STEP, master_id-bound flow: first call with voucherType + voucherNumber (+ optional date) to PREVIEW — the tool resolves the exact voucher, verifies it against Tally, and returns its details plus its immutable master_id. Then delete by re-calling with that masterId AND confirm:true. A delete ONLY happens when both masterId and confirm:true are present, so it can never be bound to a voucher number (Tally can renumber). A number matching more than one voucher fails with the candidates. masterId is always re-verified against Tally (fails closed if it no longer exists), and the exact loaded company is reconciled first. dryRun:true previews with no write. Refused when READONLY_MODE=true.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        voucherType: z.string().min(1).describe('voucher type exactly as it exists in the company (company-specific types included); when resolving by number it filters the lookup, and it is checked against the voucher master_id points to'),
        voucherNumber: z.string().optional().describe('exact voucher number, used to PREVIEW/resolve the voucher when masterId is not given'),
        date: z.string().optional().describe('the voucher\'s date (YYYY-MM-DD); narrows the lookup when resolving by number'),
        masterId: z.string().optional().describe('immutable Tally master_id (from a preview / locate-voucher). Required together with confirm:true to actually delete.'),
        dryRun: z.boolean().optional().describe('if true, resolve + return what WOULD be deleted and post nothing'),
        confirm: z.boolean().optional().describe('must be true AND accompanied by masterId to actually delete; otherwise the tool previews and does NOT delete')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('delete-voucher', args, 'denied');
        return errorResult('READONLY');
      }
      if (args.date && !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
        auditLog('delete-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'date must be in YYYY-MM-DD format.', retryable: false });
      }
      const argMasterId = (args.masterId || '').trim();
      if (!argMasterId && !(args.voucherNumber || '').trim()) {
        auditLog('delete-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Provide masterId (from a preview / locate-voucher), or voucherNumber (+ optional date) to preview the voucher.', retryable: false });
      }

      // Reconcile the EXACT loaded company first (fail closed) — the same write-boundary invariant the
      // other write tools use, so the lookup and the delete run against the company the import stamps.
      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('delete-voucher', args, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;

      // Resolve the REAL voucher against Tally in every path, so the preview is truthful and a
      // stale/cross-company/renumbered id fails closed BEFORE the irreversible write. An
      // already-cancelled voucher is a valid delete target (cleaning up stray cancelled junk).
      let located: any;
      if (argMasterId) {
        const loc = await locateByMasterId(argMasterId, company);
        if ('error' in loc) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        if (!loc.voucher) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `No voucher with master_id ${argMasterId} exists in ${company}. It may have been deleted already, or belongs to a different company.`, retryable: false });
        }
        located = loc.voucher;
        if (String(located.voucher_type) !== args.voucherType) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `master_id ${argMasterId} is a ${located.voucher_type} voucher (#${located.voucher_number}), not a ${args.voucherType}. Refusing — re-check the target.`, retryable: false });
        }
        if ((args.voucherNumber || '').trim() && String(located.voucher_number) !== String(args.voucherNumber)) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `master_id ${argMasterId} is voucher #${located.voucher_number}, but you passed voucherNumber ${args.voucherNumber}. Refusing on the mismatch.`, retryable: false });
        }
      } else {
        const from = args.date || '1990-04-01';
        const to = args.date || '2099-03-31';
        const loc = await locateVouchers(args.voucherType, args.voucherNumber!, from, to, company);
        if ('error' in loc) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        const outcome = interpretVoucherLookup(loc.rows);
        if (outcome.status === 'not_found') {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Could not locate ${args.voucherType} #${args.voucherNumber}${args.date ? ' dated ' + args.date : ''}. Check the number/date, or pass masterId.`, retryable: false });
        }
        if (outcome.status === 'ambiguous') {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Ambiguous: ${outcome.masterIds.length} vouchers match ${args.voucherType} #${args.voucherNumber} (master_ids: ${outcome.masterIds.join(', ')}). Re-call with masterId to pick exactly one — refusing to delete the wrong voucher.`, retryable: false });
        }
        located = outcome.voucher; // 'ok' or 'already_cancelled'
      }

      const masterId = String(located.master_id);
      const isoDate = toIsoDate(located.date) || args.date;
      const voucherNumber = located.voucher_number != null && String(located.voucher_number).length ? String(located.voucher_number) : undefined;

      // Approach A: fetch the voucher's OWN native export block (real REMOTEID/VCHKEY attributes),
      // isolated unambiguously by MasterID, to re-import with ACTION="Delete". Done here (before the gate)
      // so the dryRun/preview can surface the exact <VOUCHER> tag that would be deleted.
      const ex = isoDate ? await fetchVoucherExportBlock(masterId, String(located.voucher_type), voucherNumber, isoDate, company) : { error: 'Missing voucher date.' };
      const voucherTag = ex.block ? (ex.block.match(/<VOUCHER\b[^>]*>/) || [''])[0] : '';
      const preview = { master_id: masterId, date: located.date, voucher_number: located.voucher_number, voucher_type: located.voucher_type, reference: located.reference, party_ledger: located.party_ledger, amount: located.amount, is_cancelled: located.is_cancelled, export_block_found: !!ex.block, voucher_tag: voucherTag || undefined, candidate_tags: ex.candidates };

      const gate = decideDeleteGate({ dryRun: args.dryRun, confirm: args.confirm, hasMasterId: !!argMasterId });
      if (gate === 'dryRun') {
        auditLog('delete-voucher', args, 'dryrun', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ dryRun: true, wouldDelete: preview }) }] };
      }
      if (gate === 'needs_confirm') {
        // Not both masterId AND confirm:true — return the verified preview and require a master_id-bound
        // confirm. This is what prevents deleting a voucher that got renumbered since the preview.
        auditLog('delete-voucher', args, 'denied', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ requiresConfirmation: true, wouldDelete: preview, message: `This will PERMANENTLY delete the voucher above (irreversible). To proceed, re-call delete-voucher with masterId:"${masterId}", voucherType:"${located.voucher_type}", confirm:true.` }) }] };
      }

      // gate === 'proceed'. Fail closed unless we isolated the exact voucher's export block — never guess
      // which duplicate to delete, and never send an envelope Tally will reject.
      if ('error' in ex && ex.error) {
        auditLog('delete-voucher', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `${ex.error} Nothing was deleted (master_id ${masterId}).` });
      }
      if (!ex.block) {
        auditLog('delete-voucher', args, 'error', Date.now() - start);
        const n = ex.candidates?.length ?? 0;
        return errorResult('PRECONDITION_FAILED', { message: `Could not isolate the export block for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'} on ${isoDate ?? '?'}); ${n} candidate block(s) by number/type. Nothing was deleted.${n ? ' Candidate tags: ' + ex.candidates!.join(' || ') : ''}`, retryable: false });
      }
      // Try the candidate delete forms (all keyed on THIS voucher's own block) until one takes. A failed
      // form is a no-op; the first that returns deleted>=1 wins. Stop immediately if any form makes Tally
      // CREATE a voucher (should never happen for a delete) rather than risk junk rows.
      const variants = buildDeleteVariants(ex.block, String(located.voucher_type), voucherNumber, isoDate, company, located.reference ? String(located.reference) : undefined, located.party_ledger ? String(located.party_ledger) : undefined);
      const attempts: Array<{ form: string; deleted: number; created: number; error?: string }> = [];
      for (const v of variants) {
        const resp = await pushXml(v.xml);
        const busy = busyWriteResult(resp, { masterId });
        if (busy) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return busy;
        }
        attempts.push({ form: v.name, deleted: resp.deleted, created: resp.created, error: resp.error ? String(resp.error).slice(0, 140) : undefined });
        if (resp.created > 0) {
          auditLog('delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Aborted: delete form "${v.name}" made Tally CREATE ${resp.created} voucher(s) instead of deleting master_id ${masterId}. Check the Day Book. Attempts: ${JSON.stringify(attempts)}`, retryable: false });
        }
        if (interpretDeleteResponse(resp, masterId).status === 'deleted') {
          auditLog('delete-voucher', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ success: true, deleted: resp.deleted, deleteForm: v.name, masterId, voucher: preview }) }] };
        }
      }
      // None worked — surface every form's raw counters so we can see exactly what this build rejects.
      auditLog('delete-voucher', args, 'error', Date.now() - start);
      return errorResult('PRECONDITION_FAILED', {
        message: `Tally refused every XML delete form for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'}). Nothing was deleted. This is expected on TallyPrime Edit Log builds, which reject ACTION="Delete" for vouchers outright ("Cannot delete unnamed object: VOUCHER") — it is a Tally restriction, not a fault here. Per-form results: ${JSON.stringify(attempts)}`,
        remedy: `Two routes remain, in this order. (1) PREFER alter-voucher: correct the voucher in place, which is what most mis-bookings actually need and leaves an Edit Log trail. (2) If it must genuinely be removed, use gui-delete-voucher with masterId:"${masterId}" — it presses Alt+D in the Tally window the way a person would, after YOU have confirmed the right voucher is on screen with gui-screenshot, and it verifies afterwards that exactly that voucher disappeared. Do not tell the user this cannot be deleted; tell them which of the two you are doing.`,
        retryable: false,
      });
    }
  );

  mcpServer.registerTool(
    'gui-delete-voucher',
    {
      title: 'Delete Voucher via Tally window (last resort)',
      description: `LAST RESORT for TallyPrime Edit Log builds, where Tally REFUSES every XML delete form ("Cannot delete unnamed object: VOUCHER") and delete-voucher therefore cannot work. Presses Alt+D in the Tally window, as a person would. YOU must have navigated to the voucher and CONFIRMED BY SCREENSHOT that it is the one on screen before confirming — this tool does not navigate and cannot see. Two-step like delete-voucher: call without confirm to resolve the target and get instructions, then re-call with masterId + confirm:true. The server records every voucher id for that date immediately before the keystroke and again after, and REPORTS AN ERROR unless exactly the intended voucher disappeared — so a misnavigation is caught at once rather than discovered later. Prefer alter-voucher where a correction will do: it is reversible in effect, and this is not. Requires ENABLE_GUI_CONTROL. Refused when READONLY_MODE=true.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        voucherType: z.string().min(1).describe('voucher type exactly as it exists in the company; checked against the voucher master_id points to'),
        masterId: z.string().describe('immutable Tally master_id of the voucher to delete (from locate-voucher or a delete-voucher preview). Required — this tool never resolves by number, because the keystroke cannot be aimed by number.'),
        screenshotConfirmed: z.boolean().optional().describe('set true ONLY after you have called gui-screenshot and visually confirmed THIS voucher is the one open in the Tally window. Required alongside confirm.'),
        confirm: z.boolean().optional().describe('must be true, with screenshotConfirmed, to actually press Alt+D; otherwise the tool only resolves and previews')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        if (process.env.READONLY_MODE === 'true') {
          auditLog('gui-delete-voucher', args, 'denied', Date.now() - start);
          return errorResult('READONLY');
        }
        if (process.env.ENABLE_GUI_CONTROL !== 'true') {
          auditLog('gui-delete-voucher', args, 'denied', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: 'GUI control is disabled, so the Tally window cannot be driven.', remedy: 'Enable it from the tray (Allow the AI assistant to control Tally), or set ENABLE_GUI_CONTROL=true in .env and restart.', retryable: false });
        }

        const company = args.targetCompany || activeCompany || undefined;

        // Resolve against Tally, never against what the caller believes. A stale id, a
        // cross-company id, or a type mismatch all fail closed BEFORE any keystroke.
        const loc = await locateByMasterId(args.masterId, company);
        if ('error' in loc) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        if (!loc.voucher) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `No voucher with master_id ${args.masterId} exists in ${company ?? 'the active company'}. It may already have been deleted.`, retryable: false });
        }
        const located: any = loc.voucher;
        if (String(located.voucher_type) !== args.voucherType) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `master_id ${args.masterId} is a ${located.voucher_type} (#${located.voucher_number}), not a ${args.voucherType}. Refusing.`, retryable: false });
        }

        const isoDate = toIsoDate(located.date);
        if (!isoDate) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Could not read a usable date for master_id ${args.masterId}, so the before/after check that makes this safe cannot run. Refusing.`, retryable: false });
        }
        const preview = { master_id: args.masterId, date: located.date, voucher_number: located.voucher_number, voucher_type: located.voucher_type, reference: located.reference, party_ledger: located.party_ledger, amount: located.amount, is_cancelled: located.is_cancelled };

        if (!(args.confirm === true && args.screenshotConfirmed === true)) {
          auditLog('gui-delete-voucher', args, 'denied', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({
            requiresConfirmation: true,
            wouldDelete: preview,
            message: `This PERMANENTLY deletes the voucher above by pressing Alt+D in the Tally window. It cannot be undone (an Edit Log company records what was removed, so it can be re-entered, but it is not an undo).`,
            doThisFirst: [
              `Open this exact voucher in Tally — Gateway > Day Book > ${isoDate}, or Display > Vouchers — using gui-send-keys ONE step at a time.`,
              `Call gui-screenshot and READ IT. Confirm the voucher on screen is ${located.voucher_type} #${located.voucher_number}, ${located.party_ledger ?? 'no party'}, amount ${located.amount}.`,
              `Only if it matches, re-call with masterId:"${args.masterId}", voucherType:"${args.voucherType}", screenshotConfirmed:true, confirm:true.`,
              `If it does NOT match, do not confirm — navigate again. The server will catch a wrong deletion afterwards, but catching it before is better.`
            ]
          }, null, 2) }] };
        }

        // Baseline taken NOW, immediately before the keystroke, so it cannot be stale.
        const beforeSnap = await snapshotVoucherIdsForDate(isoDate, company);
        if ('error' in beforeSnap) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: `Could not read the day's vouchers before deleting (${beforeSnap.error}). Refusing to press Alt+D without a baseline — the check afterwards is the only thing proving the right voucher went.` });
        }
        if (!beforeSnap.ids.includes(String(args.masterId))) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `master_id ${args.masterId} is not among the ${beforeSnap.ids.length} vouchers Tally reports for ${isoDate}. Refusing — the baseline and the target disagree.`, retryable: false });
        }

        const logs: string[] = [];
        const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        // Alt+D, then Tally's Yes/No confirmation. The wait between matters: the prompt has to be up
        // before the confirm lands, or the "y" goes wherever focus happens to be.
        const keys = [
          { action: 'combo', value: 'alt+d' },
          { action: 'wait', value: '900' },
          { action: 'key', value: 'y' },
          { action: 'wait', value: '1500' }
        ];
        const resp = await callGuiAgent('sendkeys', { keys }, 45, dataPath, logs);
        // A typed refusal (someone at the keyboard, PC locked, another AI window busy) means NO
        // keystroke was sent, so the outcome is known: nothing happened. Say that, not "unverified".
        const refusedDel = agentErrorResult(resp, logs);
        if (refusedDel) {
          auditLog('gui-delete-voucher', args, 'denied', Date.now() - start);
          return refusedDel;
        }
        if (!resp) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', { message: 'The GUI agent did not respond, so it is UNKNOWN whether the keystroke landed. Check the Day Book before retrying.', logs: logs.join('\n') });
        }

        const afterSnap = await snapshotVoucherIdsForDate(isoDate, company);
        if ('error' in afterSnap) {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: `Alt+D was sent, but the day's vouchers could not be re-read (${afterSnap.error}), so the outcome is UNVERIFIED. Check ${isoDate} in the Day Book yourself before doing anything else.`, logs: logs.join('\n') });
        }

        const outcome = classifyGuiDeleteOutcome(String(args.masterId), beforeSnap.ids, afterSnap.ids);
        const common = { outcome: outcome.status, target: preview, removedMasterIds: outcome.removed, vouchersOnDateBefore: beforeSnap.ids.length, vouchersOnDateAfter: afterSnap.ids.length };

        if (outcome.status === 'deleted') {
          auditLog('gui-delete-voucher', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ success: true, ...common, note: 'Verified: exactly this voucher disappeared and nothing else on that date changed.' }, null, 2) }] };
        }
        if (outcome.status === 'nothing-happened') {
          auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', {
            message: `Nothing was deleted — all ${beforeSnap.ids.length} vouchers on ${isoDate} are still there. Alt+D most likely never reached a voucher screen.`,
            remedy: 'Call gui-screenshot: a confirmation dialog may still be open, or Tally may be on a different screen. Escape back to the Gateway, navigate to the voucher again, and confirm by screenshot before retrying.',
          });
        }
        // Both remaining outcomes mean a voucher nobody asked about is gone. This is the failure the
        // whole before/after check exists to surface, so it is stated in full and never softened.
        auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', {
          message: outcome.status === 'wrong-voucher'
            ? `WRONG VOUCHER DELETED. master_id ${args.masterId} is still present, but ${outcome.unexpectedlyRemoved.join(', ')} disappeared from ${isoDate}. Alt+D was pressed on something else.`
            : `COLLATERAL DELETION. The intended voucher went, but so did ${outcome.unexpectedlyRemoved.join(', ')} on ${isoDate}.`,
          remedy: `TELL THE USER NOW, before doing anything else. On an Edit Log company the deleted voucher's contents are in the Edit Log (Gateway > Display > Exception Reports > Edit Log, or the Day Book with Alt+F1), so it can be re-entered — but it must be done deliberately. Do NOT retry this tool until the books are reconciled.`,
          logs: JSON.stringify(common),
        });
      } catch (err) {
        auditLog('gui-delete-voucher', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'gui-delete-voucher failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'alter-voucher',
    {
      title: 'Alter Voucher (correct in place)',
      description: `Corrects an EXISTING voucher in place by posting ACTION="Alter" keyed on the voucher's own REMOTEID / VCHKEY. This is the correction route for TallyPrime Edit Log builds where both Cancel and Delete are refused ("Cannot delete unnamed object: VOUCHER") — there, a mis-booked voucher is otherwise uncorrectable. Alter REPLACES content rather than merging: if you pass entries[] they become the voucher's COMPLETE new ledger lines (and must balance); fields you omit keep whatever Tally currently holds, including GST details and flags this server does not model. Two-phase and master_id-bound like delete-voucher: call with dryRun:true to see the resolved voucher and the exact XML, then re-call with that masterId and confirm:true. If any alter form makes Tally CREATE a voucher instead of matching (which would leave the original plus a duplicate) the call ABORTS immediately. On an Edit Log company the change is recorded in the Edit Log. Refused when READONLY_MODE=true.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        voucherType: z.string().min(1).describe('voucher type exactly as it exists in the company; checked against the voucher master_id points to'),
        masterId: z.string().optional().describe('immutable Tally master_id (from a dryRun preview / locate-voucher). REQUIRED to confirm.'),
        voucherNumber: z.string().optional().describe('exact voucher number — used only to resolve the target when masterId is absent'),
        date: z.string().optional().describe("the target voucher's CURRENT date (YYYY-MM-DD); narrows a by-number lookup"),
        entries: z.array(voucherEntrySchema).optional().describe('the COMPLETE new set of ledger lines, replacing all existing ones. Must balance (sum of dr == sum of cr). Omit to leave the accounting untouched.'),
        inventory: z.array(inventoryLineSchema).optional().describe('the COMPLETE new set of inventory lines, replacing all existing ones. Omit to leave stock untouched.'),
        newDate: z.string().optional().describe('optional new voucher date (YYYY-MM-DD). Omit to keep the current date.'),
        newVoucherNumber: z.string().optional().describe('optional new voucher number. Omit to keep the current one.'),
        narration: z.string().optional().describe('optional new narration (replaces the existing one)'),
        reference: z.string().optional().describe('optional new Reference / Ref No (replaces the existing one)'),
        partyLedger: z.string().optional().describe('optional new party ledger (PARTYLEDGERNAME)'),
        confirm: z.boolean().optional().describe('must be true (together with masterId) to actually write. Without it the call returns a preview.'),
        dryRun: z.boolean().optional().describe('if true, resolve + validate and echo the exact XML that WOULD be posted, writing nothing'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('alter-voucher', args, 'denied');
        return errorResult('READONLY');
      }
      for (const [label, value] of [['date', args.date], ['newDate', args.newDate]] as const) {
        if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          auditLog('alter-voucher', args, 'denied');
          return errorResult('PRECONDITION_FAILED', { message: `${label} must be in YYYY-MM-DD format.`, retryable: false });
        }
      }
      const patch: VoucherPatch = {
        entries: args.entries, inventory: args.inventory, date: args.newDate,
        narration: args.narration, voucherNumber: args.newVoucherNumber,
        reference: args.reference, partyLedger: args.partyLedger,
      };
      // An alter with nothing to change would still post a write — refuse rather than touch the voucher.
      const changes = Object.entries(patch).filter(([, v]) => v !== undefined).map(([k]) => k);
      if (!changes.length) {
        auditLog('alter-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Nothing to alter. Supply at least one of entries, inventory, newDate, newVoucherNumber, narration, reference, partyLedger.', retryable: false });
      }
      // Replacement entries carry the same invariants a create does — an alter can unbalance a voucher
      // just as easily as a create can.
      if (args.entries?.length) {
        if (args.entries.some(e => !(e.amount > 0))) {
          auditLog('alter-voucher', args, 'denied');
          return errorResult('PRECONDITION_FAILED', { message: 'Every entry amount must be greater than 0.', retryable: false });
        }
        const bal = voucherBalance(args.entries);
        if (!bal.balanced) {
          auditLog('alter-voucher', args, 'denied');
          return errorResult('UNBALANCED', { message: `Replacement entries do not balance: debits ${bal.debit} != credits ${bal.credit}.` });
        }
      }
      const argMasterId = (args.masterId || '').trim();
      if (!argMasterId && !(args.voucherNumber || '').trim()) {
        auditLog('alter-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Provide masterId (from a preview / locate-voucher), or voucherNumber (+ optional date) to preview the voucher.', retryable: false });
      }

      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('alter-voucher', args, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;

      // Every ledger the replacement lines reference must exist, or the alter would post to nowhere.
      if (args.entries?.length || args.partyLedger) {
        const knownLedgers = await fetchMasterNames('ledger', company);
        const referenced = [...(args.entries || []).map(e => e.ledger), ...(args.partyLedger ? [args.partyLedger] : []),
          ...(args.inventory || []).flatMap(i => i.accountingLedger ? [i.accountingLedger] : [])];
        const missing = knownLedgers.length ? findMissingMasters(referenced, knownLedgers) : [];
        if (missing.length) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('MASTER_NOT_FOUND', { message: `Unknown ledger(s): ${missing.join(', ')}. Nothing was altered.`, retryable: false });
        }
      }

      // Resolve the REAL voucher, so the preview is truthful and a stale/renumbered id fails closed
      // BEFORE the write — the same boundary delete-voucher enforces.
      let located: any;
      if (argMasterId) {
        const loc = await locateByMasterId(argMasterId, company);
        if ('error' in loc) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        if (!loc.voucher) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `No voucher with master_id ${argMasterId} exists in ${company}.`, retryable: false });
        }
        located = loc.voucher;
        if (String(located.voucher_type) !== args.voucherType) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `master_id ${argMasterId} is a ${located.voucher_type} voucher (#${located.voucher_number}), not a ${args.voucherType}. Refusing — re-check the target.`, retryable: false });
        }
      } else {
        const loc = await locateVouchers(args.voucherType, args.voucherNumber!, args.date || '1990-04-01', args.date || '2099-03-31', company);
        if ('error' in loc) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('UNKNOWN', { message: loc.error });
        }
        const outcome = interpretVoucherLookup(loc.rows);
        if (outcome.status === 'not_found') {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Could not locate ${args.voucherType} #${args.voucherNumber}${args.date ? ' dated ' + args.date : ''}. Check the number/date, or pass masterId.`, retryable: false });
        }
        if (outcome.status === 'ambiguous') {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Ambiguous: ${outcome.masterIds.length} vouchers match ${args.voucherType} #${args.voucherNumber} (master_ids: ${outcome.masterIds.join(', ')}). Re-call with masterId to pick exactly one.`, retryable: false });
        }
        located = outcome.voucher;
      }

      const masterId = String(located.master_id);
      const isoDate = toIsoDate(located.date) || args.date;
      const voucherNumber = located.voucher_number != null && String(located.voucher_number).length ? String(located.voucher_number) : undefined;
      // A cancelled voucher has no content worth correcting; altering one silently would look like it
      // worked while the row stays cancelled.
      if (located.is_cancelled === true || String(located.is_cancelled).toLowerCase() === 'yes') {
        auditLog('alter-voucher', args, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `master_id ${masterId} is a CANCELLED voucher; altering it would not restore it. Post a fresh voucher instead.`, retryable: false });
      }

      const ex = isoDate ? await fetchVoucherExportBlock(masterId, String(located.voucher_type), voucherNumber, isoDate, company) : { error: 'Missing voucher date.' };
      const voucherTag = ex.block ? (ex.block.match(/<VOUCHER\b[^>]*>/) || [''])[0] : '';
      const variants = ex.block ? buildAlterVariants(ex.block, patch, String(located.voucher_type), voucherNumber, isoDate, company) : [];
      const preview = {
        master_id: masterId, date: located.date, voucher_number: located.voucher_number,
        voucher_type: located.voucher_type, reference: located.reference, party_ledger: located.party_ledger,
        amount: located.amount, is_cancelled: located.is_cancelled,
        export_block_found: !!ex.block, voucher_tag: voucherTag || undefined, candidate_tags: ex.candidates,
        changes,
      };

      const gate = decideDeleteGate({ dryRun: args.dryRun, confirm: args.confirm, hasMasterId: !!argMasterId });
      if (gate === 'dryRun') {
        auditLog('alter-voucher', args, 'dryrun', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ dryRun: true, wouldAlter: preview, forms: variants.map(v => ({ form: v.name, xml: v.xml })) }, null, 2) }] };
      }
      if (gate === 'needs_confirm') {
        auditLog('alter-voucher', args, 'denied', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ requiresConfirmation: true, wouldAlter: preview, message: `This will REPLACE the content of the voucher above (${changes.join(', ')}). To proceed, re-call alter-voucher with masterId:"${masterId}", voucherType:"${located.voucher_type}", confirm:true.` }) }] };
      }

      if ('error' in ex && ex.error) {
        auditLog('alter-voucher', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `${ex.error} Nothing was altered (master_id ${masterId}).` });
      }
      if (!ex.block) {
        auditLog('alter-voucher', args, 'error', Date.now() - start);
        const n = ex.candidates?.length ?? 0;
        return errorResult('PRECONDITION_FAILED', { message: `Could not isolate the export block for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'} on ${isoDate ?? '?'}); ${n} candidate block(s) by number/type. Nothing was altered.`, retryable: false });
      }
      // PRE-WRITE GATE 1. Alter REPLACES content, and applyPatchToBlock re-imports the block we fetched.
      // If that block came back without its accounting lines and the patch does not supply any, the alter
      // would write the voucher back EMPTY — a date-only correction would silently destroy the entries it
      // was meant to preserve. This build's $MasterID collection really does return such a block, so this
      // is a live hazard rather than a defensive formality.
      if (alterWouldBlankVoucher(ex.block, patch)) {
        auditLog('alter-voucher', args, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', {
          message: `Refusing to alter master_id ${masterId}: the export block Tally returned carries no ledger entries, and this patch does not supply any (changing ${changes.join(', ')}). Applying it would REPLACE the voucher with one that has no accounting lines. NOTHING WAS WRITTEN.`,
          remedy: 'Re-send the patch with the complete intended entries[], which replaces the lines outright and does not depend on what the export returned.',
          retryable: false,
        });
      }
      // PRE-WRITE GATE 2. An Alter that cannot match does not fail — Tally creates a new voucher instead.
      // buildAlterVariants returns no forms for a voucher carrying neither REMOTEID nor VCHKEY, which is
      // the only honest answer for a legacy/hand-keyed one: there is nothing to key on. Refusing here
      // means nothing is written at all, rather than the caller learning it from a created>0 response
      // with a duplicate already in the books.
      if (!variants.length) {
        auditLog('alter-voucher', args, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', {
          message: `master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'}${isoDate ? ' on ' + isoDate : ''}) has no stored REMOTEID or VCHKEY — a legacy/hand-keyed voucher. No XML alter form can target it, and attempting one would make Tally CREATE a duplicate rather than alter it. NOTHING WAS WRITTEN.`,
          remedy: 'Correct it in the Tally GUI, or post a correcting entry instead.',
          retryable: false,
        });
      }
      const attempts: Array<{ form: string; altered: number; created: number; error?: string }> = [];
      for (const v of variants) {
        const resp = await pushXml(v.xml);
        const busy = busyWriteResult(resp, { masterId });
        if (busy) {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return busy;
        }
        attempts.push({ form: v.name, altered: resp.altered, created: resp.created, error: resp.error ? String(resp.error).slice(0, 140) : undefined });
        const outcome = interpretAlterResponse(resp, masterId);
        if (outcome.status === 'created_instead') {
          auditLog('alter-voucher', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `Aborted: alter form "${v.name}" made Tally CREATE ${outcome.created} voucher(s) instead of altering master_id ${masterId}. A DUPLICATE NOW EXISTS and the original is unchanged — find the new voucher in the Day Book and remove it. No further alter forms were tried. Attempts: ${JSON.stringify(attempts)}`, retryable: false });
        }
        if (outcome.status === 'altered') {
          auditLog('alter-voucher', args, 'success', Date.now() - start);
          // `after`: the date and number the voucher now carries, as YYYY-MM-DD in local time (preview.date
          // is a Date, which JSON turns into a UTC timestamp). Show-after-post opens the Day Book on it.
          const after = { date: args.newDate || isoDate, voucherNumber: args.newVoucherNumber ?? voucherNumber };
          return { content: [{ type: 'text', text: toolJson({ success: true, altered: outcome.altered, alterForm: v.name, masterId, changes, voucher: preview, after }) }] };
        }
      }
      auditLog('alter-voucher', args, 'error', Date.now() - start);
      return errorResult('PRECONDITION_FAILED', { message: `No alter form was accepted for master_id ${masterId} (${located.voucher_type} #${voucherNumber ?? '?'}). Nothing was altered. Per-form results: ${JSON.stringify(attempts)}`, retryable: false });
    }
  );

  mcpServer.registerTool(
    'delete-vouchers',
    {
      title: 'Delete Vouchers (batch, permanent)',
      description: `PERMANENTLY deletes MANY vouchers in one call (batch of the single delete-voucher). Same two-phase, master_id-bound safety: run with dryRun:true first — every target is resolved and verified against Tally and a preview is returned WITH each voucher's master_id; then re-call with those masterId values on each target, expectedCount set to the number of targets, and confirm:true. On confirm EVERY target MUST carry masterId (a number-only batch is refused — a number can be renumbered) and expectedCount MUST equal the target count (a mis-sized list aborts before any write). The batch first resolves ALL targets and aborts with details (nothing deleted) if any is ambiguous / wrong-type / errored; a target whose master_id no longer exists is treated as already-deleted (idempotent skip). Deletion is per-voucher XML: it works for vouchers WE authored with a stamped REMOTEID; a legacy/hand-keyed voucher with no stored REMOTEID comes back status:"requires_gui" (delete those via the GUI Alt+D) rather than failing the batch. If any delete makes Tally CREATE a row (a mis-key) the whole batch HALTS immediately. Max 200 targets. Refused when READONLY_MODE=true.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name; defaults to the active company'),
        targets: z.array(z.object({
          voucherType: z.string().min(1).describe('voucher type exactly as it exists in the company (company-specific types included); checked against the voucher master_id points to'),
          masterId: z.string().optional().describe('immutable Tally master_id (from a dryRun preview / locate-voucher). REQUIRED on every target to confirm.'),
          voucherNumber: z.string().optional().describe('exact voucher number — used only to PREVIEW/resolve when masterId is absent'),
          date: z.string().optional().describe("the voucher's date (YYYY-MM-DD); narrows a by-number preview")
        })).min(1).max(200).describe('the vouchers to delete (1..200). Preview by number, confirm by masterId.'),
        expectedCount: z.number().int().nonnegative().optional().describe('REQUIRED to confirm: the number of vouchers you intend to delete; must equal targets.length or the batch aborts'),
        dryRun: z.boolean().optional().describe('if true, resolve + return what WOULD be deleted and post nothing'),
        confirm: z.boolean().optional().describe('must be true (with masterId on every target and a matching expectedCount) to actually delete; otherwise previews')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('delete-vouchers', args, 'denied');
        return errorResult('READONLY');
      }
      const targets = args.targets || [];
      for (const t of targets) {
        if (t.date && !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) {
          auditLog('delete-vouchers', args, 'denied');
          return errorResult('PRECONDITION_FAILED', { message: `target date must be YYYY-MM-DD (got "${t.date}").`, retryable: false });
        }
      }
      // Reconcile the EXACT loaded company once (fail closed), like every write tool.
      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('delete-vouchers', args, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;

      // Phase 1: resolve EVERY target against Tally, truthfully (this is the preview).
      const resolved = await Promise.all(targets.map(t => resolveDeleteTarget(t, company)));
      const previews = resolved.map((r, i) => deleteTargetPreview(targets[i], r));

      const withMaster = targets.filter(t => (t.masterId || '').trim()).length;
      const gate = decideBatchDeleteGate({ dryRun: args.dryRun, confirm: args.confirm, total: targets.length, withMaster, expectedCount: args.expectedCount });

      if (gate.gate === 'dryRun') {
        auditLog('delete-vouchers', args, 'dryrun', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ dryRun: true, count: targets.length, wouldDelete: previews }) }] };
      }
      if (gate.gate === 'needs_confirm') {
        auditLog('delete-vouchers', args, 'denied', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ requiresConfirmation: true, count: targets.length, wouldDelete: previews, message: gate.error || `This will PERMANENTLY delete ${targets.length} voucher(s) (irreversible). Re-call with masterId on every target, expectedCount:${targets.length}, and confirm:true.` }) }] };
      }

      // gate === 'proceed'. Fail closed BEFORE any write if any target is ambiguous / wrong-type / errored
      // — never delete a partial batch built on a bad row. 'already_gone' is fine (idempotent skip).
      const blocking = resolved.filter(r => r.status === 'ambiguous' || r.status === 'mismatch' || r.status === 'error' || r.status === 'not_found');
      if (blocking.length) {
        auditLog('delete-vouchers', args, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `${blocking.length} of ${targets.length} target(s) did not resolve cleanly — nothing was deleted. Fix these and retry: ${blocking.map(b => b.message).join(' | ')}`, retryable: false });
      }

      // Phase 2: delete each live target. Halt the whole batch the instant a delete makes Tally CREATE.
      const results: any[] = [];
      let deleted = 0, skipped = 0, requiresGui = 0, failed = 0;
      for (let i = 0; i < resolved.length; i++) {
        const r = resolved[i];
        if (r.status === 'already_gone') { results.push({ ...previews[i], status: 'already_gone' }); skipped++; continue; }
        const out = await deleteResolvedVoucher(r.located, company);
        if (out.status === 'busy') {
          // Stop here: every further target would wait out the same load and be refused the same way.
          auditLog('delete-vouchers', args, 'error', Date.now() - start);
          return errorResult('BUSY', {
            message: `${out.message} Stopped at master_id ${r.located.master_id}: ${deleted} voucher(s) were deleted before this; it and the remaining ${resolved.length - i - 1} target(s) were NOT processed.`,
            remedy: `Wait about ${out.retryAfterSec}s, then call delete-vouchers again with only the targets not yet deleted (a target already deleted would come back as already_gone anyway).`,
            extra: { retryAfterSec: out.retryAfterSec, holderTool: out.holderTool, deleted, results },
          });
        }
        if (out.status === 'created_instead') {
          auditLog('delete-vouchers', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `HALTED mid-batch: deleting master_id ${r.located.master_id} made Tally CREATE ${out.created} voucher(s) via form "${out.form}". ${deleted} voucher(s) were deleted before this; check the Day Book. Remaining targets were NOT processed.`, retryable: false });
        }
        if (out.status === 'deleted') { deleted++; results.push({ master_id: String(r.located.master_id), voucher_type: r.located.voucher_type, voucher_number: r.located.voucher_number, status: 'deleted', deleteForm: out.deleteForm }); }
        else if (out.status === 'requires_gui') { requiresGui++; results.push({ master_id: String(r.located.master_id), voucher_type: r.located.voucher_type, voucher_number: r.located.voucher_number, status: 'requires_gui', message: out.message }); }
        else { failed++; results.push({ master_id: String(r.located.master_id), voucher_type: r.located.voucher_type, voucher_number: r.located.voucher_number, status: 'failed', message: out.message }); }
      }
      auditLog('delete-vouchers', args, failed > 0 ? 'error' : 'success', Date.now() - start);
      return { content: [{ type: 'text', text: toolJson({ success: failed === 0, deleted, skipped, requiresGui, failed, results }) }] };
    }
  );

  mcpServer.registerTool(
    'undo-batch',
    {
      title: 'Undo Batch (delete what one batch posted)',
      description: `Deletes EXACTLY the vouchers one create-vouchers / import-vouchers batch posted, identified by the batchId that call returned — nothing else. Two-step: the default (dryRun true) previews, from the batch journal and a live read of each voucher, the list that would be deleted (masterId, voucherType, voucherNumber, date, amount) plus any that cannot be: a voucher CHANGED in Tally after the batch posted it (date, type, ledgers or amounts differ) is refused with VOUCHER_CHANGED and left alone, and one already deleted is just recorded. A voucher that was already in Tally before the batch (the batch's row carried the same reference or REMOTEID, so Tally altered it instead of creating one) is listed under existedBefore and NOT deleted; one Tally altered that cannot be proven new, one found in Tally only when a row whose answer was lost was re-sent, and a row sent with an unknown outcome whose re-send met possible matches (candidateMasterIds) are listed under needsConfirmation. Delete any of them only if the user confirms, by re-calling with its masterId in confirmMasterIds. Other rows sent with an unknown outcome are listed under unresolved: check them in the Day Book. SHOW THE USER THE LIST, then re-call with dryRun:false and confirm:true to delete. Refused with BUSY while a create-vouchers / import-vouchers call is still posting the same batch. Deletion goes through the same safe master_id-bound path as delete-vouchers, one voucher at a time; a voucher Tally will only delete on screen (Edit Log builds) comes back requires_gui — delete it with gui-delete-voucher, then run undo-batch again. Deleting is permanent. Refused when READONLY_MODE=true (preview included).`,
      inputSchema: {
        batchId: z.string().min(1).describe('the batchId returned by create-vouchers or import-vouchers (b-YYYYMMDD-HHMMSS-xxxxxx)'),
        dryRun: z.boolean().optional().describe('default true: preview only. Set false together with confirm:true to delete.'),
        confirm: z.boolean().optional().describe('must be true (with dryRun:false) to delete, after the user has seen the preview'),
        targetCompany: z.string().optional().describe('optional; must be the company the batch was posted to (the journal records it)'),
        confirmMasterIds: z.array(z.string()).optional().describe('master ids listed under existedBefore / needsConfirmation that the USER has confirmed may be deleted anyway (they are still checked for changes)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('undo-batch', args, 'denied');
        return errorResult('READONLY');
      }
      if (!isValidBatchId(args.batchId)) {
        auditLog('undo-batch', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: `"${args.batchId}" is not a batchId (expected b-YYYYMMDD-HHMMSS-xxxxxx).`, retryable: false });
      }
      const journals = getBatchJournalStore();
      // Held for the preview too, so neither reads a journal a running post is still rewriting, and an undo
      // can never run while a resume of the same batch posts (whose saves would put back 'success').
      let lock: ReturnType<BatchJournalStore['lock']>;
      try {
        lock = journals.lock(args.batchId, 'undo-batch');
      } catch (err) {
        // The journal folder cannot be written (read-only or locked data folder): without the batch lock an
        // undo could race a resume of the same batch, so refuse rather than go on unguarded.
        auditLog('undo-batch', args, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `Batch ${args.batchId} could not be locked: ${err instanceof Error ? err.message : String(err)}. Nothing was deleted.`, remedy: 'Check that the Tally data folder is writable, then run undo-batch again.', retryable: true });
      }
      if (!lock.ok) {
        auditLog('undo-batch', args, 'denied', Date.now() - start);
        return errorResult('BUSY', {
          message: describeBatchBusy(args.batchId, lock.holder),
          remedy: 'Wait for that call to finish, then run undo-batch again.',
          extra: { retryAfterSec: lock.retryAfterSec, batchId: args.batchId, ...(lock.holder ? { holderTool: lock.holder.tool } : {}) },
        });
      }
      try {
        const journal = journals.load(args.batchId);
        if (!journal) {
          auditLog('undo-batch', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `No journal for batch ${args.batchId}. Journals are kept for 30 days in this machine's data folder.`, remedy: 'Find the vouchers with find-voucher-by-reference / list-vouchers and use delete-vouchers.', retryable: false });
        }
        // The batch's own company, never "whatever is loaded": a master_id means nothing in another company.
        if (args.targetCompany && args.targetCompany.trim().toLowerCase() !== journal.company.trim().toLowerCase()) {
          auditLog('undo-batch', args, 'denied', Date.now() - start);
          return errorResult('COMPANY_MISMATCH', { message: `Batch ${args.batchId} was posted to "${journal.company}", not "${args.targetCompany}". Nothing was deleted.` });
        }
        const target = await resolveExactLoadedCompany(journal.company);
        if (!target.ok) {
          auditLog('undo-batch', args, 'error', Date.now() - start);
          return errorResult('COMPANY_NOT_FOUND', { message: `Batch ${args.batchId} was posted to "${journal.company}": ${target.message}`, retryable: false });
        }
        const company = target.name;
        let busyStop: Extract<ResolvedDeleteResult, { status: 'busy' }> | null = null;
        const deps = {
          resolve: (masterId: string, voucherType: string) => resolveUndoTarget(masterId, voucherType, mid => locateByMasterId(mid, company)),
          // The proof that an altered (or re-sent) row's voucher is this batch's own (planUndo).
          findByRemoteId: makeRemoteIdChecker(company),
          fetchBlock: async (located: any) => {
            const iso = toIsoDate(located.date);
            if (!iso) return { error: 'missing voucher date' };
            const num = located.voucher_number != null && String(located.voucher_number).length ? String(located.voucher_number) : undefined;
            const ex = await fetchVoucherExportBlock(String(located.master_id), String(located.voucher_type), num, iso, company);
            return ex.block ? { block: ex.block } : { error: ex.error ?? 'could not isolate the voucher export block' };
          },
          // A delete refused because another AI window is reloading Tally (#26) wrote nothing. The first one
          // stops the undo: the rest are not attempted (each would wait out the same load and be refused),
          // and the whole call reports BUSY below.
          deleteOne: async (located: any) => {
            if (busyStop) return { status: 'failed', message: `Not attempted: ${busyStop.message}` };
            const out = await deleteResolvedVoucher(located, company);
            if (out.status === 'busy') { busyStop = out; return { status: 'failed', message: out.message }; }
            return out;
          },
        };
        const plan = await planUndo(journal, deps, { confirmMasterIds: new Set((args.confirmMasterIds ?? []).map(m => String(m).trim())) });
        const view = plan.map(({ located: _l, ...p }) => p);
        const summary = {
          batchId: journal.batchId, company: journal.company, postedAt: journal.createdAt,
          wouldDelete: view.filter(p => p.status === 'will_delete'),
          refusedChanged: view.filter(p => p.status === 'changed'),
          existedBefore: view.filter(p => p.status === 'existed_before'),
          needsConfirmation: view.filter(p => p.status === 'needs_confirmation'),
          alreadyGone: view.filter(p => p.status === 'already_gone'),
          unresolved: view.filter(p => p.status === 'error'),
        };
        if (args.dryRun !== false || args.confirm !== true) {
          auditLog('undo-batch', args, 'dryrun', Date.now() - start);
          const count = summary.wouldDelete.length;
          return { content: [{ type: 'text', text: toolJson({
            dryRun: true, ...summary,
            message: count
              ? `This will PERMANENTLY delete ${count} voucher(s) posted by batch ${journal.batchId}. Show the user the list; to proceed re-call with dryRun:false and confirm:true.`
              : `Nothing to delete for batch ${journal.batchId}.`,
          }, null, 2) }] };
        }
        if (!summary.wouldDelete.length && summary.refusedChanged.length) {
          auditLog('undo-batch', args, 'denied', Date.now() - start);
          return errorResult('VOUCHER_CHANGED', { message: `Every remaining voucher of batch ${journal.batchId} was changed after it was posted, so none was deleted: ${summary.refusedChanged.map(p => p.message).join(' | ')}` });
        }
        const out = await executeUndo(journal, plan, deps, () => journals.save(journal));
        const deleted = out.results.filter(r => r.status === 'deleted').length;
        const stoppedBusy = busyStop as Extract<ResolvedDeleteResult, { status: 'busy' }> | null;
        if (stoppedBusy) {
          auditLog('undo-batch', { batchId: args.batchId, deleted, busy: true }, 'error', Date.now() - start);
          return errorResult('BUSY', {
            message: `${stoppedBusy.message} The undo stopped there: ${deleted} voucher(s) were deleted and recorded in the journal; the rest were not touched.`,
            remedy: `Wait about ${stoppedBusy.retryAfterSec}s, then run undo-batch again with the same batchId (preview first): it picks up where this one stopped.`,
            extra: { retryAfterSec: stoppedBusy.retryAfterSec, holderTool: stoppedBusy.holderTool, batchId: journal.batchId, deleted, results: out.results },
          });
        }
        const problems = out.results.filter(r => r.status !== 'deleted' && r.status !== 'already_gone').length;
        auditLog('undo-batch', { batchId: args.batchId, deleted, problems }, out.halted || problems ? 'error' : 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ success: !out.halted && problems === 0, batchId: journal.batchId, deleted, halted: out.halted, results: out.results }, null, 2) }], isError: out.halted };
      } finally {
        lock.release();
      }
    }
  );

  mcpServer.registerTool(
    'import-vouchers',
    {
      title: 'Import Vouchers from CSV / Excel',
      description: `Posts vouchers straight from a .csv or .xlsx file on the Tally PC — use this instead of reading a file and re-typing its rows into create-vouchers. You describe the MAPPING (which column is the date, amount, reference, ledgers); the server reads every row itself. Shape A: one row = one two-line voucher (debitLedger / creditLedger columns, or a constant for one side such as creditLedgerConstant:"Sales"). Shape B: several rows = one voucher, grouped by groupBy, each row one ledger line with side (Dr/Cr), debit/credit amount columns, or a signed amount. dryRun defaults to TRUE: it validates every voucher with the same checks as create-vouchers and returns the totals per voucher type, the first few vouchers as they would be posted, and EVERY error by spreadsheet row number (header = row 1) — show these to the user. Then call again with dryRun:false to post in chunks (default 50) under ONE batchId: resume an interrupted import with resumeBatchId, take it back with undo-batch. If a post timed out with no batchId, call it again unchanged: it posts nothing and names the batchId to resume. OUTCOME_UNKNOWN rows (sent, answer lost) without a reference are only re-sent once the user has checked the Day Book and you list their spreadsheet rows in resendUnknownRows. skipIfExists (default true) skips rows whose reference is already in Tally. The file must be inside Documents, Downloads, Desktop, the Tally data folder or TALLY_ALLOWED_IMPORT_ROOTS. Posting is refused when READONLY_MODE=true.`,
      inputSchema: importVouchersInputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args, extra) => {
      const start = Date.now();
      const dryRun = args.dryRun !== false;
      const audit = { path: args.path, sheet: args.sheet, dryRun, atomic: args.atomic, resumeBatchId: args.resumeBatchId };
      // The preview reads Tally and writes nothing, so it stays available in READONLY_MODE; posting does not.
      if (!dryRun && process.env.READONLY_MODE === 'true') {
        auditLog('import-vouchers', audit, 'denied');
        return errorResult('READONLY');
      }
      const where = checkImportPath(args.path, allowedImportRoots(), isPathWithinRoots);
      if (!where.ok) {
        auditLog('import-vouchers', audit, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: where.message, retryable: false });
      }
      const loaded = loadImportTable(where.resolved, args.sheet);
      if (!loaded.ok) {
        auditLog('import-vouchers', audit, 'error', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: loaded.message, retryable: false });
      }
      const conv = convertRows(loaded.table, args.mapping, { skipIfExists: args.skipIfExists ?? true });
      if (!conv.ok) {
        auditLog('import-vouchers', audit, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: conv.message, remedy: 'Fix the mapping (column names must match the header row) and run the preview again.', retryable: false });
      }
      if (!conv.slots.length) {
        auditLog('import-vouchers', audit, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', { message: `No data rows below the header row in "${where.resolved}"${loaded.table.sheet ? ` (sheet "${loaded.table.sheet}")` : ''}.`, retryable: false });
      }
      const target = await resolveExactLoadedCompany(args.targetCompany || activeCompany || null);
      if (!target.ok) {
        auditLog('import-vouchers', audit, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;
      const [period, knownLedgers, knownVoucherTypes] = await Promise.all([
        fetchPeriodForWrite(company),
        fetchMasterNames('ledger', company),
        fetchMasterNames('vouchertype', company),
      ]);
      const numbering = numberingExecOpts(company, period);
      // One position per voucher slot of the file, valid or not, so a resume after fixing bad rows lines
      // up with the journal. A slot that is not a voucher is a placeholder that is never sent to Tally.
      const rows = conv.slots.map(s => (s.voucher
        ? { ...s.voucher, targetCompany: company }
        : { voucherType: '', date: '', entries: [], invalidSourceRows: s.sourceRows } as unknown as VoucherArgs & { targetCompany?: string }));
      const preErrors = new Map<number, { code: string; message: string }>();
      conv.slots.forEach((s, i) => { if (s.error) preErrors.set(i, { code: s.error.code, message: s.error.message }); });
      const valid = conv.slots.map((s, i) => ({ s, i })).filter(x => x.s.voucher);
      const rowsLabel = (i: number) => conv.slots[i]!.sourceRows.join(', ');
      // Two rows deriving the same REMOTEID would make the second re-key the first voucher (the
      // create-vouchers rule); two rows sharing a manual voucher number would book the number twice.
      // Checked across the WHOLE file, not per chunk: the first row of each group posts, later ones are refused.
      for (const c of findRemoteIdCollisions(valid.map(x => x.s.voucher!))) {
        const [first, ...later] = c.rows.map(k => valid[k]!.i);
        for (const i of later) preErrors.set(i, { code: 'PRECONDITION_FAILED', message: `Row(s) ${rowsLabel(i)}: same voucher type, party and reference as row(s) ${rowsLabel(first!)} (REMOTEID ${c.remoteId}); posting both would overwrite the first. Not posted.` });
      }
      // Per financial year, as the Tally-side check is: a register spanning two years may restart INV-1.
      for (const g of await inBatchNumberClashes(valid.map(x => x.s.voucher!), numbering.numberingFor, period?.fyFrom)) {
        const [first, ...later] = g.rows.map(k => valid[k]!.i);
        for (const i of later) if (!preErrors.has(i)) preErrors.set(i, { code: 'DUPLICATE_NUMBER', message: `Row(s) ${rowsLabel(i)}: ${g.voucherType} voucher number "${g.voucherNumber}" is also used by row(s) ${rowsLabel(first!)} of this file in the same financial year (manual numbering). Not posted.` });
      }
      // resendUnknownRows names spreadsheet rows; the journal counts voucher slots.
      const unknownRows = new Set(args.resendUnknownRows ?? []);
      const confirmedNotPosted = new Set(conv.slots.flatMap((s, i) => (s.sourceRows.some(r => unknownRows.has(r)) ? [i] : [])));
      const ran = await runBatchWithJournal(rows, {
        tool: 'import-vouchers', company, atomic: args.atomic ?? false, dryRun, resumeBatchId: args.resumeBatchId,
        confirmedNotPosted, newBatch: args.newBatch, signal: extra?.signal,
        chunkSize: args.chunkSize ?? 50, source: { path: where.resolved, ...(loaded.table.sheet ? { sheet: loaded.table.sheet } : {}) },
        sourceRows: conv.slots.map(s => s.sourceRows), preErrors,
        period, knownLedgers, knownStockItems: [], knownVoucherTypes, checkExisting: makeReferenceChecker(company), ...numbering,
      });
      if (!ran.ok) {
        auditLog('import-vouchers', audit, 'denied', Date.now() - start);
        return ran.error;
      }
      const batch = ran.batch;
      const summary = summarizeImport(conv.slots, batch.results, { dryRun, sampleSize: args.sampleSize });
      const rowSpan = (from: number, to: number) => {
        const all = conv.slots.slice(from, to + 1).flatMap(s => s.sourceRows);
        return [Math.min(...all), Math.max(...all)];
      };
      const body = {
        ...(dryRun ? { dryRun: true } : { batchId: batch.batchId }),
        file: where.resolved, format: loaded.table.format,
        ...(loaded.table.sheet ? { sheet: loaded.table.sheet } : {}),
        company, totalRows: conv.totalRows, blankRowsSkipped: conv.blankRows, totalVouchers: conv.slots.length,
        ...(batch.aborted ? { aborted: true } : {}),
        ...summary,
        ...(batch.chunks ? { chunks: batch.chunks.map(c => ({ chunk: c.chunk, sourceRows: rowSpan(c.rows[0], c.rows[1]), posted: c.posted, skipped: c.skipped, errors: c.errors })) } : {}),
        ...(batch.journalError ? { journalError: batch.journalError } : {}),
        ...(batch.cancelled ? { cancelled: true } : {}),
        ...(batch.earlierBatch ? { earlierBatch: batch.earlierBatch } : {}),
        next: dryRun
          ? (batch.earlierBatch
            ? `These rows were already sent as batch ${batch.earlierBatch.batchId} (${batch.earlierBatch.posted} posted). Tell the user; to finish that import call again with dryRun:false and resumeBatchId:"${batch.earlierBatch.batchId}".`
            : 'Show the user the totals, the sample and the errors. To post, call import-vouchers again with the same path and mapping and dryRun:false.')
          : (batch.aborted
            ? 'Nothing was posted (atomic). Fix the rows listed in errors and run again.'
            : `Posted under batch ${batch.batchId ?? '(none)'}. If rows failed, fix them in the file and call again with resumeBatchId:"${batch.batchId}" (already-posted rows are not re-sent). Rows with OUTCOME_UNKNOWN may already be in Tally: ask the user to check the Day Book before listing any in resendUnknownRows. To take the whole import back: undo-batch.`),
      };
      const status = dryRun ? 'dryrun' : (batch.aborted || summary.invalid > 0 ? 'error' : 'success');
      auditLog('import-vouchers', { ...audit, batchId: batch.batchId, vouchers: conv.slots.length, invalid: summary.invalid }, status, Date.now() - start);
      return { content: [{ type: 'text', text: toolJson(body, null, 2) }], isError: !dryRun && !!batch.aborted };
    }
  );

  mcpServer.registerTool(
    'create-ledger',
    {
      title: 'Create Ledger',
      description: `creates a new GL ledger master in Tally Prime. Parent group must exactly match an existing group in Tally — validate using list-master tool with collection as group before calling. For a party ledger (under Sundry Debtors / Sundry Creditors) the mailing details, PAN and GST details can be set at creation — e.g. from an invoice; PAN must match characters 3-12 of the GSTIN when both are given. Those party details are read back after the write and any field Tally did not store is reported under partyVerification. To add details to a party that ALREADY exists, use update-party-details instead. Returns success status`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company'),
        name: z.string().describe('ledger name to create'),
        parentGroup: z.string().describe('exact parent group name — validate using list-master tool with collection as group'),
        openingBalance: z.number().optional().describe('optional opening balance. negative = debit, positive = credit'),
        mailingName: z.string().optional().describe('optional mailing name / display name'),
        address: z.array(z.string()).optional().describe('optional party address, one entry per line (without state / pincode, which have their own fields)'),
        state: z.string().optional().describe('optional party state, as Tally spells it (e.g. Maharashtra)'),
        country: z.string().optional().describe('optional party country (e.g. India)'),
        pincode: z.string().optional().describe('optional party pincode'),
        pan: z.string().optional().describe('optional party PAN / income-tax number (AAAAA9999A)'),
        gstRegistrationType: z.enum(['Regular', 'Composition', 'Unregistered', 'Consumer', 'Unknown']).optional().describe('optional GST registration type for party ledgers'),
        gstin: z.string().optional().describe('optional GSTIN number for party ledgers'),
        gstDutyHead: z.enum(['CGST', 'SGST', 'UTGST', 'IGST', 'Cess']).optional().describe('for a GST TAX ledger under "Duties & Taxes" (e.g. Output CGST): sets Type of duty = GST + the GST duty head, so gstr1-summary / gstr2-summary classify CGST/SGST/IGST correctly. Without it, tax ledgers post amounts but statutory GST returns stay empty (#135). NOTE: sales/purchase-ledger GST details (HSN/rate/nature) are not set here yet.'),
        dryRun: z.boolean().optional().describe('if true, validate and echo the posting WITHOUT writing to Tally')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('create-ledger', args, 'denied');
        return errorResult('READONLY');
      }
      if (!args.name || args.name.trim() === '') {
        auditLog('create-ledger', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Ledger name cannot be empty.', retryable: false });
      }

      const party = normalizePartyFields({
        mailingName: args.mailingName, address: args.address, state: args.state, country: args.country,
        pincode: args.pincode, pan: args.pan, gstRegistrationType: args.gstRegistrationType, gstin: args.gstin,
      });
      const { errors, warnings } = validatePartyFields(party);
      if (errors.length) {
        auditLog('create-ledger', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: `${errors.join(' ')} Nothing was created.`, retryable: false });
      }

      let inputParams = new Map<string, any>([
        ['name', args.name],
        ['parentGroup', args.parentGroup]
      ]);
      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);
      if (args.openingBalance !== undefined) inputParams.set('openingBalance', args.openingBalance);
      for (const [k, v] of Object.entries(party)) inputParams.set(k, v);
      if (args.gstDutyHead) inputParams.set('gstDutyHead', args.gstDutyHead);

      if (args.dryRun) {
        auditLog('create-ledger', args, 'dryrun', Date.now() - start);
        return dryRunEcho('ledger', inputParams, warnings.length ? { warnings } : undefined);
      }
      const resp = await push('ledger', inputParams);
      if (!resp.success) {
        auditLog('create-ledger', args, 'error', Date.now() - start);
        const busy = busyWriteResult(resp);
        if (busy) return busy;
        return errorResult('UNKNOWN', { message: resp.error || 'Failed to create ledger.' });
      }
      auditLog('create-ledger', args, 'success', Date.now() - start);

      // Party details only count once Tally has been seen to store them (see party.mts).
      let partyVerification: object | undefined;
      const { mailingName: _m, ...detailFields } = party;
      if (Object.keys(detailFields).length) {
        const read = await readPartyRows(args.targetCompany);
        const row = read.rows?.find(r => masterKey(String(r.party_name ?? '')) === masterKey(args.name));
        if (read.error) partyVerification = { verified: false, note: `Created, but the party details could not be read back to check them: ${read.error}` };
        else if (!row) partyVerification = { verified: false, note: 'Created, but the ledger is not under Sundry Debtors / Sundry Creditors, so its party details were not read back.' };
        else {
          const mismatches = verifyPartyFields(row, party);
          partyVerification = mismatches.length
            ? { verified: false, mismatches, note: 'Tally created the ledger but did not store these party details as sent. Tell the user which fields to enter by hand in Tally.' }
            : { verified: true };
        }
      }
      return {
        content: [{ type: 'text', text: toolJson({ success: true, created: resp.created, ...(warnings.length ? { warnings } : {}), ...(partyVerification ? { partyVerification } : {}) }) }]
      };
    }
  );

  mcpServer.registerTool(
    'set-ledger-gst',
    {
      title: 'Set Ledger GST Configuration',
      description: `Configures GST on an EXISTING ledger by ALTERing it (does not create). Use this to fix a tax ledger that was created without its GST settings — e.g. an "OUTPUT CGST" under Duties & Taxes whose TAXTYPE is "Others", so statutory GSTR-1 / GSTR-3B stay empty. Pass gstDutyHead (CGST/SGST/UTGST/IGST/Cess) and it stamps TAXTYPE=GST + GSTDUTYHEAD on the ledger — the exact tags a live TallyPrime GST tax ledger carries. Tally ALTER merges: only these GST fields change; the balance, parent, name, and everything else are preserved. Refused when READONLY_MODE=true. Use dryRun first to see the exact posting. NOTE: sales/purchase-ledger GST details (applicability / HSN / rate) are not set by this tool yet.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave blank to use the active company'),
        name: z.string().describe('EXACT name of the existing ledger to configure (validate with list-master / search-master first)'),
        gstDutyHead: z.enum(['CGST', 'SGST', 'UTGST', 'IGST', 'Cess']).describe('the GST duty head for this tax ledger under "Duties & Taxes"'),
        dryRun: z.boolean().optional().describe('if true, echo the ALTER posting WITHOUT writing to Tally')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('set-ledger-gst', args, 'denied');
        return errorResult('READONLY');
      }
      if (!args.name || args.name.trim() === '') {
        auditLog('set-ledger-gst', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Ledger name cannot be empty.', retryable: false });
      }

      let inputParams = new Map<string, any>([
        ['name', args.name],
        ['gstDutyHead', args.gstDutyHead]
      ]);
      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);

      if (args.dryRun) {
        auditLog('set-ledger-gst', args, 'dryrun', Date.now() - start);
        return dryRunEcho('ledger-gst', inputParams);
      }
      const resp = await push('ledger-gst', inputParams);
      if (!resp.success) {
        auditLog('set-ledger-gst', args, 'error', Date.now() - start);
        const busy = busyWriteResult(resp);
        if (busy) return busy;
        return errorResult('UNKNOWN', { message: resp.error || 'Failed to configure ledger GST.' });
      }
      auditLog('set-ledger-gst', args, 'success', Date.now() - start);
      return {
        content: [{ type: 'text', text: toolJson({ success: true, altered: resp.altered ?? resp.created, ledger: args.name, gstDutyHead: args.gstDutyHead }) }]
      };
    }
  );

  mcpServer.registerTool(
    'update-party-details',
    {
      title: 'Update Party Details',
      description: `Adds mailing / PAN / GST details to an EXISTING party ledger (under Sundry Debtors or Sundry Creditors) by ALTERing it — typically details read off an invoice. Pick the right party: on a purchase invoice it is the SELLER (a Sundry Creditor), on a sales invoice the BUYER (a Sundry Debtor); never the company's own details. Each field is compared with what Tally already holds: a blank field is filled, an equal one is left alone, and a DIFFERENT one is reported as a conflict and NOT written unless overwrite is true. Always call with dryRun first, show the user the plan (fills and conflicts), and only set overwrite after the user has confirmed each conflicting value. PAN must match characters 3-12 of the GSTIN when both are given. After the write the ledger is read back: verified=false with mismatches means Tally did not store those fields — relay that to the user rather than reporting success. Refused when READONLY_MODE=true. To create a new party with these details, use create-ledger.`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave blank to use the active company'),
        name: z.string().describe('name of the existing party ledger (validate with search-master / party-details first)'),
        mailingName: z.string().optional().describe('mailing name as printed on the invoice'),
        address: z.array(z.string()).optional().describe('address, one entry per line (without state / pincode, which have their own fields)'),
        state: z.string().optional().describe('state, as Tally spells it (e.g. Maharashtra)'),
        country: z.string().optional().describe('country (e.g. India)'),
        pincode: z.string().optional().describe('pincode'),
        pan: z.string().optional().describe('PAN / income-tax number (AAAAA9999A)'),
        gstRegistrationType: z.enum(['Regular', 'Composition', 'Unregistered', 'Consumer', 'Unknown']).optional().describe('GST registration type'),
        gstin: z.string().optional().describe('GSTIN / UIN'),
        overwrite: z.boolean().optional().describe('replace fields that already hold a DIFFERENT value. Only after the user has confirmed the new values; default false fills blanks only'),
        dryRun: z.boolean().optional().describe('if true, return the plan WITHOUT writing to Tally'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const tool = 'update-party-details';
      if (process.env.READONLY_MODE === 'true') {
        auditLog(tool, args, 'denied');
        return errorResult('READONLY');
      }
      if (!args.name || args.name.trim() === '') {
        auditLog(tool, args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Ledger name cannot be empty.', retryable: false });
      }
      const proposed = normalizePartyFields(args);
      if (!Object.keys(proposed).length) {
        auditLog(tool, args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'No details given. Supply at least one of mailingName, address, state, country, pincode, pan, gstRegistrationType, gstin.', retryable: false });
      }
      const { errors, warnings } = validatePartyFields(proposed);
      if (errors.length) {
        auditLog(tool, args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: `${errors.join(' ')} Nothing was changed.`, retryable: false });
      }
      // One company for every read and the ALTER, defaulting to the active company like every other write.
      // Leaving it unset let Tally apply the ALTER to ITS current company while the party rows were read
      // from the server's active one (pull() injects it), so the two could be different books.
      const target = await resolveExactLoadedCompany((args.targetCompany && args.targetCompany.trim()) || activeCompany || null);
      if (!target.ok) {
        auditLog(tool, args, 'error', Date.now() - start);
        return errorResult('COMPANY_NOT_FOUND', { message: target.message, retryable: false });
      }
      const company = target.name;

      // The ALTER must carry the exact stored name: Tally matches it byte-for-byte, and an ALTER that matches
      // nothing can create a new ledger instead. No master list means no way to know, so refuse.
      const known = await fetchMasterNames('ledger', company);
      if (!known.length) {
        auditLog(tool, args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'Could not read the ledger list from Tally, so the party could not be matched. Nothing was changed.', retryable: true });
      }
      const res = resolveMasterNames([args.name], known);
      if (res.ambiguous.length) {
        auditLog(tool, args, 'denied');
        return errorResult('MASTER_NOT_FOUND', {
          message: `Ambiguous ledger name ${JSON.stringify(args.name)} → ${res.ambiguous[0]!.candidates.map(c => JSON.stringify(c)).join(' | ')}. Nothing was changed.`,
          remedy: 'Pass the name exactly as stored (the candidates are JSON-quoted to show the difference).',
          retryable: false,
        });
      }
      const storedName = res.resolved.get(args.name);
      if (storedName === undefined) {
        auditLog(tool, args, 'denied');
        return errorResult('MASTER_NOT_FOUND', { message: `No ledger named "${args.name}". Nothing was changed.`, remedy: 'Find the party with search-master, or create it with create-ledger.', retryable: false });
      }

      const before = await readPartyRows(company);
      if (before.error || !before.rows) {
        auditLog(tool, args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `Could not read the party's current details: ${before.error ?? 'no data'}. Nothing was changed.`, retryable: true });
      }
      const current = before.rows.find(r => masterKey(String(r.party_name ?? '')) === masterKey(storedName));
      if (!current) {
        auditLog(tool, args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: `"${args.name}" is not under Sundry Debtors or Sundry Creditors, so it is not a party ledger. Nothing was changed.`, retryable: false });
      }

      const plan = planPartyUpdate(current, proposed, args.overwrite === true);
      const changes = changesFromPlan(plan, proposed);
      const conflicts = plan.filter(p => p.action === 'conflict');
      const summary = {
        ledger: storedName, plan,
        ...(conflicts.length ? { conflictNote: `${conflicts.length} field(s) already hold a different value in Tally and were left as they are. Ask the user which value is right; call again with overwrite=true only for values they confirm.` } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
      if (!Object.keys(changes).length) {
        auditLog(tool, args, args.dryRun ? 'dryrun' : 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ ...(args.dryRun ? { dryRun: true } : {}), written: false, reason: 'nothing to change', ...summary }, null, 2) }] };
      }
      if (args.dryRun) {
        auditLog(tool, args, 'dryrun', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ dryRun: true, wouldWrite: changes, ...summary }, null, 2) }] };
      }

      const resp = await pushXml(buildPartyAlterXml(storedName, changes, company));
      if (!resp.success) {
        auditLog(tool, args, 'error', Date.now() - start);
        const busy = busyWriteResult(resp);
        if (busy) return busy;
        return errorResult('UNKNOWN', { message: resp.error || 'Tally rejected the update.' });
      }

      const after = await readPartyRows(company);
      if (after.error || !after.rows) {
        auditLog(tool, args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ success: true, verified: false, note: `Tally accepted the update, but it could not be read back to check it: ${after.error ?? 'no data'}. Ask the user to check the ledger in Tally.`, written: changes, ...summary }, null, 2) }] };
      }
      // An ALTER that missed its target can create a new master instead; a grown party list is the tell.
      if (after.rows.length > before.rows.length) {
        auditLog(tool, args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: `Tally reported success but the number of party ledgers went from ${before.rows.length} to ${after.rows.length}, so it may have created a new ledger instead of updating "${storedName}". Ask the user to check the party list in Tally.`, retryable: false });
      }
      const row = after.rows.find(r => masterKey(String(r.party_name ?? '')) === masterKey(storedName));
      const mismatches = verifyPartyFields(row, changes);
      auditLog(tool, args, mismatches.length ? 'error' : 'success', Date.now() - start);
      return {
        content: [{ type: 'text', text: toolJson({
          success: mismatches.length === 0, verified: mismatches.length === 0, written: changes,
          ...(mismatches.length ? { mismatches, note: 'Tally accepted the update but did not store these fields as sent. Tell the user which fields to enter by hand in Tally.' } : {}),
          ...summary,
        }, null, 2) }]
      };
    }
  );

  mcpServer.registerTool(
    'create-stock-item',
    {
      title: 'Create Stock Item',
      description: `creates a new stock item master in Tally Prime. Parent group and unit must exactly match existing stock group and unit in Tally — validate using list-master tool with collection as stockgroup and unit respectively. Returns success status`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company'),
        name: z.string().describe('stock item name to create'),
        parentGroup: z.string().optional().describe('optional parent stock group — validate using list-master tool with collection as stockgroup'),
        unit: z.string().optional().describe('optional base unit — validate using list-master tool with collection as unit'),
        openingQuantity: z.number().optional().describe('optional opening quantity'),
        openingRate: z.number().optional().describe('optional opening rate per unit'),
        hsnCode: z.string().optional().describe('optional HSN/SAC code for GST'),
        gstRate: z.number().optional().describe('optional GST rate percentage'),
        dryRun: z.boolean().optional().describe('if true, validate and echo the posting WITHOUT writing to Tally')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('create-stock-item', args, 'denied');
        return errorResult('READONLY');
      }
      if (!args.name || args.name.trim() === '') {
        auditLog('create-stock-item', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Stock item name cannot be empty.', retryable: false });
      }

      let inputParams = new Map<string, any>([
        ['name', args.name]
      ]);
      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);
      if (args.parentGroup) inputParams.set('parentGroup', args.parentGroup);
      if (args.unit) inputParams.set('unit', args.unit);
      if (args.openingQuantity !== undefined) inputParams.set('openingQuantity', args.openingQuantity);
      if (args.openingRate !== undefined) inputParams.set('openingRate', args.openingRate);
      if (args.openingQuantity !== undefined && args.openingRate !== undefined) {
        inputParams.set('openingValue', args.openingQuantity * args.openingRate);
      }
      if (args.hsnCode) inputParams.set('hsnCode', args.hsnCode);
      if (args.gstRate !== undefined) inputParams.set('gstRate', args.gstRate);

      if (args.dryRun) {
        auditLog('create-stock-item', args, 'dryrun', Date.now() - start);
        return dryRunEcho('stock-item', inputParams);
      }
      const resp = await push('stock-item', inputParams);
      if (!resp.success) {
        auditLog('create-stock-item', args, 'error', Date.now() - start);
        const busy = busyWriteResult(resp);
        if (busy) return busy;
        return errorResult('UNKNOWN', { message: resp.error || 'Failed to create stock item.' });
      }
      auditLog('create-stock-item', args, 'success', Date.now() - start);
      return {
        content: [{ type: 'text', text: toolJson({ success: true, created: resp.created }) }]
      };
    }
  );

  mcpServer.registerTool(
    'create-gst-voucher',
    {
      title: 'Create GST Voucher',
      description: `creates a GST-compliant voucher (Sales, Purchase, Debit Note, Credit Note) in Tally Prime with automatic tax ledger allocation. Provide taxable value and GST rate — the tool will auto-calculate CGST+SGST (intra-state) or IGST (inter-state) based on place of supply. Tax ledger names are auto-resolved from Tally. Party ledger and sale/purchase ledger names must exactly match existing ledgers — validate using list-master tool with collection as ledger. For Debit Note / Credit Note, provide originalInvoiceNumber and optionally originalInvoiceDate to link back to the original invoice. Returns success status with created voucher ID`,
      inputSchema: {
        targetCompany: z.string().optional().describe('optional company name. leave it blank or skip this to choose for default company'),
        voucherType: z.string().min(1).describe('exact voucher type as it exists in the company — a base type ("Sales", "Purchase", "Debit Note", "Credit Note") or a company-specific one ("RM Purchase", "GST SALES"). Validated at runtime; list them with list-master collection=vouchertype. For a name that is not itself a base type, also pass voucherClass.'),
        voucherClass: z.enum(['Sales', 'Purchase', 'Debit Note', 'Credit Note']).optional().describe('which base type a company-specific voucherType behaves as. Required when voucherType is not itself one of the four base types, because the GST posting direction (output tax for a sale, input tax for a purchase) cannot be inferred from a custom name.'),
        date: z.string().describe('voucher date in YYYY-MM-DD format'),
        partyLedger: z.string().describe('exact party (customer/supplier) ledger name — validate using list-master tool with collection as ledger'),
        salePurchaseLedger: z.string().describe('exact sales or purchase ledger name — validate using list-master tool with collection as ledger'),
        taxableValue: z.number().describe('taxable amount before GST, must be greater than 0'),
        gstRate: z.number().describe('GST rate percentage (e.g. 18 for 18% GST). CGST and SGST will be half each for intra-state, or full IGST for inter-state'),
        isInterState: z.boolean().describe('true = inter-state supply (IGST), false = intra-state supply (CGST + SGST)'),
        placeOfSupply: z.string().optional().describe('optional place of supply state name for GST determination'),
        isReverseCharge: z.boolean().optional().describe('optional reverse charge flag, defaults to false'),
        narration: z.string().optional().describe('optional narration / remarks for the voucher'),
        voucherNumber: z.string().optional().describe('optional voucher number. leave blank for auto-numbering'),
        originalInvoiceNumber: z.string().optional().describe('original invoice number — required for Debit Note / Credit Note to link back to the original invoice'),
        originalInvoiceDate: z.string().optional().describe('original invoice date in YYYY-MM-DD format — optional for Debit Note / Credit Note'),
        dryRun: z.boolean().optional().describe('if true, run all invariants + tax computation and echo the posting (incl. taxBreakup) WITHOUT writing to Tally'),
        cgstLedger: z.string().optional().describe('optional exact CGST ledger name. if not provided, auto-resolved from Tally'),
        sgstLedger: z.string().optional().describe('optional exact SGST ledger name. if not provided, auto-resolved from Tally'),
        igstLedger: z.string().optional().describe('optional exact IGST ledger name. if not provided, auto-resolved from Tally')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      if (process.env.READONLY_MODE === 'true') {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('READONLY');
      }
      // validate taxable value
      if (args.taxableValue <= 0) {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Taxable value must be greater than 0.', retryable: false });
      }
      // validate GST rate
      if (args.gstRate < 0 || args.gstRate > 100) {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'GST rate must be between 0 and 100.', retryable: false });
      }
      // validate date format
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Date must be in YYYY-MM-DD format.', retryable: false });
      }
      // date within the open period (#95 H-9 → OUT_OF_PERIOD). Tolerant: skipped if period unknown.
      {
        const period = await fetchPeriodForWrite(args.targetCompany || activeCompany || undefined);
        if (period && !isDateInOpenPeriod(args.date, period)) {
          auditLog('create-gst-voucher', args, 'denied');
          const lo = period.booksFrom || period.fyFrom;
          return errorResult('OUT_OF_PERIOD', { message: `Voucher date ${args.date} is outside the open period (${lo}..${period.fyTo}).` });
        }
      }
      // validate party != sale/purchase ledger
      if (args.partyLedger.trim().toLowerCase() === args.salePurchaseLedger.trim().toLowerCase()) {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Party ledger and sale/purchase ledger must be different.', retryable: false });
      }

      // auto-resolve tax ledgers if not provided
      let cgstLedger = args.cgstLedger;
      let sgstLedger = args.sgstLedger;
      let igstLedger = args.igstLedger;

      // Resolve which base type this voucher behaves as before any tax decision depends on it.
      const cls = resolveGstVoucherClass(args.voucherType, args.voucherClass);
      if ('error' in cls) {
        auditLog('create-gst-voucher', args, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: cls.error, retryable: false });
      }
      const voucherClass = cls.class;
      // The voucher type must exist in THIS company (custom types are the norm). Tolerant: an
      // unavailable list skips the check rather than blocking a legitimate write.
      {
        const knownVoucherTypes = await fetchMasterNames('vouchertype', args.targetCompany || activeCompany || undefined);
        if (knownVoucherTypes.length && findMissingMasters([args.voucherType], knownVoucherTypes).length) {
          auditLog('create-gst-voucher', args, 'denied');
          return errorResult('MASTER_NOT_FOUND', {
            message: `Unknown voucher type: "${args.voucherType}" does not exist in this company.`,
            remedy: `Use one of the company's ${knownVoucherTypes.length} voucher types: ${knownVoucherTypes.join(', ')}.`,
            retryable: false,
          });
        }
      }

      // A sale (Sales / Credit Note) books OUTPUT tax; a purchase (Purchase / Debit Note) books INPUT
      // tax. Pass the direction so auto-resolve never picks an input-tax ledger for a sales voucher.
      const gstNature: 'output' | 'input' = (voucherClass === 'Sales' || voucherClass === 'Credit Note') ? 'output' : 'input';

      if ((!args.isInterState && (!cgstLedger || !sgstLedger)) || (args.isInterState && !igstLedger)) {
        const resolveParams = new Map<string, any>();
        const _gtc = args.targetCompany || activeCompany;
        if (_gtc) resolveParams.set('targetCompany', _gtc);
        const gstLedgers = await resolveGSTLedgers(resolveParams, gstNature);
        const remedyHint = `No matching ${gstNature}-tax ledger was found (a ${gstNature === 'output' ? 'sales' : 'purchase'} voucher must post to an ${gstNature} GST ledger). Create one, or pass the exact ledger name explicitly.`;

        if (!args.isInterState) {
          if (!cgstLedger) cgstLedger = gstLedgers.cgst;
          if (!sgstLedger) sgstLedger = gstLedgers.sgst;
          if (!cgstLedger || !sgstLedger) {
            return errorResult('MASTER_NOT_FOUND', { message: `Could not auto-resolve the ${gstNature} CGST/SGST ledger(s) from Tally.`, remedy: remedyHint, retryable: false });
          }
        } else {
          if (!igstLedger) igstLedger = gstLedgers.igst;
          if (!igstLedger) {
            return errorResult('MASTER_NOT_FOUND', { message: `Could not auto-resolve the ${gstNature} IGST ledger from Tally.`, remedy: remedyHint, retryable: false });
          }
        }
      }

      // calculate tax amounts
      const taxableValue = Math.round(args.taxableValue * 100) / 100;
      let cgstAmount = 0, sgstAmount = 0, igstAmount = 0;

      if (args.isInterState) {
        igstAmount = Math.round(taxableValue * args.gstRate) / 100;
      } else {
        const halfRate = args.gstRate / 2;
        cgstAmount = Math.round(taxableValue * halfRate) / 100;
        sgstAmount = Math.round(taxableValue * halfRate) / 100;
      }

      const totalInvoiceValue = Math.round((taxableValue + cgstAmount + sgstAmount + igstAmount) * 100) / 100;

      const isSalesType = voucherClass === 'Sales' || voucherClass === 'Credit Note';
      const isPurchaseType = voucherClass === 'Purchase' || voucherClass === 'Debit Note';

      let inputParams = new Map<string, any>([
        ['voucherType', args.voucherType],
        ['date', args.date],
        ['partyLedger', args.partyLedger],
        ['salePurchaseLedger', args.salePurchaseLedger],
        ['taxableValue', taxableValue],
        ['totalInvoiceValue', totalInvoiceValue],
        ['isSalesType', isSalesType],
        ['isPurchaseType', isPurchaseType]
      ]);

      if (args.targetCompany) inputParams.set('targetCompany', args.targetCompany);
      if (args.narration) inputParams.set('narration', args.narration);
      if (args.voucherNumber) inputParams.set('voucherNumber', args.voucherNumber);
      if (args.placeOfSupply) inputParams.set('placeOfSupply', args.placeOfSupply);
      if (args.isReverseCharge) inputParams.set('isReverseCharge', true);
      if (args.originalInvoiceNumber) inputParams.set('originalInvoiceNumber', args.originalInvoiceNumber);
      if (args.originalInvoiceDate) inputParams.set('originalInvoiceDate', args.originalInvoiceDate);

      if (!args.isInterState) {
        inputParams.set('cgstLedger', cgstLedger!);
        inputParams.set('cgstAmount', cgstAmount);
        inputParams.set('sgstLedger', sgstLedger!);
        inputParams.set('sgstAmount', sgstAmount);
      } else {
        inputParams.set('igstLedger', igstLedger!);
        inputParams.set('igstAmount', igstAmount);
      }

      if (args.dryRun) {
        auditLog('create-gst-voucher', args, 'dryrun', Date.now() - start);
        return dryRunEcho('gst-voucher', inputParams, { taxBreakup: { taxableValue, cgstAmount, sgstAmount, igstAmount, totalInvoiceValue } });
      }
      const resp = await push('gst-voucher', inputParams);
      if (!resp.success) {
        auditLog('create-gst-voucher', args, 'error', Date.now() - start);
        const busy = busyWriteResult(resp);
        if (busy) return busy;
        return errorResult('UNKNOWN', { message: resp.error || 'Failed to create GST voucher.' });
      }
      auditLog('create-gst-voucher', args, 'success', Date.now() - start);
      return {
        content: [{ type: 'text', text: toolJson({ success: true, created: resp.created, lastVchId: resp.lastVchId, taxBreakup: { taxableValue, cgstAmount, sgstAmount, igstAmount, totalInvoiceValue } }) }]
      };
    }
  );

  // --- Company registry tools (issue: alias-based fast loading) -----------------------------
  // Resolves the registry path from env, with the same fallback the installer uses.
  const resolveRegistryPath = (): string => {
    if (process.env.TALLY_COMPANIES_CONFIG) return process.env.TALLY_COMPANIES_CONFIG;
    const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
    return path.join(dataPath, '.tally-mcp-companies.json');
  };

  mcpServer.registerTool(
    'list-configured-companies',
    {
      title: 'List Configured Companies',
      description: `lists all companies the user has pre-configured in the Tally MCP registry via the tray dashboard's Manage Companies screen. Each entry is a friendly alias (e.g. "main", "branch") the user can refer to when asking to load a company. Use this BEFORE load-company-by-alias when the user says a short name without specifying an exact match — surface the list so they can clarify. Returns alias, displayName, and whether a stored password exists (never the password itself).`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const registry = loadCompanyRegistry(resolveRegistryPath());
        const out = registry.companies.map(c => ({
          alias: c.alias,
          extraAliases: c.extraAliases ?? [],
          folderId: c.folderId,
          displayName: c.displayName ?? '',
          hasPassword: !!c.passwordEnc,
          notes: c.notes ?? ''
        }));
        auditLog('list-configured-companies', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ count: out.length, companies: out }, null, 2) }] };
      } catch (err) {
        auditLog('list-configured-companies', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'list-configured-companies failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'resolve-company',
    {
      title: 'Resolve Company',
      description: `Resolves ONE human string — a folder id (digits), an exact company name, or a configured alias — to a single canonical record: { name, folderId, alias, isLoaded, isProtected, matchedBy }. Prefer this over guessing among the five list-* tools: it returns a typed ok / ambiguous / not-found so you know whether you can act. isLoaded tells you whether set-active-company will work right now; isProtected tells you whether a load will need credentials. On ambiguous/not-found it lists the candidates (with aliases) so you can disambiguate.`,
      inputSchema: {
        query: z.string().max(256).describe('folder id (digits), exact company name, or a configured alias to resolve to one company.')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const folders = scanCompanyFolders(tallyDataPath);
        const registry = loadCompanyRegistry(resolveRegistryPath());
        let loaded: string[] = [];
        try {
          loaded = await listLoadedCompanies();
        } catch {
          // Tally may be unreachable; isLoaded=false is the safe default.
        }
        const result = resolveCompanyEnriched(args.query, folders, registry, loaded);
        auditLog('resolve-company', args, result.kind === 'not-found' ? 'denied' : 'success', Date.now() - start);
        return {
          isError: result.kind === 'not-found',
          content: [{ type: 'text', text: toolJson(result, null, 2) }]
        };
      } catch (err) {
        auditLog('resolve-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'resolve-company failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'use-company',
    {
      title: 'Use Company',
      description: `One call to bring a known company to ACTIVE from an EXACT folder id / name / configured alias (no fuzzy matching — resolve fuzzily session-side first). Deterministically: resolves the query → if already loaded, just sets it active (fast path, no restart/keystrokes) → else routes to the right load path. Returns the final typed status: success, or a single typed error naming the one remaining blocker (AMBIGUOUS / COMPANY_NOT_FOUND / TALLY_DOWN / and, for a not-resident company, the exact load tool to call). Prefer this over hand-orchestrating resolve-company + set-active-company + load-*.`,
      inputSchema: {
        query: z.string().max(256).describe('EXACT folder id (digits), company name, or configured alias. Not fuzzy.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      try {
        const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const folders = scanCompanyFolders(tallyDataPath);
        const registry = loadCompanyRegistry(resolveRegistryPath());
        let loaded: string[] = [];
        try { loaded = await listLoadedCompanies(); } catch { /* Tally maybe down; isLoaded=false */ }
        const resolved = resolveCompanyEnriched(args.query, folders, registry, loaded);
        const plan = planUseCompany(resolved);

        if (plan.action === 'error') {
          auditLog('use-company', args, 'denied', Date.now() - start);
          return errorResult(plan.code, { logs: JSON.stringify(resolved) });
        }

        // Fast path: already loaded → verify + set active (bounded transient retry on the verify).
        if (plan.action === 'set-active') {
          const { result: ok } = await retryForResult(
            () => verifyCompanyLoaded(plan.company.name).then(v => (v ? true : null)),
            (v) => v === true, 3
          );
          if (ok) {
            activeCompany = plan.company.name;
            auditLog('use-company', args, 'success', Date.now() - start);
            return { content: [{ type: 'text', text: toolJson({ success: true, activeCompany, folderId: plan.company.folderId, path: 'already-loaded' }) }] };
          }
          // isLoaded was stale — fall through to the appropriate load path below.
          plan.company.isLoaded = false;
        }

        // Not resident: name the single remaining action deterministically. The actual destructive
        // load (tally.ini restart) / DPAPI vault-unlock stay in their dedicated, Windows-validated
        // tools; use-company routes to exactly one of them so the caller isn't guessing.
        const c = plan.company;
        if (c.alias) {
          auditLog('use-company', args, 'denied', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', {
            message: `"${c.name}" (folder ${c.folderId}) is configured but not resident. Bring it active with load-company-by-alias.`,
            remedy: `Call load-company-by-alias with alias "${c.alias}" (uses the stored vault credentials).`,
            retryable: false
          });
        }
        auditLog('use-company', args, 'denied', Date.now() - start);
        return errorResult('PRECONDITION_FAILED', {
          message: `"${c.name}" (folder ${c.folderId}) is not resident and has no vault entry.`,
          remedy: `Call load-company (folderId "${c.folderId}"${c.isProtected ? ', with userName + password — it is protected' : ''}) — note it restarts Tally. Or configure it in the tray so it can vault-unlock.`,
          retryable: false
        });
      } catch (err) {
        auditLog('use-company', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'use-company failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'open-tally',
    {
      title: 'Open Tally',
      description: `Launches Tally Prime if it is not already running, and waits until its XML server is reachable. Idempotent: if Tally is already up it returns immediately without relaunching. Because the MCP service runs in Windows Session 0 (no desktop), it can't spawn a GUI app itself — it dispatches the launch to the GUI agent running in the interactive session, so that agent must be alive (AGENT_UNREACHABLE otherwise). Call this before load-company / use-company / any read when Tally may be closed.`,
      inputSchema: {
        waitTimeoutSec: z.number().optional().describe('how long to wait for Tally to become reachable after launch (default 60)')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const logs: string[] = [];
      try {
        // Fast path: already reachable → nothing to do (no agent needed).
        if (await pingTally()) {
          auditLog('open-tally', args, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ success: true, alreadyRunning: true }) }] };
        }
        const tallyExePath = process.env.TALLY_EXE_PATH || 'C:\\Program Files\\TallyPrimeEditLog\\tally.exe';
        if (!fs.existsSync(tallyExePath)) {
          auditLog('open-tally', args, 'error', Date.now() - start);
          return errorResult('PRECONDITION_FAILED', { message: `tally.exe not found at ${tallyExePath}.`, remedy: 'Set TALLY_EXE_PATH in .env (via Reconfigure) if Tally lives elsewhere.', retryable: false });
        }
        // The service is in Session 0, so the launch must go through the interactive-session agent.
        const agentWatchDir = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        logs.push('  Pinging GUI agent (needed to launch Tally in the interactive session)...');
        const agentPing = await pingGuiAgent(agentWatchDir, 4, logs);
        const pingBusyOt = pingBusyError(agentPing);
        if (pingBusyOt) {
          auditLog('open-tally', args, 'denied', Date.now() - start);
          return pingBusyOt;
        }
        if (!agentPing.alive) {
          auditLog('open-tally', args, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', {
            message: `GUI agent did not respond at ${agentWatchDir}, so Tally can't be launched into the desktop session.`,
            logs: logs.join('\n'),
          });
        }
        if (!agentPing.versionOk) {
          auditLog('open-tally', args, 'error', Date.now() - start);
          return errorResult('AGENT_TOO_OLD', {
            message: `GUI agent is alive but reports version ${agentPing.agentVersion ?? '(none)'}, older than the required ${REQUIRED_AGENT_VERSION}.`,
            logs: logs.join('\n'),
          });
        }
        logs.push(`  Starting Tally via GUI agent (${tallyExePath})...`);
        const agentResp = await callGuiAgent('start-tally', { exePath: tallyExePath, waitSec: 30 }, 35, agentWatchDir, logs);
        if (!agentResp || agentResp.status !== 'success') {
          logs.push(`    GUI agent: ${agentResp ? agentResp.message : 'no response'}`);
        }
        const timeoutMs = (args.waitTimeoutSec ?? 60) * 1000;
        logs.push(`  Polling Tally XML server (timeout ${args.waitTimeoutSec ?? 60}s)...`);
        const ready = await waitForTallyReady(timeoutMs, logs);
        if (!ready) {
          auditLog('open-tally', args, 'error', Date.now() - start);
          return errorResult('TALLY_DOWN', {
            message: 'Tally was launched but did not answer on its data connection in time.',
            remedy:
              `Tally may still be starting — wait a moment and retry. If it is now on screen, the connection ` +
              `is probably switched off; it is off by default in a fresh Tally. ${TALLY_CONNECTIVITY_STEPS} ` +
              `(Engineering note: under a Session 0 service Tally shows no window — the GUI agent must launch ` +
              `it in the user session.)`,
            logs: logs.join('\n'),
          });
        }
        auditLog('open-tally', args, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ success: true, alreadyRunning: false, launched: true, agentMessage: agentResp?.message ?? '' }) }] };
      } catch (err) {
        auditLog('open-tally', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'open-tally failed.', logs: logs.join('\n') + '\n' + String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'load-company-by-alias',
    {
      title: 'Load Company by Alias',
      description: `fast deterministic load of a Tally company using a pre-configured alias from the registry. Looks up the alias, decrypts any stored password locally, and dispatches a keystroke flow to the GUI agent: types the folder ID, presses Enter, then types username/password if stored. Prefer this over open-company when the user refers to a company by a short name they've configured (use list-configured-companies first to see what's available). Returns success once Tally has accepted the keystrokes. If the alias is unknown, returns an error listing all valid aliases.`,
      inputSchema: {
        alias: z.string().describe('the friendly name the user configured (e.g. "main", "branch"). Case-insensitive, matched against alias and extraAliases.')
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const logs: string[] = [];
      try {
        const registry = loadCompanyRegistry(resolveRegistryPath());
        const entry = findCompanyByAlias(registry, args.alias);
        if (!entry) {
          const valid = listConfiguredAliases(registry);
          const hint = valid.length > 0
            ? `Valid aliases: ${valid.join(', ')}. Configure new aliases via the tray icon > Manage Companies.`
            : `No companies configured yet. Open the tray icon > Manage Companies to add one.`;
          auditLog('load-company-by-alias', args, 'denied', Date.now() - start);
          return errorResult('COMPANY_NOT_FOUND', { message: `Unknown alias "${args.alias}".`, remedy: hint });
        }

        // Decrypt the stored password just before dispatch. The plaintext lives in this
        // function's locals for ~milliseconds and is never logged (auditLog strips fields
        // named 'password'/'secret'/'token' from args before writing).
        let plaintextPassword = '';
        if (entry.passwordEnc) {
          try {
            plaintextPassword = await decryptPasswordViaDpapi(entry.passwordEnc);
          } catch (err) {
            auditLog('load-company-by-alias', args, 'error', Date.now() - start);
            return errorResult('UNKNOWN', {
              message: `Decryption failed for alias "${entry.alias}": ${err}.`,
              remedy: 'Fix via tray icon > Manage Companies > Edit > tick "Change password".',
              logs: String(err),
            });
          }
        }

        const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const timeoutSec = 30;
        // Self-healing unlock (#89 H-3): a keystroke miss is transient, so re-dispatch the whole
        // select-and-unlock up to N times (the agent re-keys + re-verifies each attempt) before
        // surrendering PASSWORD_REQUIRED — so a transient miss isn't reported like a wrong password.
        const maxRetries = Math.max(1, parseInt(process.env.UNLOCK_MAX_RETRIES || '3', 10) || 3);
        const lockedAlias = await withCompanyChangeLock('load-company-by-alias', () => retryForResult(
          () => callGuiAgent('select-and-unlock-company', { companyId: entry.folderId, userName: entry.username ?? '', password: plaintextPassword }, timeoutSec, dataPath, logs),
          // Do not re-dispatch a typed refusal: nothing was typed, and the reason will not clear by retrying.
          (r) => !!r && (r.status === 'success' || !!agentErrorResult(r)),
          maxRetries
        ));
        plaintextPassword = '';
        if (!lockedAlias.ok) {
          auditLog('load-company-by-alias', args, 'denied', Date.now() - start);
          return lockedAlias.error;
        }
        const { result: resp, attempts } = lockedAlias.value;
        logs.push(`  [unlock] select-and-unlock-company: ${attempts} attempt(s)`);

        const refusedAlias = agentErrorResult(resp, logs);
        if (refusedAlias) {
          auditLog('load-company-by-alias', args, 'denied', Date.now() - start);
          return refusedAlias;
        }
        if (!resp) {
          auditLog('load-company-by-alias', args, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', { logs: logs.join('\n') });
        }
        if (resp.status !== 'success') {
          auditLog('load-company-by-alias', args, 'error', Date.now() - start);
          return errorResult('PASSWORD_REQUIRED', {
            message: `Load failed for "${entry.alias}" after ${attempts} attempt(s): ${resp.message}.`,
            remedy: 'If the password is wrong, fix via tray icon > Manage Companies > Edit > tick "Change password".',
            logs: logs.join('\n'),
          });
        }

        activeCompany = entry.displayName || entry.folderId;
        auditLog('load-company-by-alias', args, 'success', Date.now() - start);
        return {
          content: [{ type: 'text', text: toolJson({ success: true, alias: entry.alias, folderId: entry.folderId, displayName: entry.displayName ?? '', agentMessage: resp.message }) }]
        };
      } catch (err) {
        auditLog('load-company-by-alias', args, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'load-company-by-alias failed.', logs: String(err) });
      }
    }
  );

  mcpServer.registerTool(
    'switch-company',
    {
      title: 'Switch Company (no Tally restart)',
      description: `Change which company is resident in Tally WITHOUT restarting Tally — unlike load-company / load-company-by-alias, which kill and relaunch tally.exe (dropping the XML port and the hosted session, forcing a reconnect). Use this to move between already-installed companies during a session. It drives Tally's own "Select Company" screen (Alt+F3 → F1 → pick → login) via the GUI agent, using vaulted credentials for protected companies (you never see the password). PRECONDITION: Tally should be at a read-only screen (Gateway or a report) — anchor there first; it fails closed (UNSAVED_ENTRY_OPEN / PRECONDITION_FAILED) rather than risk discarding an open entry. If the target is already resident it returns immediately with no keystrokes. On success the switch is verified against Tally's XML server. For a first-time cold load of a never-loaded company, or if this can't reach the target, fall back to load-company.`,
      inputSchema: {
        company: z.string().max(256).describe('the company to make resident — a configured alias, folder id (digits), or exact display name.'),
        userName: z.string().optional().describe('override the stored username (rarely needed; vault credentials are used automatically).'),
        password: z.string().optional().describe('override/supply the password for a protected company not in the vault. Prefer configuring it in the vault so it is never passed here.')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const auditArgs = { company: args.company, userName: args.userName }; // never the password
      const logs: string[] = [];
      try {
        // Resolve the human string to a single canonical record (folder id, exact name, isLoaded, isProtected).
        const tallyDataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const folders = scanCompanyFolders(tallyDataPath);
        const registry = loadCompanyRegistry(resolveRegistryPath());
        let loaded: string[] = [];
        try { loaded = await listLoadedCompanies(); } catch { /* Tally maybe down; isLoaded=false */ }
        const resolved = resolveCompanyEnriched(args.company, folders, registry, loaded);
        if (resolved.kind === 'ambiguous') {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return errorResult('AMBIGUOUS', { logs: JSON.stringify(resolved.matches) });
        }
        if (resolved.kind === 'not-found') {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return errorResult('COMPANY_NOT_FOUND', { message: `No company matched "${args.company}".`, logs: JSON.stringify(resolved.available) });
        }
        const company = resolved.company;

        // Fast path: already resident → no keystrokes, no risk. Just adopt it as active.
        if (company.isLoaded) {
          activeCompany = company.name;
          auditLog('switch-company', auditArgs, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ success: true, alreadyResident: true, company: company.name, folderId: company.folderId, switched: false }) }] };
        }

        // Assemble credentials: explicit args win, else the vault entry for this folder id.
        const vaultEntry = resolveVaultEntry(registry, args.company);
        let userName = (args.userName ?? vaultEntry?.username ?? '').trim();
        let password = args.password ?? '';
        if (!password && vaultEntry?.passwordEnc) {
          try {
            password = await decryptPasswordViaDpapi(vaultEntry.passwordEnc);
          } catch (err) {
            auditLog('switch-company', auditArgs, 'error', Date.now() - start);
            return errorResult('UNKNOWN', {
              message: `Stored password for "${company.name}" could not be decrypted.`,
              remedy: 'Fix via tray icon > Manage Companies > Edit > tick "Change password", or pass the password argument.',
              logs: String(err),
            });
          }
        }
        const hadCreds = !!(userName || password);

        // Fail BEFORE touching the GUI if the company needs a password we don't have — otherwise the
        // keystrokes would stall on an open credential prompt and leave Tally in a modal state.
        if (company.isProtected && !password) {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return errorResult('PASSWORD_REQUIRED', {
            message: `"${company.name}" is password-protected and no stored credentials were found.`,
            remedy: 'Configure it via tray icon > Manage Companies, or call switch-company with userName + password.',
          });
        }

        // Confirm the GUI agent is alive AND new enough to know the switch-company action.
        const agentPing = await pingGuiAgent(tallyDataPath, 4, logs);
        const pingBusySc = pingBusyError(agentPing);
        if (pingBusySc) {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return pingBusySc;
        }
        if (!agentPing.alive) {
          auditLog('switch-company', auditArgs, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', { logs: logs.join('\n') });
        }
        if (!isAgentVersionAtLeast(agentPing.agentVersion, SWITCH_COMPANY_MIN_AGENT_VERSION)) {
          auditLog('switch-company', auditArgs, 'error', Date.now() - start);
          return errorResult('AGENT_TOO_OLD', {
            message: `The GUI agent reports version ${agentPing.agentVersion ?? '(none)'}, older than the ${SWITCH_COMPANY_MIN_AGENT_VERSION} required for switch-company.`,
            remedy: 'Restart the agent to pick up the on-disk update (schtasks /End /TN TallyMCPAgent; schtasks /Run /TN TallyMCPAgent).',
            logs: logs.join('\n'),
          });
        }

        // Dispatch the keystroke macro. Bounded retry (each attempt re-opens Select Company via Alt+F3
        // and re-verifies against Tally's XML server), so a single transient keystroke miss isn't fatal.
        const maxRetries = Math.max(1, parseInt(process.env.SWITCH_MAX_RETRIES || '2', 10) || 2);
        const lockedSwitch = await withCompanyChangeLock('switch-company', () => retryForResult(
          () => callGuiAgent('switch-company', { companyId: company.folderId, companyName: company.name, userName, password }, 30, tallyDataPath, logs),
          (r) => !!r && (r.status === 'success' || !!agentErrorResult(r)),
          maxRetries
        ));
        password = ''; userName = ''; // drop secrets from locals ASAP
        if (!lockedSwitch.ok) {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return lockedSwitch.error;
        }
        const { result: resp, attempts } = lockedSwitch.value;
        logs.push(`  [switch-company] ${attempts} attempt(s)`);
        const refusedSwitch = agentErrorResult(resp, logs);
        if (refusedSwitch) {
          auditLog('switch-company', auditArgs, 'denied', Date.now() - start);
          return refusedSwitch;
        }

        const outcome = interpretSwitchResult(resp, { target: company.name, isProtected: company.isProtected, hadCreds });
        if (!outcome.ok) {
          auditLog('switch-company', auditArgs, 'error', Date.now() - start);
          return errorResult(outcome.code, { message: outcome.message, remedy: outcome.remedy, logs: logs.join('\n') });
        }

        // Second checkpoint (server-side): confirm the target now appears in Tally's loaded list.
        activeCompany = company.name;
        let nowLoaded: string[] = [];
        try { nowLoaded = await listLoadedCompanies(); } catch { /* best-effort */ }
        auditLog('switch-company', auditArgs, 'success', Date.now() - start);
        return {
          content: [{ type: 'text', text: toolJson({
            success: true, switched: true, company: company.name, folderId: company.folderId,
            attempts, loadedCompanies: nowLoaded, agentMessage: outcome.message
          }) }]
        };
      } catch (err) {
        auditLog('switch-company', auditArgs, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'switch-company failed.', logs: logs.join('\n') + '\n' + String(err) });
      }
    }
  );

  // ==================== INTERACTIVE GUI CONTROL TOOLS ====================
  // Let an MCP client (Claude) drive the Tally window directly: gui-screenshot to SEE the current
  // screen, gui-send-keys to act on it. This is the adaptive, human-supervised alternative to the
  // blind select-and-unlock keystroke sequence - Claude reacts to whatever dialog is actually shown
  // (Select Company, credential prompt, "load anyway?", Gateway of Tally). Both are gated behind
  // ENABLE_GUI_CONTROL because they expose arbitrary keystroke injection and screenshots that can
  // include financial data or a credential field.
  mcpServer.registerTool(
    'gui-screenshot',
    {
      title: 'GUI Screenshot (Tally window)',
      description: `captures the current Tally Prime window as a PNG so you can SEE its on-screen state — Select Company list, credential prompt, "load anyway?" dialog, Gateway of Tally — and decide the next keystrokes. Pair with gui-send-keys to interactively drive Tally login / company selection instead of a blind fixed sequence. Requires ENABLE_GUI_CONTROL=true and the GUI agent running with Tally open. The image is returned to you and the on-disk copy is deleted immediately (it may show financial data or a credential field).`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async () => {
      const start = Date.now();
      if (process.env.ENABLE_GUI_CONTROL !== 'true') {
        auditLog('gui-screenshot', {}, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'GUI control is disabled.', remedy: 'Set ENABLE_GUI_CONTROL=true (and restart the service) to enable gui-screenshot / gui-send-keys.', retryable: false });
      }
      const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
      const logs: string[] = [];
      // Capture can intermittently fail (e.g. "window may be minimized") and succeed on an immediate
      // retry (#5) — retry up to 3× so a transient miss isn't surfaced as a hard error.
      const { result: resp } = await retryForResult(
        () => callGuiAgent('screenshot', {}, 20, dataPath, logs),
        // A typed refusal (locked PC, someone typing, another window busy) will not clear in 300 ms.
        (r) => !!r && (r.status === 'success' || !!agentErrorResult(r)),
        3, 300
      );
      // The agent writes the PNG BEFORE writing its result, so a credential/financial frame can be on
      // disk even on the timeout path. Always clean it up, whatever the outcome - never leave it behind.
      const shot = path.join(dataPath, '_mcp_screenshot.png');
      const cleanupShot = () => { try { fs.unlinkSync(shot); } catch {} };
      if (!resp) {
        cleanupShot();
        auditLog('gui-screenshot', {}, 'error', Date.now() - start);
        return errorResult('AGENT_UNREACHABLE', { message: 'GUI agent did not respond. Is it running (tray > Restart GUI agent) and is Tally open?', logs: logs.join('\n') });
      }
      const refusedShot = agentErrorResult(resp, logs);
      if (refusedShot) {
        cleanupShot();
        auditLog('gui-screenshot', {}, 'denied', Date.now() - start);
        return refusedShot;
      }
      if (resp.status !== 'success') {
        cleanupShot();
        auditLog('gui-screenshot', {}, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: resp.message || 'Screenshot failed.' });
      }
      if (!fs.existsSync(shot)) {
        auditLog('gui-screenshot', {}, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'Agent reported success but the screenshot file was not found on disk.' });
      }
      const b64 = fs.readFileSync(shot).toString('base64');
      cleanupShot();  // don't leave a Tally-screen image (possibly a credential frame) on disk
      auditLog('gui-screenshot', {}, 'success', Date.now() - start);
      return { content: [{ type: 'image', data: b64, mimeType: 'image/png' }] };
    }
  );

  mcpServer.registerTool(
    'gui-send-keys',
    {
      title: 'GUI Send Keys (Tally window)',
      description: `sends an ordered sequence of keystrokes / typed text to the Tally Prime window to log in, select a company, or navigate menus. Pair with gui-screenshot to see the result and iterate step by step. Requires ENABLE_GUI_CONTROL=true and the GUI agent running with Tally open. Refused when READONLY_MODE=true (keystrokes can change data). Each step is {action, value}: "type" types the literal string (folder id, username, password); "key" presses ONE of these supported keys — enter, escape, tab, backspace, up, down, left, right, f1-f5, f10, f12, any single letter a-z (Tally menu hotkeys and Yes/No confirms), any digit 0-9; "combo" presses a supported modifier chord — alt/ctrl/shift + one of f1-f5/f10 or any letter a-z or digit 0-9 (e.g. "alt+f3", "alt+d" to delete a voucher, "alt+x" to cancel, "ctrl+a"); "wait" pauses for value milliseconds (useful after an action that triggers a screen change). Keys/combos outside these sets are ignored (logged as unmapped). Focus is re-asserted before each step. Typed values are filtered from audit logs.`,
      inputSchema: {
        keys: z.array(z.object({
          action: z.enum(['type', 'key', 'combo', 'wait']).describe('type = literal text; key = single key; combo = modifier chord (e.g. alt+f3); wait = pause milliseconds'),
          value: z.string().describe('for type: the text to type; for key: the key name; for combo: e.g. "alt+f3"; for wait: milliseconds as a string')
        })).describe('ordered keystroke steps to run in the Tally window, e.g. [{action:"type",value:"100000"},{action:"key",value:"enter"}]')
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    },
    async (args) => {
      const start = Date.now();
      // Redact literal typed text (may be a password) before it reaches the audit log.
      const redacted = { keys: (args.keys || []).map(k => k.action === 'type' ? { action: 'type', value: '***' } : k) };
      const gate = guiControlGate('gui-send-keys');
      if (!gate.allowed) {
        auditLog('gui-send-keys', redacted, 'denied');
        return errorResult(gate.code, { message: gate.message, remedy: gate.remedy, retryable: false });
      }
      if (!args.keys || args.keys.length === 0) {
        auditLog('gui-send-keys', redacted, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'No keys provided.', retryable: false });
      }
      const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
      const logs: string[] = [];
      const resp = await callGuiAgent('sendkeys', { keys: args.keys }, 30, dataPath, logs);
      if (!resp) {
        auditLog('gui-send-keys', redacted, 'error', Date.now() - start);
        return errorResult('AGENT_UNREACHABLE', { message: 'GUI agent did not respond. Is it running and is Tally open?', logs: logs.join('\n') });
      }
      const refusedKeys = agentErrorResult(resp, logs);
      if (refusedKeys) {
        auditLog('gui-send-keys', redacted, 'denied', Date.now() - start);
        return refusedKeys;
      }
      if (resp.status !== 'success') {
        auditLog('gui-send-keys', redacted, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: resp.message || 'sendkeys failed.' });
      }
      auditLog('gui-send-keys', redacted, 'success', Date.now() - start);
      return { content: [{ type: 'text', text: toolJson({ success: true, message: resp.message }) }] };
    }
  );

  mcpServer.registerTool(
    'unlock-stored-credentials',
    {
      title: 'Unlock with Stored Credentials',
      description: `When a company's password prompt is on screen — CONFIRM that via gui-screenshot FIRST — this types the stored vault password locally so you never see the plaintext. The server looks up the company's saved credentials, decrypts them, and types them into the focused Tally window; it returns ONLY { unlocked } / { noStoredCredentials } / { failed } — the password never comes back to you and is never logged. On noStoredCredentials or failed, ask the user for the password and type it via gui-send-keys, then verify by screenshot. Requires ENABLE_GUI_CONTROL=true. This does NOT navigate — it types into whatever is focused, so only call it once you've visually confirmed the password prompt. Part of the look-verify-act GUI loop; never call it blind.`,
      inputSchema: {
        company: z.string().describe('the company to unlock — a configured alias, folder id, or display name')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const start = Date.now();
      const auditArgs = { company: args.company }; // never the password
      if (process.env.ENABLE_GUI_CONTROL !== 'true') {
        auditLog('unlock-stored-credentials', auditArgs, 'denied');
        return errorResult('PRECONDITION_FAILED', { message: 'Assistant-driven GUI control is disabled.', remedy: 'Set ENABLE_GUI_CONTROL=true (and restart the service) to enable it.', retryable: false });
      }
      try {
        const registry = loadCompanyRegistry(resolveRegistryPath());
        const entry = resolveVaultEntry(registry, args.company);
        if (!entry) {
          auditLog('unlock-stored-credentials', auditArgs, 'denied', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ noStoredCredentials: true, reason: 'no configured company matched — ask the user for the password', company: args.company }) }] };
        }
        if (!entry.passwordEnc) {
          auditLog('unlock-stored-credentials', auditArgs, 'success', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ noStoredCredentials: true, reason: 'company configured but has no stored password — ask the user', alias: entry.alias }) }] };
        }
        let plaintextPassword = '';
        try {
          plaintextPassword = await decryptPasswordViaDpapi(entry.passwordEnc);
        } catch {
          auditLog('unlock-stored-credentials', auditArgs, 'error', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ failed: true, reason: 'stored password could not be decrypted — ask the user, or fix via tray > Manage Companies' }) }], isError: true };
        }
        // Type the creds locally via the agent's sendkeys action. The secret is injected server-side
        // into the IPC and is never returned to the caller nor logged. This does NOT navigate — it
        // assumes the caller already confirmed (via gui-screenshot) the password prompt is focused.
        const keys = (entry.username ? `${entry.username}{ENTER}` : '') + plaintextPassword + '{ENTER}';
        const dataPath = process.env.TALLY_DATA_PATH || 'C:\\Users\\Public\\TallyPrimeEditLog\\data';
        const logs: string[] = [];
        const resp = await callGuiAgent('sendkeys', { keys }, 15, dataPath, logs);
        plaintextPassword = ''; // drop the secret from locals ASAP
        if (!resp) {
          auditLog('unlock-stored-credentials', auditArgs, 'error', Date.now() - start);
          return errorResult('AGENT_UNREACHABLE', { message: 'GUI agent did not respond.' });
        }
        const refusedUnlock = agentErrorResult(resp);
        if (refusedUnlock) {
          auditLog('unlock-stored-credentials', auditArgs, 'denied', Date.now() - start);
          return refusedUnlock;
        }
        if (resp.status !== 'success') {
          auditLog('unlock-stored-credentials', auditArgs, 'error', Date.now() - start);
          return { content: [{ type: 'text', text: toolJson({ failed: true, reason: resp.message }) }], isError: true };
        }
        auditLog('unlock-stored-credentials', auditArgs, 'success', Date.now() - start);
        return { content: [{ type: 'text', text: toolJson({ unlocked: true, hint: 'Confirm with gui-screenshot that the company loaded.' }) }] };
      } catch {
        auditLog('unlock-stored-credentials', auditArgs, 'error', Date.now() - start);
        return errorResult('UNKNOWN', { message: 'unlock-stored-credentials failed.' });
      }
    }
  );

  return mcpServer;
}
