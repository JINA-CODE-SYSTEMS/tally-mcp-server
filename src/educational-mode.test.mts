import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOfIsoDate, educationalDateProblems, parseEducationalModeResponse, makeEducationalModeChecker, describeEducationalRefusal, EDUCATIONAL_MODE_PROBE_XML } from './educational-mode.mjs';

test('dayOfIsoDate: only YYYY-MM-DD strings count', () => {
  assert.equal(dayOfIsoDate('2026-11-30'), 30);
  assert.equal(dayOfIsoDate(' 2026-12-01 '), 1);
  assert.equal(dayOfIsoDate('30-11-2026'), null);
  assert.equal(dayOfIsoDate('2026-11-00'), null);
  assert.equal(dayOfIsoDate(20261130), null);
  assert.equal(dayOfIsoDate(undefined), null);
});

test('educationalDateProblems: the 1st, 2nd and 31st pass, anything else is reported', () => {
  assert.deepEqual(educationalDateProblems({ fromDate: '2026-11-01', toDate: '2026-12-31' }), []);
  assert.deepEqual(educationalDateProblems({ fromDate: '2026-11-02', toDate: '2026-12-01' }), []);
  assert.deepEqual(educationalDateProblems({ fromDate: '2026-11-01', toDate: '2026-11-30' }), [{ field: 'toDate', value: '2026-11-30' }]);
  assert.deepEqual(educationalDateProblems({ date: '2026-12-03' }), [{ field: 'date', value: '2026-12-03' }]);
  assert.deepEqual(educationalDateProblems({ ledgerName: 'Cash' }), []);
  assert.deepEqual(educationalDateProblems(null), []);
});

test('educationalDateProblems: looks at every row of a batch, and leaves malformed dates to the tool', () => {
  const problems = educationalDateProblems({ vouchers: [{ date: '2026-12-01' }, { date: '2026-12-15' }, { date: 'tomorrow' }, null] });
  assert.deepEqual(problems, [{ field: 'vouchers[1].date', value: '2026-12-15' }]);
});

test('parseEducationalModeResponse: Yes, No, and no answer', () => {
  assert.equal(parseEducationalModeResponse('<DATA>\n <ROW>\n  <EDU>Yes</EDU>\n </ROW>\n</DATA>'), true);
  assert.equal(parseEducationalModeResponse('<DATA><ROW><EDU>No</EDU></ROW></DATA>'), false);
  assert.equal(parseEducationalModeResponse('<DATA><ROW><EDU></EDU></ROW></DATA>'), null);
  assert.equal(parseEducationalModeResponse('<RESPONSE>Unknown Request</RESPONSE>'), null);
  assert.equal(parseEducationalModeResponse(''), null);
});

test('checker: caches a licensed answer for ten minutes and an Educational one for one', async () => {
  let calls = 0; let answer = 'No'; let t = 0;
  const check = makeEducationalModeChecker(async (xml) => { assert.equal(xml, EDUCATIONAL_MODE_PROBE_XML); calls++; return `<DATA><ROW><EDU>${answer}</EDU></ROW></DATA>`; }, () => t);
  assert.equal(await check(), false);
  t = 9 * 60_000; assert.equal(await check(), false); assert.equal(calls, 1);
  t = 11 * 60_000; answer = 'Yes'; assert.equal(await check(), true); assert.equal(calls, 2);
  t += 30_000; assert.equal(await check(), true); assert.equal(calls, 2);
  t += 31_000; answer = 'No'; assert.equal(await check(), false); assert.equal(calls, 3);
});

test('checker: a failed or unreadable probe is "not known" and is asked again next time', async () => {
  let calls = 0;
  const check = makeEducationalModeChecker(async () => { calls++; if (calls === 1) throw new Error('ECONNREFUSED'); return calls === 2 ? '<nothing/>' : '<EDU>Yes</EDU>'; });
  assert.equal(await check(), null);
  assert.equal(await check(), null);
  assert.equal(await check(), true);
  assert.equal(calls, 3);
});

test('describeEducationalRefusal: names the dates and says nothing was done', () => {
  const d = describeEducationalRefusal([{ field: 'toDate', value: '2026-11-30' }]);
  assert.match(d.message, /Educational mode/);
  assert.match(d.message, /toDate=2026-11-30/);
  assert.match(d.message, /Nothing was read or written/);
  assert.match(d.remedy, /31st/);
  const many = describeEducationalRefusal(Array.from({ length: 8 }, (_, i) => ({ field: `vouchers[${i}].date`, value: '2026-12-15' })));
  assert.match(many.message, /and 3 more/);
});
