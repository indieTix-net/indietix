import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// Security review 2026-12, finding 10: database connections use TLS with the
// certificate checked for every Aurora/RDS address (Liberty Hall's secret has
// no "ssl" flag, so its connections were unencrypted).

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let n = 0;
async function freshModule(env) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    return await import(`../src/utils/db-tls.mjs?fresh=${n++}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const caFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbtls-')), 'ca.pem');
fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');

test('an RDS address gets TLS with the certificate checked, even with no ssl flag', async () => {
  const { databaseSsl } = await freshModule({ DB_TLS_CA_FILE: caFile, DB_TLS_VERIFY: undefined });
  const tls = databaseSsl({ host: 'libertyhall-1.cluster-abc.us-east-2.rds.amazonaws.com' });
  assert.equal(tls.rejectUnauthorized, true);
  assert.match(tls.ca, /BEGIN CERTIFICATE/);
  assert.equal(databaseSsl({ host: 'x.rds.amazonaws.com', ssl: 'false' }).rejectUnauthorized, true, 'RDS always encrypted');
});

test('other hosts: TLS only when the secret says ssl "true"; local test databases stay plain', async () => {
  const { databaseSsl } = await freshModule({ DB_TLS_CA_FILE: caFile, DB_TLS_VERIFY: undefined });
  assert.equal(databaseSsl({ host: '127.0.0.1', ssl: 'false' }), false);
  assert.equal(databaseSsl({ host: 'localhost' }), false);
  assert.equal(databaseSsl({ host: 'db.example.com', ssl: 'true' }).rejectUnauthorized, true);
});

test('no CA file (off Lambda) or DB_TLS_VERIFY=false: encrypted without the check', async () => {
  const missing = await freshModule({ DB_TLS_CA_FILE: path.join(os.tmpdir(), 'no-such-ca.pem'), DB_TLS_VERIFY: undefined });
  assert.deepEqual(missing.databaseSsl({ host: 'x.rds.amazonaws.com' }), { rejectUnauthorized: false });
  process.env.DB_TLS_VERIFY = 'false'; // read on first use
  try {
    const off = await freshModule({ DB_TLS_CA_FILE: caFile });
    assert.deepEqual(off.databaseSsl({ host: 'x.rds.amazonaws.com' }), { rejectUnauthorized: false });
  } finally {
    delete process.env.DB_TLS_VERIFY;
  }
});

test('every function that connects to the database has the same DATABASE TLS block', () => {
  const block = (text) => {
    const m = text.match(/\/\/ ---- DATABASE TLS ----[\s\S]*?\/\/ ---- END DATABASE TLS ----/);
    return m && m[0].replace(/export function/g, 'function');
  };
  const reference = block(fs.readFileSync(path.join(ROOT, 'QRScanner/src/utils/db-tls.mjs'), 'utf8'));
  assert.ok(reference);
  for (const file of ['getSquareOrders/src/index.mjs', 'smsOptInOptOut/src/index.mjs', 'marketingEngine/src/index.mjs',
    'expireQRCodeSquareModifiers/src/index.mjs', 'squareTokenRefresher/src/index.mjs', 'DailyPgQueryAndSftp/src/index.js',
    'clientSetup-Teardown/src/index.js', 'clientReporting/src/index.js', 'infrastructure/client-setup-teardown/sql-runner/index.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.equal(block(text), reference, file);
    assert.doesNotMatch(text, /ssl === 'true' \? \{ rejectUnauthorized: false \}/, `${file} still skips the certificate check`);
  }
});
