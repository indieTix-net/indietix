import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { setupTestDatabase, teardownTestDatabase } from 'test-db-harness';
import { createDatabaseObjects, insertClientRecord, MEMBERSHIP_SCHEMA_SQL } from '../src/index.js';

const { Client } = pg;
const DB_NAME = 'migrations_test';
const MIGRATIONS = readFileSync(new URL('../src/migrations.sql', import.meta.url), 'utf8');

// A venue that isn't Liberty Hall, with an apostrophe in its name so the
// generated function body's quoting gets exercised.
const THEATER_ID = 54321;
const THEATER_NAME = "Joe's Cinema";
const FILM_CODE_PREFIX = 'JC';

let dbConfig, containerName, client;

before(async () => {
  ({ dbConfig, containerName } = await setupTestDatabase({ dbName: DB_NAME }));
  await createDatabaseObjects(dbConfig, DB_NAME, THEATER_ID, THEATER_NAME, FILM_CODE_PREFIX);
  await insertClientRecord(dbConfig, DB_NAME, {
    username: 'JOESCINEMA',
    clientSecret: 'client-secret',
    contactName: 'Joe',
    clientEmail: 'joe@example.com',
    square_access_token: 'square-token',
    square_signature_key: 'square-sig-key',
    sender_email: 'noreply@example.com',
    theater_id: String(THEATER_ID),
    theater_name: THEATER_NAME,
    film_code_prefix: FILM_CODE_PREFIX,
    s3_bucket_prefix: 'indietix-'
  });
  client = new Client(dbConfig);
  await client.connect();
});

after(async () => {
  await client.end();
  await teardownTestDatabase(containerName);
});

async function bdorDefinition() {
  const { rows } = await client.query(`SELECT pg_get_functiondef('public.bdor_for_date(date)'::regprocedure) AS def`);
  return rows[0].def;
}

async function config() {
  const { rows } = await client.query('SELECT configuration FROM "Client" LIMIT 1');
  const c = rows[0].configuration;
  return typeof c === 'string' ? JSON.parse(c) : c;
}

test('migrations.sql: names no particular venue', () => {
  assert.doesNotMatch(MIGRATIONS, /Liberty Hall|M5E5N7KAHZA7Q|69938|'LH'::text/);
});

test('migrations.sql: runs on a fresh venue and rebuilds bdor_for_date with that venue\'s own values', async () => {
  await client.query(MIGRATIONS);
  const def = await bdorDefinition();
  assert.match(def, /54321 AS "TheatreID"/);
  assert.match(def, /'Joe''s Cinema'::text AS "Theatre Name"/);
  assert.match(def, /'JC'::text \|\| substring\(md5/);
  assert.match(def, /'refunded', 'transferred', 'cancelled'/, 'the later (2026-10-25) version wins');

  await client.query(`
    INSERT INTO "QRCodeProduct" ("QRCode", "ProductName", "ProductDate", "ExpirationDate", "ProductLocation",
                                 "ProductDetails", "ProductID", "ProductPrice", "ProductType", "Status")
    VALUES ('MIGTEST1', 'Test Film', '2026-11-01 19:30:00', '2026-11-02 00:00:00', 'Main Theater',
            'details', 'PID1', 10.93, 'Movie', 'valid')`);
  const { rows } = await client.query(`SELECT * FROM bdor_for_date('2026-11-01')`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].TheatreID, THEATER_ID);
  assert.equal(rows[0]['Theatre Name'], THEATER_NAME);
  assert.match(rows[0]['Film Code'], /^JC[0-9a-f]{6}$/);
});

test('migrations.sql: is safe to re-run', async () => {
  await client.query(MIGRATIONS);
  assert.match(await bdorDefinition(), /54321 AS "TheatreID"/);
});

test('migrations.sql: a venue missing FILM_CODE_PREFIX gets the prefix already baked into its function', async () => {
  await client.query(`UPDATE "Client" SET configuration = (configuration::jsonb - 'FILM_CODE_PREFIX')::json`);
  assert.equal((await config()).FILM_CODE_PREFIX, undefined);
  await client.query(MIGRATIONS);
  assert.equal((await config()).FILM_CODE_PREFIX, FILM_CODE_PREFIX);
});

test('migrations.sql: a missing THEATER_ID stops with a clear error and leaves bdor_for_date alone', async () => {
  const before = await bdorDefinition();
  await client.query(`UPDATE "Client" SET configuration = (configuration::jsonb - 'THEATER_ID')::json`);
  await assert.rejects(client.query(MIGRATIONS), /THEATER_ID must be digits, got \(missing\)/);
  await client.query('ROLLBACK').catch(() => {});
  assert.equal(await bdorDefinition(), before);
  await client.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"THEATER_ID": "54321"}'::jsonb)::json`);
});

// ---- 2026-11-01: tax rate and screen numbers move into Client Settings ----

