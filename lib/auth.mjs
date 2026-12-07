// Login for PayDay staff. Users live in the APP_USERS environment variable as
// JSON: {"name@paydayes.com": "scrypt:<saltHex>:<hashHex>"}. Sessions are an
// HMAC-signed cookie keyed by SESSION_SECRET.
import crypto from 'node:crypto';

const COOKIE = 'mbi_session';
const TTL_MS = 12 * 60 * 60 * 1000;

export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt:${salt.toString("hex")}:${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored || '').split(':');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

function users() {
  try { return JSON.parse(process.env.APP_USERS || '{}'); } catch { return {}; }
}

function sign(payload) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || '').update(payload).digest('base64url');
}

export function login(email, password) {
  const e = String(email || '').trim().toLowerCase();
  const stored = Object.entries(users()).find(([k]) => k.toLowerCase() === e)?.[1];
  // Always run scrypt so response time does not reveal whether the user exists.
  const ok = verifyPassword(String(password || ''), stored || hashPassword('x'));
  if (!stored || !ok || !process.env.SESSION_SECRET) return null;
  const payload = Buffer.from(JSON.stringify({ e, x: Date.now() + TTL_MS })).toString('base64url');
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${TTL_MS / 1000}`;
}

export function logoutCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function currentUser(req) {
  const raw = (req.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw || !process.env.SESSION_SECRET) return null;
  const [payload, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!payload || !sig) return null;
  const good = sign(payload);
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  try {
    const { e, x } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (Date.now() > x || !(e in Object.fromEntries(Object.entries(users()).map(([k, v]) => [k.toLowerCase(), v])))) return null;
    return e;
  } catch { return null; }
}
