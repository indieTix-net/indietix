import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { setupTestDatabase, teardownTestDatabase } from 'test-db-harness';
import { createDatabaseObjects, insertClientRecord } from '../src/index.js';

const { Client } = pg;
const DB_NAME = 'client_record_test';

let dbConfig, containerName, client;

before(async () => {
  ({ dbConfig, containerName } = await setupTestDatabase({ dbName: DB_NAME }));
  await createDatabaseObjects(dbConfig, DB_NAME, 1, 'Test Theatre', 'TT');
  client = new Client(dbConfig);
  await client.connect();
});

after(async () => {
  await client.end();
  await teardownTestDatabase(containerName);
});

function clientData(overrides = {}) {
  return {
    username: 'CLIENTA',
    clientSecret: 'client-secret',
    contactName: 'Test Contact',
    clientEmail: 'contact@example.com',
    square_access_token: 'square-token',
    square_signature_key: 'square-sig-key',
    sender_email: 'noreply@example.com',
    theater_id: '000000',
    theater_name: 'Test Theatre',
    film_code_prefix: 'TT',
    s3_bucket_prefix: 'indietix-',
    ...overrides
  };
}

async function configFor(clientId) {
  const result = await client.query('SELECT configuration FROM "Client" WHERE "clientID" = $1', [clientId]);
  const config = result.rows[0].configuration;
  return typeof config === 'string' ? JSON.parse(config) : config;
}

test('insertClientRecord: webhook URL and location ID passed at onboarding land in the config', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({
    username: 'CLIENTWITHSQUARE',
    square_webhook_url: 'https://example.execute-api.us-west-1.amazonaws.com/webhook/square',
    square_location_id: 'LOC123'
  }));
  const config = await configFor('CLIENTWITHSQUARE');
  assert.equal(config.SQUARE_WEBHOOK_URL, 'https://example.execute-api.us-west-1.amazonaws.com/webhook/square');
  assert.equal(config.SQUARE_LOCATION_ID, 'LOC123');
  assert.equal(config.SQUARE_SIGNATURE_KEY, 'square-sig-key');
});

test('insertClientRecord: webhook URL and location ID stay blank when not passed', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTWITHOUTSQUARE' }));
  const config = await configFor('CLIENTWITHOUTSQUARE');
  assert.equal(config.SQUARE_WEBHOOK_URL, '');
  assert.equal(config.SQUARE_LOCATION_ID, '');
});

test('insertClientRecord: settings fill in user-definable keys and skip everything else', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({
    username: 'CLIENTWITHSETTINGS',
    settings: {
      OMDB_API_KEY: 'omdb-key',
      GOOGLE_SERVICE_ACCOUNT_KEY: { type: 'service_account', client_email: 'svc@example.com' },
      CINEMA_CALENDAR_ID: 'cinema@group.calendar.google.com',
      FTP1_HOST: 'ftp.example.com',
      JWT_SECRET: 'attacker-chosen',
      NOT_A_REAL_KEY: 'x'
    }
  }));
  const config = await configFor('CLIENTWITHSETTINGS');
  assert.equal(config.OMDB_API_KEY, 'omdb-key');
  assert.deepEqual(config.GOOGLE_SERVICE_ACCOUNT_KEY, { type: 'service_account', client_email: 'svc@example.com' });
  assert.equal(config.CINEMA_CALENDAR_ID, 'cinema@group.calendar.google.com');
  assert.equal(config.FTP1_HOST, 'ftp.example.com');
  assert.notEqual(config.JWT_SECRET, 'attacker-chosen');
  assert.equal(config.NOT_A_REAL_KEY, undefined);
});

test('insertClientRecord: explicit Square values win over the same keys in settings', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({
    username: 'CLIENTSQUAREWINS',
    square_webhook_url: 'https://explicit.example.com/webhook/square',
    settings: { SQUARE_SIGNATURE_KEY: 'from-settings', SQUARE_WEBHOOK_URL: 'https://settings.example.com', SQUARE_LOCATION_ID: 'LOCFROMSETTINGS' }
  }));
  const config = await configFor('CLIENTSQUAREWINS');
  assert.equal(config.SQUARE_SIGNATURE_KEY, 'square-sig-key');
  assert.equal(config.SQUARE_WEBHOOK_URL, 'https://explicit.example.com/webhook/square');
  // No explicit location was passed, so the settings file's value is used.
  assert.equal(config.SQUARE_LOCATION_ID, 'LOCFROMSETTINGS');
});

