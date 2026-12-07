import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildImport, toCSV, weekStartOf, lookbackStart } from '../lib/transform.mjs';

const tc = (StaffId, date, hours, rate, extra = {}) => ({
  StaffId, Task: 'Front Desk', TimeIn: `${date}T09:00:00`, TimeOut: `${date}T17:00:00`,
  Hours: hours, HourlyRate: rate, Earnings: hours * rate, ...extra,
});
const staff = [{ Id: 101, FirstName: 'Ana', LastName: 'Diaz' }, { Id: 102, FirstName: 'Ben', LastName: 'Cole' }];
const opts = { periodStart: '2026-11-29', periodEnd: '2026-12-12' }; // Sun to Sat, two weeks

test('week math', () => {
  assert.equal(weekStartOf('2026-12-03', 0), '2026-11-29');
  assert.equal(weekStartOf('2026-11-29', 0), '2026-11-29');
  assert.equal(weekStartOf('2026-12-03', 1), '2026-11-30');
  assert.equal(lookbackStart('2026-12-01', 0), '2026-11-29');
});

test('regular hours under 40, no OT', () => {
  const data = { staff, timecards: [tc(101, '2026-11-30', 8, 20), tc(101, '2026-12-01', 8, 20)] };
  const r = buildImport(data, opts);
  assert.equal(r.rows.length, 1);
  assert.deepEqual({ ...r.rows[0], _name: undefined }, { Key: '101', PayItem: 'ERegular', Hours: 16, Dollars: '', OverrideRate: 20, _name: undefined });
});

test('weekly OT split, per-week not per-period', () => {
  // Week 1: 45 hours (5 OT). Week 2: 35 hours (no OT). Period total 80 = no OT if done per period.
  const w1 = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d) => tc(101, d, 9, 20));
  const w2 = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'].map((d) => tc(101, d, 7, 20));
  const r = buildImport({ staff, timecards: [...w1, ...w2] }, opts);
  const reg = r.rows.find((x) => x.PayItem === 'ERegular');
  const ot = r.rows.find((x) => x.PayItem === 'EOvertime');
  assert.equal(reg.Hours, 75);
  assert.equal(ot.Hours, 5);
  assert.equal(ot.OverrideRate, 20);
});

test('blended OT rate with two hourly rates', () => {
  // 30h at $20 then 15h at $30 in one week: blended = (600+450)/45 = 23.3333
  const data = { staff, timecards: [
    tc(101, '2026-11-30', 10, 20), tc(101, '2026-12-01', 10, 20), tc(101, '2026-12-02', 10, 20),
    tc(101, '2026-12-03', 15, 30, { Task: 'Instructor' }),
  ] };
  const r = buildImport(data, opts);
  const regs = r.rows.filter((x) => x.PayItem === 'ERegular');
  assert.deepEqual(regs.map((x) => [x.OverrideRate, x.Hours]), [[20, 30], [30, 10]]);
  const ot = r.rows.find((x) => x.PayItem === 'EOvertime');
  assert.equal(ot.Hours, 5);
  assert.equal(ot.OverrideRate, 23.3333);
});

test('lookback hours from prior period count toward OT but are not paid', () => {
  const p = { periodStart: '2026-12-02', periodEnd: '2026-12-15' }; // starts Wednesday
  const data = { staff, timecards: [
    tc(101, '2026-11-30', 10, 20), tc(101, '2026-12-01', 10, 20), // prior period, same week
    tc(101, '2026-12-02', 10, 20), tc(101, '2026-12-03', 15, 20),
  ] };
  const r = buildImport(data, p);
  assert.equal(r.rows.find((x) => x.PayItem === 'ERegular').Hours, 20);
  assert.equal(r.rows.find((x) => x.PayItem === 'EOvertime').Hours, 5);
  assert.ok(r.flags.some((f) => f.level === 'info' && /earlier in the same workweek/.test(f.message)));
});

