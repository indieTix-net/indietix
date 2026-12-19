import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

// Security review 2026-12, finding 10: database connections use TLS with the
// certificate checked for every Aurora/RDS address (Liberty Hall's secret has
// no "ssl" flag, so its connections were unencrypted).

const require = createRequire(import.meta.url);
const MODULE = require.resolve('../src/index.js');

// A fresh copy of the module with these environment settings (it reads the
// CA file once, on first use).
function freshModule(env) {
  delete require.cache[MODULE];
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return require(MODULE);
}
test.afterEach(() => { delete process.env.DB_TLS_CA_FILE; delete process.env.DB_TLS_VERIFY; });

const caFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbtls-')), 'ca.pem');
fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');

test('an RDS address gets TLS with the certificate checked, even with no ssl flag', () => {
  const { databaseSsl } = freshModule({ DB_TLS_CA_FILE: caFile });
  const tls = databaseSsl({ host: 'libertyhall-1.cluster-abc.us-east-2.rds.amazonaws.com' });
  assert.equal(tls.rejectUnauthorized, true);
  assert.match(tls.ca, /BEGIN CERTIFICATE/);
  assert.equal(databaseSsl({ host: 'x.rds.amazonaws.com', ssl: 'false' }).rejectUnauthorized, true, 'RDS always encrypted');
});

test('other hosts: TLS only when the secret says ssl "true"; local test databases stay plain', () => {
  const { databaseSsl } = freshModule({ DB_TLS_CA_FILE: caFile });
  assert.equal(databaseSsl({ host: '127.0.0.1', ssl: 'false' }), false);
  assert.equal(databaseSsl({ host: 'localhost' }), false);
  assert.equal(databaseSsl(undefined), false);
  assert.equal(databaseSsl({ host: 'db.example.com', ssl: 'true' }).rejectUnauthorized, true);
});

test('no CA file (off Lambda): encrypted without the check', () => {
  const { databaseSsl } = freshModule({ DB_TLS_CA_FILE: path.join(os.tmpdir(), 'no-such-ca.pem') });
  assert.deepEqual(databaseSsl({ host: 'x.rds.amazonaws.com' }), { rejectUnauthorized: false });
});

test('DB_TLS_VERIFY=false (emergency switch): encrypted without the check', () => {
  const { databaseSsl } = freshModule({ DB_TLS_CA_FILE: caFile, DB_TLS_VERIFY: 'false' });
  assert.deepEqual(databaseSsl({ host: 'x.rds.amazonaws.com' }), { rejectUnauthorized: false });
});

test('ES-module functions can import it by name', async () => {
  const mod = await import('../src/index.js');
  assert.equal(typeof mod.databaseSsl, 'function');
  assert.equal(typeof mod.databaseTls, 'function');
});
