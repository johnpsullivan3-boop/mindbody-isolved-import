// AES-256-GCM encryption for stored Mindbody staff passwords.
// CREDENTIALS_KEY: 32 random bytes, base64. Never change it once passwords are saved,
// or every client's saved password has to be re-entered.
import crypto from 'node:crypto';

function key() {
  const k = Buffer.from(process.env.CREDENTIALS_KEY || '', 'base64');
  if (k.length !== 32) throw new Error('CREDENTIALS_KEY is not set up.');
  return k;
}

export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

export function decrypt(blob) {
  const [v, iv, tag, data] = String(blob || '').split(':');
  if (v !== 'v1') throw new Error('Saved password is unreadable. Re-enter it on the client.');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}
