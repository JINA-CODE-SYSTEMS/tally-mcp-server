// Tally's Educational mode (no licence activated) accepts only the 1st, the 2nd and the 31st of a
// month. That holds for voucher dates and, less obviously, for report periods: a request whose
// fromDate or toDate is any other day is not refused, Tally quietly collapses the period, so a
// ledger statement loses rows and a balance comes back wrong or empty. An assistant then reports
// partial figures as complete (#57). This module spots such dates so the server can refuse the call
// with an explanation instead of passing on a wrong answer.

/** Days Tally accepts in Educational mode. */
export const EDUCATIONAL_DAYS = [1, 2, 31];

/** The day of month of a YYYY-MM-DD string, or null when it is not one. */
export function dayOfIsoDate(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const day = Number(m[3]);
  return day >= 1 && day <= 31 ? day : null;
}

export interface EducationalDateProblem { field: string; value: string }

/**
 * The date arguments of a tool call that Educational mode cannot honour. Looks at the date fields the
 * tools share (fromDate, toDate, date, and date on each row of vouchers[]). A value that is not a
 * YYYY-MM-DD date is left for the tool's own validation.
 */
export function educationalDateProblems(args: unknown): EducationalDateProblem[] {
  const out: EducationalDateProblem[] = [];
  if (!args || typeof args !== 'object') return out;
  const a = args as Record<string, unknown>;
  const check = (field: string, value: unknown) => {
    const day = dayOfIsoDate(value);
    if (day !== null && !EDUCATIONAL_DAYS.includes(day)) out.push({ field, value: String(value).trim() });
  };
  for (const f of ['fromDate', 'toDate', 'date', 'originalInvoiceDate']) check(f, a[f]);
  if (Array.isArray(a.vouchers)) {
    a.vouchers.forEach((v, i) => { if (v && typeof v === 'object') check(`vouchers[${i}].date`, (v as Record<string, unknown>).date); });
  }
  return out;
}

/** The TDL request that asks Tally whether it is in Educational mode. */
export const EDUCATIONAL_MODE_PROBE_XML = `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>MCPLicenceMode</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><REPORT NAME="MCPLicenceMode"><FORMS>MCPLicenceModeForm</FORMS></REPORT><FORM NAME="MCPLicenceModeForm"><PARTS>MCPLicenceModePart</PARTS><XMLTAG>DATA</XMLTAG></FORM><PART NAME="MCPLicenceModePart"><LINES>MCPLicenceModeLine</LINES><SCROLLED>Vertical</SCROLLED></PART><LINE NAME="MCPLicenceModeLine"><FIELDS>MCPLicenceModeField</FIELDS><XMLTAG>ROW</XMLTAG></LINE><FIELD NAME="MCPLicenceModeField"><SET>$$LicenseInfo:IsEducationalMode</SET><XMLTAG>EDU</XMLTAG></FIELD></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;

/** Reads the probe's answer: true / false, or null when Tally did not give one. */
export function parseEducationalModeResponse(xml: string): boolean | null {
  const m = /<EDU>\s*([^<]*?)\s*<\/EDU>/i.exec(xml || '');
  if (!m) return null;
  const v = m[1].toLowerCase();
  if (v === 'yes') return true;
  if (v === 'no') return false;
  return null;
}

/**
 * A cached "is Tally in Educational mode?" check. A licensed answer is kept for ten minutes, an
 * Educational one for one (the person may activate the licence), and no answer is never cached.
 * A failed probe reads as "not known": the caller then lets the request through, as before.
 */
export function makeEducationalModeChecker(post: (xml: string) => Promise<string>, now: () => number = Date.now) {
  let cached: { value: boolean; at: number } | null = null;
  return async function isEducationalMode(): Promise<boolean | null> {
    if (cached && now() - cached.at < (cached.value ? 60_000 : 600_000)) return cached.value;
    let value: boolean | null = null;
    try { value = parseEducationalModeResponse(await post(EDUCATIONAL_MODE_PROBE_XML)); } catch { value = null; }
    cached = value === null ? null : { value, at: now() };
    return value;
  };
}

/** The message and remedy for a call refused because of its dates. */
export function describeEducationalRefusal(problems: EducationalDateProblem[]): { message: string; remedy: string } {
  const list = problems.slice(0, 5).map(p => `${p.field}=${p.value}`).join(', ') + (problems.length > 5 ? `, and ${problems.length - 5} more` : '');
  return {
    message: `Tally is running in Educational mode (no licence activated), which accepts only the 1st, 2nd and 31st of a month. These dates cannot be used: ${list}. Nothing was read or written.`,
    remedy: 'For a report or statement, widen the period so it starts on a 1st or 2nd and ends on a 31st, 1st or 2nd (for example toDate on the 31st, or the 1st of the next month), then filter the rows to the dates wanted with query-database. For a voucher, date it the 1st, 2nd or 31st. Tell the user their Tally is in Educational mode: activating the licence removes the limit.',
  };
}
