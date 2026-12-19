import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, sesHandlers } from './helpers/testServer.mjs';

let ctx;

before(async () => {
  ctx = await startTestServer({ clientConfig: { WEB_HEADER_COMPANY: 'Liberty Hall' } });
});
after(async () => { await stopTestServer(ctx); });

beforeEach(async () => {
  await ctx.pgClient.query(`DELETE FROM "MarketingEmailContact"`);
});

// ---- POST /api/public/email-signup ----

// Signing up only emails a confirmation link; the address is added (or
// re-activated) when that link is opened (security review 2026-12, finding 8).
function decodeQuotedPrintable(str) {
  return str.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}
async function signUp(email) {
  const sent = [];
  sesHandlers.sendRawEmail = async (params) => { sent.push(decodeQuotedPrintable(params.RawMessage.Data.toString('utf8'))); return { MessageId: 'mock-id' }; };
  const res = await ctx.request('POST', '/api/public/email-signup', { body: { client: ctx.clientId, email } });
  const match = sent[0] && sent[0].match(/confirm=([^&\s]+)/);
  return { ...res, sent, token: match ? decodeURIComponent(match[1]) : null };
}
const confirm = (token) => ctx.request('POST', '/api/public/email-signup/confirm', { body: { client: ctx.clientId, token } });
const contact = async (email) => (await ctx.pgClient.query(`SELECT * FROM "MarketingEmailContact" WHERE "Email" = $1`, [email])).rows;

test('POST /api/public/email-signup: a new email gets a confirmation link and is added only once it is opened', async () => {
  const { status, json, sent, token } = await signUp('New.Fan@Example.com');
  assert.equal(status, 200);
  assert.equal(json.success, true);
  assert.equal(json.confirmationSent, true);
  assert.equal(json.venueName, 'Liberty Hall');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^To: new\.fan@example\.com/m);
  assert.ok(token);
  assert.equal((await contact('new.fan@example.com')).length, 0, 'not added before confirming');

  const confirmed = await confirm(token);
  assert.equal(confirmed.status, 200);
  const rows = await contact('new.fan@example.com');
  assert.equal(rows.length, 1, 'email normalized to lowercase/trimmed');
  assert.equal(rows[0].Status, 'active');
  assert.equal((await confirm(token)).status, 200, 'opening the link again is harmless');
  assert.equal((await contact('new.fan@example.com')).length, 1);
});

test('POST /api/public/email-signup: an address already on the list gets no email and the same answer', async () => {
  await ctx.pgClient.query(`INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken") VALUES ('again@example.com', 'active', 'tok-again')`);
  const { status, json, sent } = await signUp('again@example.com');
  assert.equal(status, 200);
  assert.equal(json.confirmationSent, true);
  assert.equal(sent.length, 0);
});

test('POST /api/public/email-signup: someone who unsubscribed is not put back until they confirm', async () => {
  await ctx.pgClient.query(`INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken") VALUES ('returning@example.com', 'unsubscribed', 'tok-returning')`);
  const { token } = await signUp('returning@example.com');
  assert.equal((await contact('returning@example.com'))[0].Status, 'unsubscribed');
  await confirm(token);
  const row = (await contact('returning@example.com'))[0];
  assert.equal(row.Status, 'active');
  assert.equal(row.UnsubscribeToken, 'tok-returning', 'resubscribe reuses the existing row/token');
});

test('POST /api/public/email-signup/confirm: a garbage or altered token is refused', async () => {
  assert.equal((await confirm('not-a-token')).status, 400);
  const { token } = await signUp('altered@example.com');
  const raw = Buffer.from(token, 'base64url'); raw[raw.length - 1] ^= 1;
  assert.equal((await confirm(raw.toString('base64url'))).status, 400);
  assert.equal((await contact('altered@example.com')).length, 0);
});

test('POST /api/public/email-signup: an invalid email is rejected with 400', async () => {
  const { status, json } = await ctx.request('POST', '/api/public/email-signup', { body: { client: ctx.clientId, email: 'not-an-email' } });
  assert.equal(status, 400);
  assert.equal(json.success, false);
});

test('POST /api/public/email-signup: a malformed client id is rejected before any DB connection', async () => {
  const { status } = await ctx.request('POST', '/api/public/email-signup', { body: { client: 'bad client!', email: 'x@example.com' } });
  assert.equal(status, 400);
});

test('POST /api/public/email-signup: an unknown client fails cleanly (bad DB credentials -> 500, not a crash)', async () => {
  const { status } = await ctx.request('POST', '/api/public/email-signup', { body: { client: 'NOSUCHCLIENT999', email: 'x@example.com' } });
  assert.equal(status, 500);
});

// ---- GET /api/public/email-unsubscribe ----

test('GET /api/public/email-unsubscribe: a valid token unsubscribes the contact', async () => {
  await ctx.pgClient.query(`INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken") VALUES ('unsub1@example.com', 'active', 'tok-unsub1')`);
  const { status, json } = await ctx.request('GET', `/api/public/email-unsubscribe?token=tok-unsub1&client=${ctx.clientId}`);
  assert.equal(status, 200);
  assert.equal(json.success, true);
  const row = await ctx.pgClient.query(`SELECT "Status" FROM "MarketingEmailContact" WHERE "Email" = 'unsub1@example.com'`);
  assert.equal(row.rows[0].Status, 'unsubscribed');
});

test('GET /api/public/email-unsubscribe: re-clicking the same link is idempotent (CAN-SPAM one-click semantics)', async () => {
  await ctx.pgClient.query(`INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken") VALUES ('unsub2@example.com', 'active', 'tok-unsub2')`);
  const first = await ctx.request('GET', `/api/public/email-unsubscribe?token=tok-unsub2&client=${ctx.clientId}`);
  assert.equal(first.status, 200);
  const second = await ctx.request('GET', `/api/public/email-unsubscribe?token=tok-unsub2&client=${ctx.clientId}`);
  assert.equal(second.status, 200);
});

test('GET /api/public/email-unsubscribe: an unknown token returns 404', async () => {
  const { status, json } = await ctx.request('GET', `/api/public/email-unsubscribe?token=nosuchtoken&client=${ctx.clientId}`);
  assert.equal(status, 404);
  assert.equal(json.success, false);
});

test('GET /api/public/email-unsubscribe: a malformed token is rejected with 400', async () => {
  const { status } = await ctx.request('GET', `/api/public/email-unsubscribe?token=${encodeURIComponent('bad token!')}&client=${ctx.clientId}`);
  assert.equal(status, 400);
});

test('GET /api/public/email-unsubscribe: a malformed client id is rejected with 400', async () => {
  const { status } = await ctx.request('GET', '/api/public/email-unsubscribe?token=tok-x&client=not-alphanumeric!');
  assert.equal(status, 400);
});
