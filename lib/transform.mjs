// Mindbody payroll data -> iSolved "Timecard Import 1" rows.
// Pure functions, no I/O, so they can be tested directly.

export const DEFAULT_CONFIG = {
  payItems: {
    regular: 'ERegular',
    overtime: 'EOvertime',
    classPay: 'EClass Pay',
    appointmentPay: 'EService Pay',
    enrollmentPay: 'EClass Pay',
    commission: 'ECommission',
    tips: 'ETips',
    contractor: 'E1099 Comp',
  },
  staffTypes: {}, // staffId -> 'w2' | '1099' | 'exclude' (default w2)
  workweekStart: 0, // 0 = Sunday ... 6 = Saturday
  otThreshold: 40,
  payGroup: '',
};

const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const r4 = (n) => Math.round((n + Number.EPSILON) * 10000) / 10000;
const num = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? 0 : Number(v));

// Mindbody returns site-local times without an offset ("2026-12-01T09:00:00").
// Treat them as plain calendar dates so no timezone shift happens.
export function dateOnly(s) {
  return String(s || '').slice(0, 10);
}

function toUTC(d) {
  const [y, m, dd] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, dd);
}

function fromUTC(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// First day of the workweek that contains date d.
export function weekStartOf(d, workweekStart = 0) {
  const ms = toUTC(d);
  const dow = new Date(ms).getUTCDay();
  const back = (dow - workweekStart + 7) % 7;
  return fromUTC(ms - back * 86400000);
}

export function addDays(d, n) {
  return fromUTC(toUTC(d) + n * 86400000);
}

// Date the time card pull must start from so overtime counts hours worked
// earlier in a workweek that began before the pay period.
export function lookbackStart(periodStart, workweekStart = 0) {
  return weekStartOf(periodStart, workweekStart);
}

function staffName(staffMap, id) {
  const s = staffMap.get(String(id));
  if (!s) return `Staff ${id}`;
  return [s.FirstName, s.LastName].filter(Boolean).join(' ') || s.DisplayName || `Staff ${id}`;
}

/**
 * @param {object} data { timecards, services, commissions, tips, staff }
 * @param {object} opts { periodStart, periodEnd, config }
 * @returns {{ rows, employees, flags, totals }}
 */
export function buildImport(data, opts) {
  const config = {
    ...DEFAULT_CONFIG,
    ...(opts.config || {}),
    payItems: { ...DEFAULT_CONFIG.payItems, ...((opts.config || {}).payItems || {}) },
  };
  const { periodStart, periodEnd } = opts;
  const inPeriod = (d) => d >= periodStart && d <= periodEnd;
  const ws = Number(config.workweekStart) || 0;
  const threshold = num(config.otThreshold) || 40;

  const typeOf = (id) => (config.staffTypes || {})[String(id)] || 'w2';
  const excluded = new Map(); // staffId -> { hours, dollars }
  const exclude = (id, hours, dollars) => {
    const k = String(id); const x = excluded.get(k) || { hours: 0, dollars: 0 };
    x.hours += hours; x.dollars += dollars; excluded.set(k, x);
  };
  const contractorHours = new Map(); // staffId -> hours
  const staffMap = new Map((data.staff || []).map((s) => [String(s.Id ?? s.StaffId), s]));
  const flags = [];
  const emp = new Map(); // staffId -> accumulator

  const get = (id) => {
    const k = String(id);
    if (!emp.has(k)) {
      emp.set(k, {
        staffId: k,
        name: staffName(staffMap, k),
        regular: new Map(), // rate -> hours
        overtime: new Map(), // rate -> hours
        dollars: new Map(), // payItem -> amount
        weeks: new Map(), // weekStart -> { hours, earnings, piece, commission }
      });
      if (!staffMap.has(k) && staffMap.size) {
        flags.push({ level: 'warn', staffId: k, message: 'Staff ID not found in the Mindbody staff list.' });
      }
    }
    return emp.get(k);
  };
  const week = (e, d) => {
    const w = weekStartOf(d, ws);
    if (!e.weeks.has(w)) e.weeks.set(w, { hours: 0, earnings: 0, piece: 0, commission: 0, lookback: false });
    return e.weeks.get(w);
  };
  const addDollars = (e, item, amt) => e.dollars.set(item, (e.dollars.get(item) || 0) + amt);

  // ---- Time cards: weekly overtime ----
  const cards = (data.timecards || [])
    .map((c) => ({ ...c, _d: dateOnly(c.TimeIn) }))
    .filter((c) => c._d && c._d <= periodEnd)
    .sort((a, b) => String(a.TimeIn).localeCompare(String(b.TimeIn)));

  const byEmpWeek = new Map();
  for (const c of cards) {
    const type = typeOf(c.StaffId);
    if (type === 'exclude') {
      if (c._d >= periodStart && c.TimeOut) exclude(c.StaffId, num(c.Hours), 0);
      continue;
    }
    const e = get(c.StaffId);
    const hours = num(c.Hours);
    const rate = num(c.HourlyRate);
    if (type === '1099') {
      // Contractors: straight time, no overtime, paid as dollars to the contractor earning.
      if (c._d < periodStart || !c.TimeOut || hours <= 0) {
        if (!c.TimeOut && c._d >= periodStart) flags.push({ level: 'error', staffId: e.staffId, message: `Open time card on ${c._d} (no clock out). Hours not included.` });
        continue;
      }
      if (rate <= 0) {
        flags.push({ level: 'error', staffId: e.staffId, message: `1099 time card on ${c._d} (${r2(hours)} hrs) has no hourly rate in Mindbody, so it cannot be paid. Add the rate in Mindbody or pay it manually.` });
        continue;
      }
      addDollars(e, config.payItems.contractor, num(c.Earnings) || hours * rate);
      contractorHours.set(e.staffId, (contractorHours.get(e.staffId) || 0) + hours);
      continue;
    }
    if (!c.TimeOut) {
      flags.push({ level: 'error', staffId: e.staffId, message: `Open time card on ${c._d} (no clock out). Hours not included.` });
      continue;
    }
    if (hours <= 0) continue;
    if (rate <= 0) {
      flags.push({ level: 'warn', staffId: e.staffId, message: `Time card on ${c._d} has no hourly rate in Mindbody. Exported without an override rate, so iSolved will use the employee's rate.` });
    }
    const w = week(e, c._d);
    const key = `${e.staffId}|${weekStartOf(c._d, ws)}`;
    if (!byEmpWeek.has(key)) byEmpWeek.set(key, { e, w, wk: weekStartOf(c._d, ws), cum: 0, otHours: 0, lookbackHours: 0 });
    const bucket = byEmpWeek.get(key);
    w.hours += hours;
    w.earnings += num(c.Earnings) || hours * rate;

    if (c._d < periodStart) {
      bucket.cum += hours;
      bucket.lookbackHours += hours;
      w.lookback = true;
      continue;
    }
    const reg = Math.max(0, Math.min(hours, threshold - bucket.cum));
    const ot = hours - reg;
    bucket.cum += hours;
    if (reg > 0) e.regular.set(rate, (e.regular.get(rate) || 0) + reg);
    if (ot > 0) bucket.otHours += ot;
  }

  // ---- Piece pay, commissions, tips (in period only) ----
  for (const s of data.services || []) {
    const d = dateOnly(s.DateTime);
    if (!inPeriod(d)) continue;
    const amt = num(s.Earnings);
    if (!amt) continue;
    if (typeOf(s.StaffId) === 'exclude') { exclude(s.StaffId, 0, amt); continue; }
    const e = get(s.StaffId);
    const type = String(s.ScheduledServiceType || '').toLowerCase();
    const item = typeOf(s.StaffId) === '1099' ? config.payItems.contractor
      : type === 'appointment' ? config.payItems.appointmentPay
      : type === 'enrollment' ? config.payItems.enrollmentPay
      : config.payItems.classPay;
    addDollars(e, item, amt);
    week(e, d).piece += amt;
  }
  for (const c of data.commissions || []) {
    const d = dateOnly(c.SaleDateTime);
    if (!inPeriod(d)) continue;
    const amt = num(c.Earnings);
    if (!amt) continue;
    if (typeOf(c.StaffId) === 'exclude') { exclude(c.StaffId, 0, amt); continue; }
    const e = get(c.StaffId);
    addDollars(e, typeOf(c.StaffId) === '1099' ? config.payItems.contractor : config.payItems.commission, amt);
    week(e, d).commission += amt;
  }
  for (const t of data.tips || []) {
    const d = dateOnly(t.SaleDateTime);
    if (!inPeriod(d)) continue;
    const amt = num(t.Earnings);
    if (!amt) continue;
    if (typeOf(t.StaffId) === 'exclude') { exclude(t.StaffId, 0, amt); continue; }
    addDollars(get(t.StaffId), typeOf(t.StaffId) === '1099' ? config.payItems.contractor : config.payItems.tips, amt);
  }

  // ---- Overtime rate per week: blended hourly rate from time cards ----
  for (const { e, w, wk, otHours, lookbackHours } of byEmpWeek.values()) {
    const wkLabel = `Week of ${wk} to ${addDays(wk, 6)}`;
    if (otHours <= 0) continue;
    const blended = w.hours ? r4(w.earnings / w.hours) : 0;
    e.overtime.set(blended, (e.overtime.get(blended) || 0) + otHours);
    if (lookbackHours > 0) {
      flags.push({ level: 'info', staffId: e.staffId, message: `${wkLabel}: overtime includes ${r2(lookbackHours)} hours worked earlier in the same workweek, before this pay period.` });
    }
    const extra = w.piece + w.commission;
    if (extra > 0) {
      flags.push({
        level: 'warn',
        staffId: e.staffId,
        message: `${wkLabel}: ${r2(otHours)} OT hours paid at blended hourly rate $${blended.toFixed(2)}. Same week also has $${r2(w.piece).toFixed(2)} class/service pay and $${r2(w.commission).toFixed(2)} commission, which by law belong in the regular rate. Review the OT rate before payroll.`,
      });
    }
  }

  for (const [id, h] of contractorHours) {
    flags.push({ level: 'warn', staffId: id, message: `Set up as 1099 but has ${r2(h)} time-clock hours this period, paid as straight-time dollars with no overtime. Hourly time-clock work is a common sign of misclassification. Confirm the classification with the client.` });
  }
  for (const [id, x] of excluded) {
    const parts = [x.hours ? `${r2(x.hours)} hrs` : '', x.dollars ? `$${r2(x.dollars).toFixed(2)}` : ''].filter(Boolean).join(' and ');
    if (parts) flags.push({ level: 'info', staffId: id, message: `Excluded from the import (${parts} in Mindbody this period).` });
  }

  // ---- Rows ----
  const rows = [];
  const employees = [];
  const totals = { regularHours: 0, overtimeHours: 0, dollars: 0 };
  const sorted = [...emp.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const e of sorted) {
    const before = rows.length;
    const push = (payItem, hours, dollars, rate) => {
      rows.push({
        Key: e.staffId,
        PayItem: payItem,
        Hours: hours ? r2(hours) : '',
        Dollars: dollars ? r2(dollars) : '',
        OverrideRate: rate ? r4(rate) : '',
        _name: e.name,
      });
    };
    for (const [rate, h] of [...e.regular].sort((a, b) => a[0] - b[0])) {
      if (r2(h) > 0) { push(config.payItems.regular, h, 0, rate); totals.regularHours += r2(h); }
    }
    for (const [rate, h] of [...e.overtime].sort((a, b) => a[0] - b[0])) {
      if (r2(h) > 0) { push(config.payItems.overtime, h, 0, rate); totals.overtimeHours += r2(h); }
    }
    for (const [item, amt] of e.dollars) {
      if (r2(amt) !== 0) { push(item, 0, amt, 0); totals.dollars += r2(amt); }
      if (amt < 0) flags.push({ level: 'warn', staffId: e.staffId, message: `${item} total is negative ($${r2(amt).toFixed(2)}), likely a return or refund.` });
    }
    if (rows.length > before) employees.push({ staffId: e.staffId, name: e.name, rows: rows.length - before });
  }
  totals.regularHours = r2(totals.regularHours);
  totals.overtimeHours = r2(totals.overtimeHours);
  totals.dollars = r2(totals.dollars);

  const nameOf = new Map([...emp.values()].map((e) => [e.staffId, e.name]));
  for (const f of flags) f.name = nameOf.get(f.staffId) || staffName(staffMap, f.staffId);

  return { rows, employees, flags, totals, config };
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// iSolved Timecard Import 1 CSV. OverridePremium is present but empty so iSolved
// applies the overtime premium to the override rate (per the import spec).
export function toCSV(result, { payGroup } = {}) {
  const pg = payGroup ?? result.config?.payGroup;
  const cols = [...(pg ? ['PayGroup'] : []), 'Key', 'PayItem', 'Hours', 'Dollars', 'OverrideRate', 'OverridePremium'];
  const lines = [cols.join(',')];
  for (const r of result.rows) {
    const vals = { ...r, PayGroup: pg, OverridePremium: '' };
    lines.push(cols.map((c) => csvCell(vals[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
