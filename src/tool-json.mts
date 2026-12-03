// How tool results are turned into text.
//
// Tally's dates reach the tools as Date objects set to LOCAL midnight. JSON.stringify writes a Date
// as a UTC timestamp, so in India a voucher dated 2 May was printed as "2026-05-01T18:30:00.000Z",
// which an assistant reads as 1 May (#57). toolJson writes such a date as the plain local day,
// "2026-05-02". A Date that carries a time of day is a real timestamp and is left as it was.

/** A Date at local midnight as YYYY-MM-DD; null for anything else. */
export function localDateOnly(d: unknown): string | null {
  if (!(d instanceof Date) || isNaN(d.getTime())) return null;
  if (d.getHours() !== 0 || d.getMinutes() !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0) return null;
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** JSON.stringify for tool results, with calendar dates written as plain local dates. */
export function toolJson(value: unknown, _replacer?: null, space?: number): string {
  return JSON.stringify(value, function (this: any, key: string, v: unknown) {
    // JSON.stringify has already called toJSON on a Date by the time the replacer sees it, so the
    // original is read from the holder.
    const original = this == null ? undefined : this[key];
    const plain = localDateOnly(original);
    return plain ?? v;
  }, space);
}