// Hosted signup (QRScanner) creates Connect Square venues with square_oauth.
test('insertClientRecord: square_oauth puts the venue in Connect Square (OAuth) mode', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({
    username: 'CLIENTOAUTH',
    square_oauth: { merchant_id: 'CLIENTOAUTH', expires_at: '2026-12-02T12:00:00Z' }
  }));
  const config = await configFor('CLIENTOAUTH');
  assert.equal(config.SQUARE_AUTH_MODE, 'oauth');
  assert.equal(config.SQUARE_MERCHANT_ID, 'CLIENTOAUTH');
  assert.equal(config.SQUARE_TOKEN_EXPIRES_AT, '2026-12-02T12:00:00Z');
  assert.equal(config.SIGNUP_SOURCE, 'hosted');
  assert.equal(config.SQUARE_ACCESS_TOKEN, 'square-token');
});

test('insertClientRecord: without square_oauth the venue stays on a personal token', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTPERSONAL' }));
  const config = await configFor('CLIENTPERSONAL');
  assert.equal(config.SQUARE_AUTH_MODE, undefined);
  assert.equal(config.SIGNUP_SOURCE, undefined);
});

// ---- ?client= webhook URL venues (2026-11-19) ----
// bootstrap.sh add-client sends square_merchant_id + env_type "prod" when it
// just made the venue's webhook subscription, so getSquareOrders can check a
// ?client= webhook against the right Square account from day one.

test('insertClientRecord: square_merchant_id and env_type from a managed webhook land in the config', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({
    username: 'indietixurl',
    square_webhook_url: 'https://example.execute-api.us-west-1.amazonaws.com/webhook/square?client=indietixurl',
    square_merchant_id: 'MLKWY4Z0MMWA5',
    env_type: 'prod'
  }));
  const config = await configFor('indietixurl');
  assert.equal(config.SQUARE_MERCHANT_ID, 'MLKWY4Z0MMWA5');
  assert.equal(config.ENV_TYPE, 'prod');
  assert.equal(config.SQUARE_WEBHOOK_URL, 'https://example.execute-api.us-west-1.amazonaws.com/webhook/square?client=indietixurl');
  assert.equal(config.SQUARE_AUTH_MODE, undefined, 'still a personal-token venue, not OAuth');
});

test('insertClientRecord: without them, no SQUARE_MERCHANT_ID is set', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTDEFAULTENV' }));
  const config = await configFor('CLIENTDEFAULTENV');
  assert.equal(config.SQUARE_MERCHANT_ID, undefined);
});

// Security review 2026-12, finding 11: signatures are checked from day one
// whenever there's a key and webhook URL to check against.
test('insertClientRecord: ENV_TYPE is "prod" with a signature key and webhook URL, "dev" without either', async () => {
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTCANVERIFY', square_webhook_url: 'https://hooks.example.com/webhook/square' }));
  assert.equal((await configFor('CLIENTCANVERIFY')).ENV_TYPE, 'prod');
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTNOURL' }));
  assert.equal((await configFor('CLIENTNOURL')).ENV_TYPE, 'dev', 'no webhook URL yet: checking would refuse every order');
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTNOKEY', square_signature_key: '', square_webhook_url: 'https://hooks.example.com/webhook/square' }));
  assert.equal((await configFor('CLIENTNOKEY')).ENV_TYPE, 'dev');
  await insertClientRecord(dbConfig, DB_NAME, clientData({ username: 'CLIENTEXPLICIT', env_type: 'dev', square_webhook_url: 'https://hooks.example.com/webhook/square' }));
  assert.equal((await configFor('CLIENTEXPLICIT')).ENV_TYPE, 'dev', 'an explicit env_type wins');
});
