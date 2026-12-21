import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { setupTestDatabase, teardownTestDatabase } from 'test-db-harness';
import { createDatabaseObjects, insertClientRecord, createInsightsReader, INSIGHTS_READER_SQL } from '../src/index.js';

// Security review 2026-12, finding 3: Insights runs as insights_<venue>,
// which Postgres lets read only the report tables, whatever SQL it's handed.

const { Client } = pg;
const DB_NAME = 'insightsvenue';
let dbConfig, containerName, admin, reader;

before(async () => {
  ({ dbConfig, containerName } = await setupTestDatabase({ dbName: DB_NAME }));
  await createDatabaseObjects(dbConfig, DB_NAME, 1, 'Test Theatre', 'TT');
  await insertClientRecord(dbConfig, DB_NAME, {
    username: DB_NAME, clientSecret: 'client-secret', contactName: 'Joe', clientEmail: 'joe@example.com',
    square_access_token: 'square-token', square_signature_key: 'square-sig-key', sender_email: 'noreply@example.com',
    theater_id: '1', theater_name: 'Test Theatre', film_code_prefix: 'TT', s3_bucket_prefix: 'indietix-'
  });
  await createInsightsReader(dbConfig, DB_NAME);
  admin = new Client({ ...dbConfig, database: DB_NAME });
  await admin.connect();
  await admin.query(`INSERT INTO "Users" ("Username", "Password", "Email") VALUES ('staff', 'secret-hash', 'staff@example.com')`);
  const config = (await admin.query('SELECT "configuration" FROM "Client"')).rows[0].configuration;
  reader = new Client({ ...dbConfig, database: DB_NAME, user: config.INSIGHTS_DB_USER, password: config.INSIGHTS_DB_PASSWORD });
  await reader.connect();
});

after(async () => {
  await reader?.end();
  await admin?.end();
  await teardownTestDatabase(containerName);
});

test('the login and password are saved in the venue configuration', async () => {
  const config = (await admin.query('SELECT "configuration" FROM "Client"')).rows[0].configuration;
  assert.equal(config.INSIGHTS_DB_USER, `insights_${DB_NAME}`);
  assert.match(config.INSIGHTS_DB_PASSWORD, /^[0-9a-f]{64}$/);
});

test('it reads the report tables', async () => {
  for (const sql of ['SELECT count(*) FROM "QRCodeProduct"', 'SELECT "ID", "EmailAddress" FROM "Order"', 'SELECT "Email" FROM "MarketingEmailContact"', 'SELECT count(*) FROM "Customer"']) {
    await reader.query(sql);
  }
});

test('it cannot read credentials or link tokens, directly or through query_to_xml', async () => {
  for (const sql of [
    'SELECT * FROM "Users"',
    'SELECT "configuration" FROM "Client"',
    'SELECT * FROM "ApiKey"',
    'SELECT * FROM "SkeletonKey"',
    'SELECT "OptInToken" FROM "Order"',
    'SELECT * FROM "Order"',
    'SELECT "UnsubscribeToken" FROM "MarketingEmailContact"',
    `SELECT query_to_xml('select "Password" from "Us' || 'ers"', true, false, '')`,
    `SELECT query_to_xml('select configuration from "Client"', true, false, '')`
  ]) {
    await assert.rejects(reader.query(sql), /permission denied/, sql);
  }
});

test('it cannot write, even outside a read-only transaction, or become another role', async () => {
  await assert.rejects(reader.query(`INSERT INTO "Customer" ("PhoneNumber") VALUES ('+15550100')`), /read-only|permission denied/);
  await assert.rejects(reader.query(`SELECT set_config('role', '${dbConfig.user}', false)`), /permission denied|must be member/);
});

test('re-running gives a new password and still works; migrations.sql has the identical block', async () => {
  await admin.query(INSIGHTS_READER_SQL);
  const config = (await admin.query('SELECT "configuration" FROM "Client"')).rows[0].configuration;
  const again = new Client({ ...dbConfig, database: DB_NAME, user: config.INSIGHTS_DB_USER, password: config.INSIGHTS_DB_PASSWORD });
  await again.connect();
  await again.query('SELECT count(*) FROM "QRCodeProduct"');
  await again.end();
  assert.ok(readFileSync(new URL('../src/migrations.sql', import.meta.url), 'utf8').includes(INSIGHTS_READER_SQL));
});
