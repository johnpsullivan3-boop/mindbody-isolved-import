// Mindbody Public API v6 client for the payroll endpoints.
import { addDays, lookbackStart } from './transform.mjs';

const BASE = 'https://api.mindbodyonline.com/public/v6';
const PAGE = 100;
const MAX_DAYS = 14; // Mindbody payroll endpoints accept at most 14 days per request

export class MindbodyError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Split [start, end] (inclusive dates) into chunks of at most 14 days.
export function chunkRange(start, end) {
  const out = [];
  let s = start;
  while (s <= end) {
    const e = addDays(s, MAX_DAYS - 1) < end ? addDays(s, MAX_DAYS - 1) : end;
    out.push([s, e]);
    s = addDays(e, 1);
  }
  return out;
}

function firstArray(obj) {
  for (const v of Object.values(obj || {})) if (Array.isArray(v)) return v;
  return [];
}

export function makeClient({ apiKey, siteId, fetchImpl = fetch }) {
  let calls = 0;
  let token = null;

  function headers(extra = {}) {
    const h = { 'Api-Key': apiKey, SiteId: String(siteId), Accept: 'application/json', ...extra };
    if (token) h.Authorization = token;
    return h;
  }

  async function post(path, body) {
    calls++;
    const res = await fetchImpl(new URL(`${BASE}/${path}`), { method: 'POST', headers: { 'Api-Key': apiKey, SiteId: String(siteId), Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.Error?.Message || data?.Message || `HTTP ${res.status}`;
      throw new MindbodyError(`Mindbody sign-in for the staff login failed: ${msg}`, res.status);
    }
    return data;
  }

  async function get(path, params = {}) {
    const url = new URL(`${BASE}/${path}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
    calls++;
    const res = await fetchImpl(url, { headers: headers() });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    if (!res.ok) {
      const msg = body?.Error?.Message || body?.errors?.[0]?.errorType || body?.Message || `HTTP ${res.status}`;
      throw new MindbodyError(`Mindbody ${path}: ${msg}`, res.status);
    }
    return body;
  }

  async function getAllPages(path, params) {
    const all = [];
    for (let offset = 0; ; offset += PAGE) {
      const body = await get(path, { ...params, 'request.limit': PAGE, 'request.offset': offset });
      const items = firstArray(body);
      all.push(...items);
      const total = body?.PaginationResponse?.TotalResults;
      if (items.length < PAGE || (typeof total === 'number' && all.length >= total)) break;
      if (offset > 50000) break; // safety stop
    }
    return all;
  }

  // Records that come back in two 14-day windows (for example a shift that crosses
  // midnight at a window edge) are kept once: identical records are duplicates.
  async function getRange(path, start, end) {
    const seen = new Set();
    const all = [];
    for (const [s, e] of chunkRange(start, end)) {
      for (const item of await getAllPages(path, { 'request.startDateTime': `${s}T00:00:00`, 'request.endDateTime': `${e}T23:59:59` })) {
        const k = JSON.stringify(item);
        if (seen.has(k)) continue;
        seen.add(k); all.push(item);
      }
    }
    return all;
  }

  // Sources list the time card endpoint under two names; try both.
  async function getTimecards(start, end) {
    try {
      return await getRange('payroll/timecards', start, end);
    } catch (err) {
      if (err.status === 404) return getRange('payroll/timeclock', start, end);
      throw err;
    }
  }

  return {
    get calls() { return calls; },
    // Staff user token: payroll reports need a signed-in staff user with payroll permissions.
    async signIn(username, password) {
      if (!username || !password) return false;
      const r = await post('usertoken/issue', { Username: username, Password: password });
      token = r.AccessToken || null;
      if (!token) throw new MindbodyError('Mindbody did not return a token for the staff login.', 401);
      return true;
    },
    // Each source is pulled on its own so one denied report does not block the others.
    async pullPayroll({ periodStart, periodEnd, workweekStart }) {
      const tcStart = lookbackStart(periodStart, workweekStart);
      const sourceErrors = [];
      const attempt = async (label, fn) => {
        try { return await fn(); } catch (err) {
          if (!(err instanceof MindbodyError)) throw err;
          sourceErrors.push({ source: label, message: err.message, status: err.status });
          return [];
        }
      };
      const timecards = await attempt('Time cards', () => getTimecards(tcStart, periodEnd));
      const services = await attempt('Class and appointment pay', () => getRange('payroll/scheduledserviceearnings', periodStart, periodEnd));
      const commissions = await attempt('Commissions', () => getRange('payroll/commissions', periodStart, periodEnd));
      const tips = await attempt('Tips', () => getRange('payroll/tips', periodStart, periodEnd));
      if (sourceErrors.length === 4) throw new MindbodyError(sourceErrors[0].message, sourceErrors[0].status);
      let staff = [];
      try { staff = await getAllPages('staff/staff', {}); } catch { /* names are optional */ }
      return { timecards, services, commissions, tips, staff, sourceErrors };
    },
    async listStaff() {
      return getAllPages('staff/staff', {});
    },
    async activationCode() {
      return get('site/activationcode');
    },
  };
}

// Sample data for the "demo" site so the tool can be tried before Mindbody access is live.
export function demoData({ periodStart, periodEnd, workweekStart = 0 }) {
  const start = lookbackStart(periodStart, workweekStart);
  const days = [];
  for (let d = start; d <= periodEnd; d = addDays(d, 1)) days.push(d);
  const weekday = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
  const timecards = [];
  const card = (id, d, h, rate, task) => timecards.push({ StaffId: id, Task: task, TimeIn: `${d}T08:00:00`, TimeOut: `${d}T${String(8 + Math.floor(h)).padStart(2, '0')}:${h % 1 ? '30' : '00'}:00`, Hours: h, HourlyRate: rate, Earnings: h * rate });
  for (const d of days) {
    const wd = weekday(d);
    if (wd >= 1 && wd <= 5) { card(1001, d, 9, 18, 'Front Desk'); card(1002, d, 6, 17, 'Front Desk'); }
    if (wd === 6) card(1001, d, 4, 22, 'Manager on Duty');
    if (wd === 2 || wd === 4) card(1005, d, 3, 35, 'Personal Trainer');
  }
  const services = [];
  const commissions = [];
  const tips = [];
  days.filter((d) => d >= periodStart).forEach((d, i) => {
    if (i % 2 === 0) services.push({ StaffId: 1003, ScheduledServiceId: 500 + i, ScheduledServiceType: 'Class', Earnings: 45, DateTime: `${d}T18:00:00` });
    if (i % 3 === 0) services.push({ StaffId: 1004, ScheduledServiceId: 900 + i, ScheduledServiceType: 'Appointment', Earnings: 60, DateTime: `${d}T11:00:00` });
    if (i % 4 === 0) commissions.push({ StaffId: 1002, SaleId: 7000 + i, Earnings: 8.5, SaleDateTime: `${d}T13:00:00` });
    if (weekday(d) === 6) services.push({ StaffId: 1001, ScheduledServiceId: 300 + i, ScheduledServiceType: 'Class', Earnings: 40, DateTime: `${d}T07:00:00` });
    if (i % 2 === 1) tips.push({ StaffId: 1004, SaleId: 8000 + i, Earnings: 12, SaleDateTime: `${d}T12:00:00` });
  });
  const staff = [
    { Id: 1001, FirstName: 'Maria', LastName: 'Lopez' },
    { Id: 1002, FirstName: 'Devon', LastName: 'Hart' },
    { Id: 1003, FirstName: 'Priya', LastName: 'Shah' },
    { Id: 1004, FirstName: 'Sam', LastName: 'Reed' },
    { Id: 1005, FirstName: 'Alex', LastName: 'Kim' },
  ];
  return { timecards, services, commissions, tips, staff, sourceErrors: [] };
}
