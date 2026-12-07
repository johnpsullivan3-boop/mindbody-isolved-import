import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeClient } from '../lib/mindbody.mjs';

function fakeFetch(handler) {
  const seen = [];
  const f = async (url, init) => {
    seen.push({ url: new URL(url), headers: init.headers });
    const { status = 200, body } = handler(new URL(url));
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  f.seen = seen;
  return f;
}

test('headers, 14-day chunks, paging, timecards 404 falls back to timeclock', async () => {
  const f = fakeFetch((u) => {
    const p = u.pathname;
    if (p.endsWith('/payroll/timecards')) return { status: 404, body: { Error: { Message: 'Not found' } } };
    const offset = Number(u.searchParams.get('request.offset'));
    if (p.endsWith('/payroll/timeclock')) {
      // First chunk has 150 rows across 2 pages.
      const first = u.searchParams.get('request.startDateTime').startsWith('2026-11-29');
      const n = first ? (offset === 0 ? 100 : 50) : 0;
      return { body: { PaginationResponse: { TotalResults: first ? 150 : 0 }, TimeCards: Array.from({ length: n }, (_, i) => ({ StaffId: 1, Hours: 1, i })) } };
    }
    if (p.endsWith('/staff/staff')) return { body: { StaffMembers: [{ Id: 1, FirstName: 'A' }] } };
    return { body: { Items: [] } };
  });
  const mb = makeClient({ apiKey: 'k', siteId: '123', fetchImpl: f });
  const data = await mb.pullPayroll({ periodStart: '2026-12-01', periodEnd: '2026-12-31', workweekStart: 0 });
  assert.equal(data.timecards.length, 150);
  assert.equal(data.staff.length, 1);
  assert.equal(f.seen[0].headers['Api-Key'], 'k');
  assert.equal(f.seen[0].headers.SiteId, '123');
  // Time cards start at the workweek start (Sun Nov 29) for overtime lookback.
  const tcCalls = f.seen.filter((s) => s.url.pathname.endsWith('/payroll/timeclock'));
  assert.equal(tcCalls[0].url.searchParams.get('request.startDateTime'), '2026-11-29T00:00:00');
  // Tips: Dec 1 - Dec 31 = 3 chunks of at most 14 days.
  const tipCalls = f.seen.filter((s) => s.url.pathname.endsWith('/payroll/tips'));
  assert.deepEqual(tipCalls.map((s) => s.url.searchParams.get('request.endDateTime')), ['2026-12-14T23:59:59', '2026-12-28T23:59:59', '2026-12-31T23:59:59']);
});

test('Mindbody errors surface with message', async () => {
  const f = fakeFetch(() => ({ status: 401, body: { Error: { Message: 'Invalid API key' } } }));
  const mb = makeClient({ apiKey: 'bad', siteId: '1', fetchImpl: f });
  await assert.rejects(() => mb.pullPayroll({ periodStart: '2026-12-01', periodEnd: '2026-12-02' }), /Invalid API key/);
});
