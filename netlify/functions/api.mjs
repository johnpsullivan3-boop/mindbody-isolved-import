import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';
import { buildImport, toCSV, DEFAULT_CONFIG } from '../../lib/transform.mjs';
import { makeClient, demoData, MindbodyError } from '../../lib/mindbody.mjs';
import { login, logoutCookie, currentUser } from '../../lib/auth.mjs';
import { encrypt, decrypt } from '../../lib/secrets.mjs';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
// globalThis.__STORE__ lets the local test server swap in an in-memory store.
const store = (name) => (globalThis.__STORE__ ? globalThis.__STORE__(name) : getStore({ name, consistency: 'strong' }));
const clients = () => store('clients');
const runs = () => store('runs');

function cleanClient(b, existing = {}) {
  const pi = { ...DEFAULT_CONFIG.payItems, ...(existing.payItems || {}) };
  for (const k of Object.keys(DEFAULT_CONFIG.payItems)) {
    const v = String(b.payItems?.[k] ?? pi[k]).trim();
    pi[k] = v;
  }
  return {
    id: existing.id || crypto.randomUUID(),
    name: String(b.name || existing.name || '').trim().slice(0, 120),
    siteId: String(b.siteId ?? existing.siteId ?? '').trim(),
    payGroup: String(b.payGroup ?? existing.payGroup ?? '').trim().slice(0, 80),
    workweekStart: Math.min(6, Math.max(0, Number(b.workweekStart ?? existing.workweekStart ?? 0) || 0)),
    otThreshold: Number(b.otThreshold ?? existing.otThreshold ?? 40) || 40,
    payItems: pi,
    staffTypes: cleanTypes(b.staffTypes ?? existing.staffTypes),
    mbUser: String(b.mbUser ?? existing.mbUser ?? '').trim().slice(0, 200),
    // Password: blank keeps the saved one, clearMbPassword removes it.
    mbPassEnc: b.clearMbPassword ? '' : (b.mbPassword ? encrypt(String(b.mbPassword)) : (existing.mbPassEnc || '')),
    updatedAt: new Date().toISOString(),
  };
}

function cleanTypes(t) {
  const out = {};
  for (const [k, v] of Object.entries(t || {})) {
    if (/^\d+$/.test(k) && (v === '1099' || v === 'exclude')) out[k] = v; // w2 is the default, not stored
  }
  return out;
}

// What the browser sees: never the encrypted password.
function publicClient(c) {
  const { mbPassEnc, ...rest } = c;
  return { ...rest, hasMbPassword: !!mbPassEnc };
}

