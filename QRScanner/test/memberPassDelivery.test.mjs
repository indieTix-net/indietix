import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import {
  startTestServer, stopTestServer, s3Handlers, sesHandlers, smsHandlers, squareHandlers,
  resetV2Handlers, resetSmsHandlers, resetSquareHandlers
} from './helpers/testServer.mjs';

// ---- MEMBER PASS DELIVERY: the pass PDF by email, and by text with consent ----

let ctx, planId, emails, texts, stored;
const call = (method, path, body) => ctx.request(method, path, { token: ctx.clientToken, body });
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const PHONE = '+17855550142';

async function blankTemplate(width, height) {
  const doc = await PDFDocument.create();
  doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

before(async () => {
  ctx = await startTestServer({ clientConfig: {
    MEMBERSHIPS_ENABLED: 'true', SQUARE_ACCESS_TOKEN: 'sq-token', SENDER_EMAIL: 'tickets@example.com',
    SEND_SMS: 'true', SMS_ORIGINATION_NUMBER: '+15559998888',
    STATIC_WEBSITE_URL: 'https://venue.example.com'
  } });
});
after(async () => { await stopTestServer(ctx); });

beforeEach(async () => {
  resetV2Handlers();
  resetSmsHandlers();
  resetSquareHandlers();
  for (const t of ['PassUse', 'MemberPass', 'MembershipPlan', 'SmsConsent', 'Customer']) await ctx.pgClient.query(`DELETE FROM "${t}"`);
  emails = []; texts = []; stored = [];
  const horizontal = await blankTemplate(1800, 600);
  const vertical = await blankTemplate(600, 1800);
  s3Handlers.getObject = async ({ Key }) => {
    if (Key === 'ticket_horizontal.pdf') return { Body: horizontal };
    if (Key === 'ticket_vertical.pdf') return { Body: vertical };
    throw new Error(`unexpected S3 key ${Key}`);
  };
  s3Handlers.putObject = async (params) => { stored.push(params.Key); return { ETag: '"x"' }; };
  sesHandlers.sendRawEmail = async (params) => { emails.push(params.RawMessage.Data.toString()); return { MessageId: 'm' }; };
  smsHandlers.sendTextMessage = async (input) => { texts.push(input); return { MessageId: 's' }; };
  const made = await call('POST', '/api/memberships/plans', { name: 'Movie Club', covers: 'movie', allowanceCount: 2, allowancePeriod: 'month', guestsAllowed: true, squarePlanId: 'SQ_PLAN_CLUB' });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  planId = made.json.plan.id;
});

const addMember = async (fields) => {
  const r = await call('POST', '/api/memberships/passes', { planId, holderName: 'Ada Lovelace', startsOn: '2026-12-01', paidThrough: '2026-12-31', ...fields });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.pass;
};
const consent = async (phone) => {
  const c = await ctx.pgClient.query(`INSERT INTO "Customer" ("PhoneNumber") VALUES ($1) RETURNING "ID"`, [phone]);
  await ctx.pgClient.query(`INSERT INTO "SmsConsent" ("CustomerID", "PhoneNumber", "Status", "OptInMethod", "ConsentText") VALUES ($1, $2, 'active', 'web_initial', 'I agree')`, [c.rows[0].ID, phone]);
};
// The email body is quoted-printable: undo its soft line breaks and =3D.
const unwrap = (raw) => raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
const passRow = async (id) => (await ctx.pgClient.query(`SELECT * FROM "MemberPass" WHERE "ID" = $1`, [id])).rows[0];

test('Send pass: the PDF by email, and a link to the text version by text when the phone agreed to texts', async () => {
  await consent(PHONE);
  const pass = await addMember({ holderEmail: 'ada@example.com', holderPhone: '785-555-0142' });
  const r = await call('POST', `/api/memberships/passes/${pass.id}/send`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.emailed, r.json.texted, r.json.via], [true, true, 'email+text']);

  assert.equal(emails.length, 1);
  assert.match(emails[0], /To: ada@example\.com/);
  assert.match(emails[0], /Subject: Your Test Venue member pass/);
  assert.match(emails[0], /Member-Pass\.pdf/);
  assert.match(emails[0], /Movies, 2 admissions per month, guest allowed with you/);
  assert.doesNotMatch(unwrap(emails[0]), /Prefer text/, 'no text offer when the pass was texted');

  assert.deepEqual(stored, [`tickets-out/QR-Ticket-${pass.qrCode}-sms.pdf`], 'the text version is stored where texted tickets are');
  assert.equal(texts.length, 1);
  assert.equal(texts[0].DestinationPhoneNumber, PHONE);
  assert.match(texts[0].MessageBody, /Your Test Venue member pass \(Movie Club\): https:\/\/\S+QR-Ticket-MP-/);

  const row = await passRow(pass.id);
  assert.ok(row.PassSentAt);
  assert.equal(row.PassSentVia, 'email+text');
  const shown = await call('GET', `/api/memberships/passes/${pass.id}`);
  assert.equal(shown.json.pass.passSentVia, 'email+text');
});

