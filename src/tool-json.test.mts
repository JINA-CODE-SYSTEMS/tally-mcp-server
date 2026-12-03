import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolJson, localDateOnly } from './tool-json.mjs';

function inZone<T>(tz: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
}

for (const tz of ['Asia/Kolkata', 'UTC', 'America/Los_Angeles', 'Pacific/Auckland']) {
  test(`a voucher date prints as its own day in ${tz}`, () => inZone(tz, () => {
    const row = { master_id: '16', date: new Date(2026, 4, 2), amount: 48000 };
    assert.equal(toolJson({ vouchers: [row] }), '{"vouchers":[{"master_id":"16","date":"2026-05-02","amount":48000}]}');
    assert.equal(localDateOnly(new Date(2026, 11, 31)), '2026-12-31');
  }));
}

test('a real timestamp is left as a timestamp', () => inZone('Asia/Kolkata', () => {
  const at = new Date(2026, 4, 2, 14, 30, 5);
  assert.equal(localDateOnly(at), null);
  assert.equal(toolJson({ at }), JSON.stringify({ at }));
}));

test('everything that is not a date is written exactly as JSON.stringify writes it', () => {
  const v = { a: 1, b: 'x', c: [true, null, { d: 2.5 }], e: undefined, f: 'tab\there' };
  assert.equal(toolJson(v), JSON.stringify(v));
  assert.equal(toolJson(v, null, 2), JSON.stringify(v, null, 2));
  assert.equal(toolJson('text'), '"text"');
  assert.equal(toolJson(null), 'null');
  assert.equal(localDateOnly('2026-05-02'), null);
  assert.equal(localDateOnly(new Date(NaN)), null);
});
