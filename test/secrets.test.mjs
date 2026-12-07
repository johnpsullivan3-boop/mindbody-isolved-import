import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

test('encrypt/decrypt round trip; tamper fails', async () => {
  process.env.CREDENTIALS_KEY = crypto.randomBytes(32).toString('base64');
  const { encrypt, decrypt } = await import('../lib/secrets.mjs');
  const e = encrypt('s3cret!');
  assert.notEqual(e, 's3cret!');
  assert.equal(decrypt(e), 's3cret!');
  const parts = e.split(':'); parts[3] = Buffer.from('xx').toString('base64');
  assert.throws(() => decrypt(parts.join(':')));
});