test('no text consent: email only; phone only with no consent is refused with the reason', async () => {
  const both = await addMember({ holderEmail: 'ada@example.com', holderPhone: '785-555-0142' });
  const r = await call('POST', `/api/memberships/passes/${both.id}/send`);
  assert.deepEqual([r.status, r.json.via, r.json.textReason], [200, 'email', 'no_consent']);
  assert.equal(texts.length, 0);

  const phoneOnly = await addMember({ holderName: 'Grace Hopper', holderPhone: '785-555-0143' });
  const refused = await call('POST', `/api/memberships/passes/${phoneOnly.id}/send`);
  assert.equal(refused.status, 502);
  assert.match(refused.json.error, /hasn't agreed to texts/);
  assert.equal((await passRow(phoneOnly.id)).PassSentAt, null);

  const nothing = await addMember({ holderName: 'No Contact' });
  assert.equal((await call('POST', `/api/memberships/passes/${nothing.id}/send`)).status, 409);
});

test('a failed email is reported and not marked sent; an ended membership is refused', async () => {
  sesHandlers.sendRawEmail = async () => { throw new Error('SES down'); };
  const pass = await addMember({ holderEmail: 'ada@example.com' });
  const r = await call('POST', `/api/memberships/passes/${pass.id}/send`);
  assert.equal(r.status, 502);
  assert.match(r.json.error, /email couldn't be sent/);
  assert.equal((await passRow(pass.id)).PassSentAt, null);

  await ctx.pgClient.query(`UPDATE "MemberPass" SET "Status" = 'ended' WHERE "ID" = $1`, [pass.id]);
  assert.equal((await call('POST', `/api/memberships/passes/${pass.id}/send`)).status, 409);
});

test('a new Square member gets the pass after the sync, once; failing sends stop after 3 tries', async () => {
  squareHandlers.listSubscriptionPlans = async () => ok({ objects: [
    { type: 'SUBSCRIPTION_PLAN', id: 'SQ_PLAN_CLUB', subscription_plan_data: { name: 'Movie Club' } },
    { type: 'SUBSCRIPTION_PLAN_VARIATION', id: 'SQ_VAR', subscription_plan_variation_data: { name: 'Monthly', subscription_plan_id: 'SQ_PLAN_CLUB', phases: [{ cadence: 'MONTHLY' }] } }
  ] });
  squareHandlers.searchSubscriptions = async () => ok({ subscriptions: [
    { id: 'SUB_1', status: 'ACTIVE', plan_variation_id: 'SQ_VAR', customer_id: 'CUST_1', start_date: '2026-12-07', charged_through_date: '2027-01-07', invoice_ids: ['INV_1'] }
  ] });
  squareHandlers.getInvoice = async (id) => ok({ invoice: { id, status: 'PAID' } });
  squareHandlers.getCustomer = async (id) => ok({ customer: { id, given_name: 'Ada', family_name: 'Lovelace', email_address: 'ada@example.com' } });

  const first = await call('POST', '/api/memberships/sync');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual([first.json.created, first.json.passes.sent], [1, 1]);
  assert.equal(emails.length, 1);
  assert.match(emails[0], /renews through Square/);

  const again = await call('POST', '/api/memberships/sync');
  assert.equal(again.json.passes.sent, 0);
  assert.equal(emails.length, 1, 'sent once');

  // A pass whose sends keep failing is tried 3 times, then left for staff.
  sesHandlers.sendRawEmail = async () => { throw new Error('SES down'); };
  await ctx.pgClient.query(`UPDATE "MemberPass" SET "PassSentAt" = NULL, "PassSentVia" = NULL, "PassSendTries" = 0`);
  for (let i = 0; i < 4; i++) await call('POST', '/api/memberships/sync');
  const [row] = (await ctx.pgClient.query(`SELECT * FROM "MemberPass"`)).rows;
  assert.deepEqual([row.PassSendTries, row.PassSentAt], [3, null]);
});

test('"Prefer text?": the email links the opt-in page; agreeing there texts the pass, first phone only', async () => {
  const pass = await addMember({ holderEmail: 'ada@example.com' });
  const r = await call('POST', `/api/memberships/passes/${pass.id}/send`);
  assert.equal(r.json.via, 'email');
  const m = /Prefer text\? Get your pass on your phone instead: https:\/\/venue\.example\.com\/opt-in\/([A-Za-z0-9_-]+)\?client=([A-Za-z0-9]+)/.exec(unwrap(emails[0]));
  assert.ok(m, 'the email has the opt-in link');
  const [, token, client] = m;
  assert.equal((await passRow(pass.id)).OptInToken, token);

  // Resending keeps the same link.
  await call('POST', `/api/memberships/passes/${pass.id}/send`);
  assert.match(unwrap(emails[1]), new RegExp(`/opt-in/${token}\\?`));

  const info = await ctx.request('GET', `/api/public/opt-in?token=${token}&client=${client}`);
  assert.equal(info.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.consentState, 'new');
  assert.deepEqual(info.json.tickets, [{ name: 'Member pass: Movie Club', dateLabel: '' }]);

  const agreed = await ctx.request('POST', '/api/public/opt-in', { body: { token, clientId: client, phone: '785-555-0142', consentText: 'I agree' } });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.json));
  assert.equal(agreed.json.ticketsSent, 1);
  assert.equal(texts.length, 1);
  assert.equal(texts[0].DestinationPhoneNumber, PHONE);
  assert.match(texts[0].MessageBody, /member pass \(Movie Club\)/);
  const consentRows = (await ctx.pgClient.query(`SELECT * FROM "SmsConsent" WHERE "PhoneNumber" = $1`, [PHONE])).rows;
  assert.deepEqual(consentRows.map((c) => [c.Status, c.OptInMethod]), [['active', 'web_initial']]);
  const row = await passRow(pass.id);
  assert.deepEqual([row.HolderPhone, row.PassSentVia, row.OptInClaimedByPhone], [PHONE, 'email+text', PHONE]);
  assert.ok(row.CustomerID);

  const other = await ctx.request('POST', '/api/public/opt-in', { body: { token, clientId: client, phone: '785-555-0199', consentText: 'I agree' } });
  assert.equal(other.status, 409);
  assert.equal(texts.length, 1);

  // Coming back to the link with consent on file texts it again.
  const back = await ctx.request('GET', `/api/public/opt-in?token=${token}&client=${client}`);
  assert.equal(back.json.consentState, 'active');
  assert.equal(texts.length, 2);
});