test('piece pay, commissions, tips as dollars; OT + piece pay is flagged', () => {
  const w1 = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d) => tc(102, d, 9, 18));
  const data = {
    staff,
    timecards: w1,
    services: [
      { StaffId: 102, ScheduledServiceType: 'Class', Earnings: 40, DateTime: '2026-12-01T18:00:00' },
      { StaffId: 102, ScheduledServiceType: 'Appointment', Earnings: 55, DateTime: '2026-12-09T10:00:00' },
      { StaffId: 102, ScheduledServiceType: 'Class', Earnings: 40, DateTime: '2026-12-20T10:00:00' }, // out of period
    ],
    commissions: [{ StaffId: 102, Earnings: 12.5, SaleDateTime: '2026-12-02T12:00:00' }],
    tips: [{ StaffId: 101, Earnings: 20, SaleDateTime: '2026-12-05T12:00:00' }, { StaffId: 101, Earnings: 15.25, SaleDateTime: '2026-12-06T12:00:00' }],
  };
  const r = buildImport(data, opts);
  const get = (k, i) => r.rows.find((x) => x.Key === k && x.PayItem === i);
  assert.equal(get('102', 'EClass Pay').Dollars, 40);
  assert.equal(get('102', 'EService Pay').Dollars, 55);
  assert.equal(get('102', 'ECommission').Dollars, 12.5);
  assert.equal(get('101', 'ETips').Dollars, 35.25);
  assert.ok(r.flags.some((f) => f.staffId === '102' && f.level === 'warn' && /regular rate/.test(f.message)));
});

test('open time card is excluded and flagged; missing rate exports without override', () => {
  const data = { staff, timecards: [
    { StaffId: 101, TimeIn: '2026-11-30T09:00:00', TimeOut: null, Hours: 3, HourlyRate: 20 },
    tc(101, '2026-12-01', 8, 0, { Earnings: 0 }),
  ] };
  const r = buildImport(data, opts);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].OverrideRate, '');
  assert.ok(r.flags.some((f) => f.level === 'error'));
});

test('custom pay item codes and CSV layout', () => {
  const data = { staff, timecards: [tc(101, '2026-11-30', 8, 20)], tips: [{ StaffId: 101, Earnings: 10, SaleDateTime: '2026-11-30T10:00:00' }] };
  const r = buildImport(data, { ...opts, config: { payItems: { regular: 'E01', tips: 'E45' }, payGroup: 'Biweekly' } });
  const csv = toCSV(r);
  assert.equal(csv, 'PayGroup,Key,PayItem,Hours,Dollars,OverrideRate,OverridePremium\r\nBiweekly,101,E01,8,,20,\r\nBiweekly,101,E45,,10,,\r\n');
});

test('1099: straight-time dollars to contractor item, no OT, misclassification flag', () => {
  const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
  const data = {
    staff,
    timecards: days.map((d) => tc(101, d, 10, 30)), // 50 hrs in one week
    services: [{ StaffId: 101, ScheduledServiceType: 'Class', Earnings: 40, DateTime: '2026-12-01T18:00:00' }],
    tips: [{ StaffId: 101, Earnings: 10, SaleDateTime: '2026-12-02T12:00:00' }],
  };
  const r = buildImport(data, { ...opts, config: { staffTypes: { 101: '1099' } } });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].PayItem, 'E1099 Comp');
  assert.equal(r.rows[0].Dollars, 1550); // 50*30 + 40 + 10
  assert.equal(r.rows[0].Hours, '');
  assert.ok(!r.rows.some((x) => x.PayItem === 'EOvertime'));
  assert.ok(r.flags.some((f) => f.level === 'warn' && /misclassification/.test(f.message)));
});

test('1099 time card with no rate is an error, not silently dropped', () => {
  const r = buildImport({ staff, timecards: [tc(101, '2026-11-30', 5, 0, { Earnings: 0 })] }, { ...opts, config: { staffTypes: { 101: '1099' } } });
  assert.equal(r.rows.length, 0);
  assert.ok(r.flags.some((f) => f.level === 'error' && /no hourly rate/.test(f.message)));
});

test('exclude: no rows, info flag with totals; W-2 staff unaffected', () => {
  const data = {
    staff,
    timecards: [tc(101, '2026-11-30', 8, 20), tc(102, '2026-11-30', 8, 15)],
    commissions: [{ StaffId: 101, Earnings: 25, SaleDateTime: '2026-12-01T10:00:00' }],
  };
  const r = buildImport(data, { ...opts, config: { staffTypes: { 101: 'exclude' } } });
  assert.deepEqual(r.rows.map((x) => x.Key), ['102']);
  const f = r.flags.find((x) => x.staffId === '101');
  assert.equal(f.level, 'info');
  assert.match(f.message, /8 hrs and \$25\.00/);
  assert.equal(f.name, 'Ana Diaz');
});