async function mindbodyFor(c) {
  const mb = makeClient({ apiKey: process.env.MINDBODY_API_KEY, siteId: c.siteId });
  if (c.mbUser && c.mbPassEnc) await mb.signIn(c.mbUser, decrypt(c.mbPassEnc));
  return mb;
}

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const method = req.method;
  const body = method === 'POST' ? await req.json().catch(() => ({})) : {};

  if (path === 'login' && method === 'POST') {
    const cookie = login(body.email, body.password);
    if (!cookie) return json({ error: 'Email or password is incorrect.' }, 401);
    return json({ ok: true }, 200, { 'Set-Cookie': cookie });
  }
  if (path === 'logout') return json({ ok: true }, 200, { 'Set-Cookie': logoutCookie() });

  const user = currentUser(req);
  if (!user) return json({ error: 'Not signed in.' }, 401);

  try {
    if (path === 'me') return json({ email: user, mindbodyConfigured: !!process.env.MINDBODY_API_KEY });

    if (path === 'clients' && method === 'GET') {
      const store = clients();
      const { blobs } = await store.list();
      const list = (await Promise.all(blobs.map((b) => store.get(b.key, { type: 'json' })))).filter(Boolean);
      list.sort((a, b) => a.name.localeCompare(b.name));
      return json({ clients: list.map(publicClient) });
    }

    if (path === 'clients' && method === 'POST') {
      const store = clients();
      const existing = body.id ? await store.get(body.id, { type: 'json' }) : null;
      const c = cleanClient(body, existing || {});
      if (!c.name) return json({ error: 'Client name is required.' }, 400);
      if (!/^-?\d+$/.test(c.siteId) && c.siteId !== 'demo') return json({ error: 'Mindbody Site ID must be a number (or "demo").' }, 400);
      if (Object.values(c.payItems).some((v) => !/^[ED]./i.test(v))) return json({ error: 'Each pay item must start with E (earning) followed by the iSolved code or title, e.g. E01 or ERegular.' }, 400);
      await store.setJSON(c.id, c);
      return json({ client: publicClient(c) });
    }

    if (path.startsWith('clients/') && method === 'DELETE') {
      await clients().delete(path.slice('clients/'.length));
      return json({ ok: true });
    }

    if (path === 'activation' && method === 'POST') {
      const c = await clients().get(String(body.clientId), { type: 'json' });
      if (!c) return json({ error: 'Client not found.' }, 404);
      if (!process.env.MINDBODY_API_KEY) return json({ error: 'Mindbody API key is not set up yet.' }, 400);
      const mb = makeClient({ apiKey: process.env.MINDBODY_API_KEY, siteId: c.siteId });
      const r = await mb.activationCode();
      return json({ code: r.ActivationCode, link: r.ActivationLink });
    }

    if (path === 'run' && method === 'POST') {
      const { clientId, periodStart, periodEnd } = body;
      if (!isDate(periodStart) || !isDate(periodEnd) || periodEnd < periodStart) return json({ error: 'Enter a valid pay period.' }, 400);
      const days = (Date.parse(periodEnd) - Date.parse(periodStart)) / 86400000 + 1;
      if (days > 31) return json({ error: 'Pay period cannot be longer than 31 days.' }, 400);
      const c = await clients().get(String(clientId), { type: 'json' });
      if (!c) return json({ error: 'Client not found.' }, 404);

      let data; let calls = 0;
      if (c.siteId === 'demo') {
        data = demoData({ periodStart, periodEnd, workweekStart: c.workweekStart });
      } else {
        if (!process.env.MINDBODY_API_KEY) return json({ error: 'Mindbody API key is not set up yet. Use Site ID "demo" to try the tool.' }, 400);
        const mb = await mindbodyFor(c);
        data = await mb.pullPayroll({ periodStart, periodEnd, workweekStart: c.workweekStart });
        calls = mb.calls;
      }
      const result = buildImport(data, { periodStart, periodEnd, config: c });
      for (const e of data.sourceErrors || []) {
        const hint = e.status === 401 || e.status === 403
          ? (c.mbUser ? ' Check that the Mindbody staff login has permission to view payroll reports.' : ' Add a Mindbody staff login with payroll report permission on the client.')
          : '';
        result.flags.unshift({ level: 'error', staffId: '', name: 'Mindbody', message: `${e.source} could not be pulled, so they are missing from this file. ${e.message}.${hint}` });
      }
      const csv = toCSV(result);
      const fileName = `iSolved_Timecard_${c.name.replace(/[^A-Za-z0-9]+/g, '_')}_${periodStart}_to_${periodEnd}.csv`;
      // Audit trail: who ran what, no payroll detail.
      await runs().setJSON(`${new Date().toISOString()}_${c.id}`, { at: new Date().toISOString(), user, clientId: c.id, client: c.name, periodStart, periodEnd, rows: result.rows.length, totals: result.totals, calls });
      return json({ result: { rows: result.rows, employees: result.employees, flags: result.flags, totals: result.totals }, csv, fileName, calls, counts: Object.fromEntries(Object.entries(data).filter(([k]) => k !== 'sourceErrors').map(([k, v]) => [k, v.length])) });
    }

    if (path === 'staff' && method === 'POST') {
      const c = await clients().get(String(body.clientId), { type: 'json' });
      if (!c) return json({ error: 'Client not found.' }, 404);
      let staff;
      if (c.siteId === 'demo') staff = demoData({ periodStart: '2026-01-05', periodEnd: '2026-01-05' }).staff;
      else {
        if (!process.env.MINDBODY_API_KEY) return json({ error: 'Mindbody API key is not set up yet.' }, 400);
        staff = await (await mindbodyFor(c)).listStaff();
      }
      return json({ staff: staff.filter((x) => Number(x.Id) > 0).map((x) => ({ id: String(x.Id), name: [x.FirstName, x.LastName].filter(Boolean).join(' ') || x.DisplayName || `Staff ${x.Id}` })).sort((a, b) => a.name.localeCompare(b.name)) });
    }

    if (path === 'runs' && method === 'GET') {
      const store = runs();
      const { blobs } = await store.list();
      const last = blobs.map((b) => b.key).sort().reverse().slice(0, 25);
      return json({ runs: await Promise.all(last.map((k) => store.get(k, { type: 'json' }))) });
    }

    return json({ error: 'Not found.' }, 404);
  } catch (err) {
    console.error('api error', path, err.message);
    const msg = err instanceof MindbodyError ? err.message : 'Something went wrong. Try again.';
    return json({ error: msg }, err instanceof MindbodyError ? 502 : 500);
  }
};

export const config = { path: '/api/*' };