async function insertMovieTicket(qrCode, venue, status, date) {
  await client.query(`
    INSERT INTO "QRCodeProduct" ("QRCode", "ProductName", "ProductDate", "ExpirationDate", "ProductLocation",
                                 "ProductDetails", "ProductID", "ProductPrice", "ProductType", "Status", "ProductVenue")
    VALUES ($1, 'Test Film', $2, $2::timestamp + interval '1 day', 'Main', 'details', 'PID1', 10.93, 'Movie', $3, $4)`,
    [qrCode, `${date} 19:30:00`, status, venue]);
}

async function reportFigures(date) {
  const { rows } = await client.query(`SELECT * FROM bdor_for_date($1)`, [date]);
  return rows.map(r => JSON.stringify([r.Screen, String(r.Gross), String(r.Net), String(r.Tax), r.Sold, r.Refunded])).sort();
}

test('migrations.sql: a venue still on an old baked-in function keeps exactly the same report figures', async () => {
  // Install a real pre-2026-11-01 function (the last one in the preserved
  // Liberty Hall record: 9.3% tax, "little" = screen 2), on a venue that
  // has neither setting yet.
  const record = readFileSync(new URL('../migrations/liberty-hall.sql', import.meta.url), 'utf8');
  const oldFunctions = record.match(/CREATE OR REPLACE FUNCTION public\.bdor_for_date\(p_report_date date\)[\s\S]*?\n\$\$;/g);
  await client.query(oldFunctions[oldFunctions.length - 1]);
  await client.query(`UPDATE "Client" SET configuration = (configuration::jsonb - 'SALES_TAX_RATE' - 'SCREEN_NUMBERS')::json`);

  const date = '2026-11-02';
  await insertMovieTicket('OLD-1', 'Little Theater', 'valid', date);
  await insertMovieTicket('OLD-2', 'Main Auditorium', 'valid', date);
  await insertMovieTicket('OLD-3', 'Little Theater', 'refunded', date);
  await insertMovieTicket('OLD-4', 'Main Auditorium', 'cancelled', date);
  const before = await reportFigures(date);

  await client.query(MIGRATIONS);

  const cfg = await config();
  assert.equal(cfg.SALES_TAX_RATE, '9.3');
  assert.deepEqual(cfg.SCREEN_NUMBERS, { little: '2' });
  assert.match(await bdorDefinition(), /SALES_TAX_RATE/);
  assert.deepEqual(await reportFigures(date), before);
});

test('migrations.sql: a venue that already has the settings keeps them, even blank', async () => {
  await client.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"SALES_TAX_RATE": "", "SCREEN_NUMBERS": {"studio": "4"}}'::jsonb)::json`);
  await client.query(MIGRATIONS);
  const cfg = await config();
  assert.equal(cfg.SALES_TAX_RATE, '');
  assert.deepEqual(cfg.SCREEN_NUMBERS, { studio: '4' });
});

test('migrations.sql: the 2026-12-06 membership block is the same SQL new venues get', () => {
  assert.ok(MIGRATIONS.includes(MEMBERSHIP_SCHEMA_SQL.trim()), 'migrations.sql must contain MEMBERSHIP_SCHEMA_SQL exactly');
});

test('bdor_for_date: a member admission reports its ReportedValue; every other ticket reports its price as before', async () => {
  await client.query(MIGRATIONS);
  const date = '2026-12-12';
  await client.query(`DELETE FROM "QRCodeProduct" WHERE "ProductDate"::date = $1`, [date]);
  await insertMovieTicket('RV-PAID', 'Main Auditorium', 'valid', date);
  const paidOnly = await reportFigures(date);
  await client.query(`
    INSERT INTO "QRCodeProduct" ("QRCode", "ProductName", "ProductDate", "ExpirationDate", "ProductLocation",
                                 "ProductDetails", "ProductID", "ProductPrice", "ReportedValue", "ProductType", "Status", "ProductVenue", "ProductSeatCode")
    VALUES ('RV-MEMBER', 'Test Film', $1, $1::timestamp + interval '1 day', 'Main', 'details', 'PID1', 0, 8.00, 'Movie', 'valid', 'Main Auditorium', 'Member'),
           ('RV-MEMBER-VOID', 'Test Film', $1, $1::timestamp + interval '1 day', 'Main', 'details', 'PID1', 0, 8.00, 'Movie', 'cancelled', 'Main Auditorium', 'Member'),
           ('RV-FREE', 'Test Film', $1, $1::timestamp + interval '1 day', 'Main', 'details', 'PID1', 0, NULL, 'Movie', 'valid', 'Main Auditorium', 'Member')`,
    [`${date} 19:30:00`]);
  const { rows } = await client.query(`SELECT "Ticket Type", "Gross", "Sold" FROM bdor_for_date($1) ORDER BY "Ticket Type", "Gross"`, [date]);
  const member = rows.filter(r => r['Ticket Type'] === 'Member').map(r => [Number(r.Gross), r.Sold]);
  assert.deepEqual(member.sort(), [[0, 0], [0, 0], [8, 1]].sort(), 'valid member = reported value and sold; cancelled and no-value = 0');
  await client.query(`DELETE FROM "QRCodeProduct" WHERE "QRCode" LIKE 'RV-MEMBER%' OR "QRCode" = 'RV-FREE'`);
  assert.deepEqual(await reportFigures(date), paidOnly, 'paid tickets unchanged');
});
