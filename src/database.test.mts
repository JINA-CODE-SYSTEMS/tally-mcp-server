import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarDaysSinceEpoch } from './database.mjs';

// 2026-11-01 is day 20758 since 1970-01-01.
const NOV_1_2026 = Date.UTC(2026, 10, 1) / 86400000;

function inZone<T>(tz: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
}

for (const tz of ['Asia/Kolkata', 'UTC', 'America/Los_Angeles', 'Pacific/Auckland', 'Asia/Dubai']) {
  test(`a date parsed as local midnight keeps its calendar day in ${tz}`, () => inZone(tz, () => {
    // How utility.Date.parse builds a Tally date: local components, midnight.
    assert.equal(calendarDaysSinceEpoch(new Date(2026, 10, 1, 0, 0, 0)), NOV_1_2026);
    // Month and year boundaries.
    assert.equal(calendarDaysSinceEpoch(new Date(2026, 3, 1)), Date.UTC(2026, 3, 1) / 86400000);
    assert.equal(calendarDaysSinceEpoch(new Date(2027, 0, 1)), Date.UTC(2027, 0, 1) / 86400000);
  }));
}