test('no "Prefer text?" when texting is off for the venue', async () => {
  await ctx.pgClient.query(`UPDATE "Client" SET "configuration" = jsonb_set("configuration"::jsonb, '{SEND_SMS}', '"false"')::json`);
  try {
    const pass = await addMember({ holderEmail: 'ada@example.com' });
    await call('POST', `/api/memberships/passes/${pass.id}/send`);
    assert.doesNotMatch(unwrap(emails[0]), /Prefer text/);
    assert.equal((await passRow(pass.id)).OptInToken, null);
  } finally {
    await ctx.pgClient.query(`UPDATE "Client" SET "configuration" = jsonb_set("configuration"::jsonb, '{SEND_SMS}', '"true"')::json`);
  }
});

test('the automatic send skips cancelled and paused memberships; staff can still send them', async () => {
  squareHandlers.listSubscriptionPlans = async () => ok({ objects: [
    { type: 'SUBSCRIPTION_PLAN', id: 'SQ_PLAN_CLUB', subscription_plan_data: { name: 'Movie Club' } },
    { type: 'SUBSCRIPTION_PLAN_VARIATION', id: 'SQ_VAR', subscription_plan_variation_data: { name: 'Monthly', subscription_plan_id: 'SQ_PLAN_CLUB', phases: [{ cadence: 'MONTHLY' }] } }
  ] });
  squareHandlers.searchSubscriptions = async () => ok({ subscriptions: [] });
  for (const [i, status] of ['cancelled', 'paused'].entries()) {
    await ctx.pgClient.query(
      `INSERT INTO "MemberPass" ("PlanID", "HolderName", "HolderEmail", "QRCode", "Status", "StartsOn", "PaidThrough", "Source", "SquareSubscriptionID")
       VALUES ($1, 'Ada Lovelace', 'ada@example.com', $2, $3, '2026-12-01', '2027-01-06', 'square', $4)`,
      [planId, `MP-SKIP${i}`, status, `SUB_SKIP${i}`]);
  }
  const r = await call('POST', '/api/memberships/sync');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.passes.sent, 0);
  assert.equal(emails.length, 0);
  const { rows } = await ctx.pgClient.query(`SELECT "ID", "PassSendTries" FROM "MemberPass" ORDER BY "ID"`);
  assert.deepEqual(rows.map((p) => p.PassSendTries), [0, 0]);
  const manual = await call('POST', `/api/memberships/passes/${rows[0].ID}/send`);
  assert.equal(manual.json.via, 'email');
});
