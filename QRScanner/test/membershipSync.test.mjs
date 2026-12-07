import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, squareHandlers, resetSquareHandlers } from './helpers/testServer.mjs';
import { passFromSubscription } from '../src/utils/membership-sync.mjs';

// ---- MEMBERSHIP SQUARE SYNC: passes follow Square subscriptions ----

let ctx;
const call = (method, path, body) => ctx.request(method, path, { token: ctx.clientToken, body });
const ok = (body) => ({ ok: true, status: 200, json: async () => body });

before(async () => {
  ctx = await startTestServer({ clientConfig: { MEMBERSHIPS_ENABLED: 'true', SQUARE_ACCESS_TOKEN: 'sq-token' } });
});
after(async () => { await stopTestServer(ctx); });

let subs, invoices, planId;
beforeEach(async () => {
  resetSquareHandlers();
  for (const t of ['PassUse', 'MemberPass', 'MembershipPlan']) await ctx.pgClient.query(`DELETE FROM "${t}"`);
  subs = [];
  invoices = {};
  squareHandlers.listSubscriptionPlans = async () => ok({ objects: [
    { type: 'SUBSCRIPTION_PLAN', id: 'SQ_PLAN_CLUB', subscription_plan_data: { name: 'Movie Club' } },
    { type: 'SUBSCRIPTION_PLAN_VARIATION', id: 'SQ_VAR_MONTHLY', subscription_plan_variation_data: { name: 'Monthly', subscription_plan_id: 'SQ_PLAN_CLUB', phases: [{ cadence: 'MONTHLY' }] } },
    { type: 'SUBSCRIPTION_PLAN_VARIATION', id: 'SQ_VAR_YEARLY', subscription_plan_variation_data: { name: 'Yearly', subscription_plan_id: 'SQ_PLAN_CLUB', phases: [{ cadence: 'ANNUAL' }] } },
    { type: 'SUBSCRIPTION_PLAN', id: 'SQ_PLAN_COFFEE', subscription_plan_data: { name: 'Coffee club' } },
    { type: 'SUBSCRIPTION_PLAN_VARIATION', id: 'SQ_VAR_COFFEE', subscription_plan_variation_data: { name: 'Monthly', subscription_plan_id: 'SQ_PLAN_COFFEE', phases: [{ cadence: 'MONTHLY' }] } }
  ] });
  squareHandlers.searchSubscriptions = async () => ok({ subscriptions: subs });
  squareHandlers.getInvoice = async (id) => (invoices[id] ? ok({ invoice: { id, status: invoices[id] } }) : { ok: false, status: 404, json: async () => ({}) });
  squareHandlers.getCustomer = async (id) => ok({ customer: { id, given_name: 'Ada', family_name: 'Lovelace', email_address: 'ada@example.com', phone_number: '+1 785-555-0142' } });
  const made = await call('POST', '/api/memberships/plans', { name: 'Movie Club', covers: 'movie', allowanceCount: 2, allowancePeriod: 'month', squarePlanId: 'SQ_PLAN_CLUB' });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  planId = made.json.plan.id;
});

const sync = async () => { const r = await call('POST', '/api/memberships/sync'); if (r.status === 500) throw new Error(JSON.stringify(r.json)); return r; };
const passes = async () => (await ctx.pgClient.query(`SELECT *, "StartsOn"::text AS "StartsOn", "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" ORDER BY "ID"`)).rows;

test('the paid-through rule: only a paid invoice moves it forward; statuses map from Square', () => {
  const sub = { status: 'ACTIVE', start_date: '2026-12-01', charged_through_date: '2027-01-01' };
  assert.deepEqual(passFromSubscription(sub, 'PAID', null), { status: 'active', startsOn: '2026-12-01', paidThrough: '2026-12-31' });
  assert.deepEqual(passFromSubscription(sub, 'UNPAID', null), { status: 'past_due', startsOn: '2026-12-01', paidThrough: '2026-11-30' }, 'first invoice unpaid: not working yet');
  const renewal = { ...sub, charged_through_date: '2027-02-01' };
  assert.equal(passFromSubscription(renewal, 'UNPAID', { PaidThrough: '2026-12-31' }).paidThrough, '2026-12-31', 'declined renewal keeps the old date');
  assert.equal(passFromSubscription(renewal, 'PAID', { PaidThrough: '2026-12-31' }).paidThrough, '2027-01-31');
  assert.equal(passFromSubscription({ ...sub, status: 'CANCELED' }, null, { PaidThrough: '2026-12-31' }).status, 'cancelled');
  assert.equal(passFromSubscription({ ...sub, status: 'PAUSED' }, null, null).status, 'paused');
  assert.equal(passFromSubscription({ ...sub, status: 'DEACTIVATED' }, null, null).status, 'ended');
});

test('Square plans are listed for linking (variations under their plan)', async () => {
  const { json } = await call('GET', '/api/memberships/square-plans');
  assert.deepEqual(json.plans.map((p) => [p.id, p.variations.map((v) => v.cadence)]), [['SQ_PLAN_COFFEE', ['MONTHLY']], ['SQ_PLAN_CLUB', ['MONTHLY', 'ANNUAL']]]);
});

test('sync makes one pass per subscription on a linked plan, from the Square customer; other plans are ignored', async () => {
  subs = [
    { id: 'SUB_1', status: 'ACTIVE', plan_variation_id: 'SQ_VAR_MONTHLY', customer_id: 'CUST_1', start_date: '2026-12-01', charged_through_date: '2027-01-01', invoice_ids: ['INV_1'] },
    { id: 'SUB_COFFEE', status: 'ACTIVE', plan_variation_id: 'SQ_VAR_COFFEE', customer_id: 'CUST_2', start_date: '2026-12-01', charged_through_date: '2027-01-01' }
  ];
  invoices.INV_1 = 'PAID';
  const { status, json } = await sync();
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual([json.created, json.updated, json.ignored], [1, 0, 1]);
  const [p] = await passes();
  assert.deepEqual([p.PlanID, p.HolderName, p.HolderEmail, p.HolderPhone, p.Status, p.StartsOn, p.PaidThrough, p.Source, p.SquareSubscriptionID],
    [planId, 'Ada Lovelace', 'ada@example.com', '+17855550142', 'active', '2026-12-01', '2026-12-31', 'square', 'SUB_1']);
  assert.match(p.QRCode, /^MP-/);
  assert.equal((await sync()).json.unchanged, 1, 'running again changes nothing');
});

test('renewals, a declined card, cancelling and pausing in Square all reach the pass', async () => {
  subs = [{ id: 'SUB_1', status: 'ACTIVE', plan_variation_id: 'SQ_VAR_MONTHLY', customer_id: 'CUST_1', start_date: '2026-12-01', charged_through_date: '2027-01-01', invoice_ids: ['INV_1'] }];
  invoices.INV_1 = 'PAID';
  await sync();
  subs[0] = { ...subs[0], charged_through_date: '2027-02-01', invoice_ids: ['INV_2', 'INV_1'] };
  invoices.INV_2 = 'UNPAID';
  await sync();
  let [p] = await passes();
  assert.deepEqual([p.Status, p.PaidThrough], ['past_due', '2026-12-31'], 'declined renewal: overdue, not extended');
  invoices.INV_2 = 'PAID';
  await sync();
  [p] = await passes();
  assert.deepEqual([p.Status, p.PaidThrough], ['active', '2027-01-31'], 'paid: extended');
  // Cancelling in Square: still ACTIVE until the paid period ends, with a canceled_date.
  subs[0] = { ...subs[0], canceled_date: '2027-02-01' };
  await sync();
  [p] = await passes();
  assert.deepEqual([p.Status, p.PaidThrough], ['cancelled', '2027-01-31'], 'cancelled now, works to the paid-through date');
  assert.ok(p.CancelledAt);
  subs[0] = { ...subs[0], canceled_date: undefined };
  await sync();
  [p] = await passes();
  assert.deepEqual([p.Status, p.CancelledAt], ['active', null], 'cancel undone in Square');
  subs[0] = { ...subs[0], status: 'CANCELED', canceled_date: '2027-02-01' };
  await sync();
  [p] = await passes();
  assert.equal(p.Status, 'cancelled');
  assert.ok(p.CancelledAt);
  subs[0] = { ...subs[0], status: 'PAUSED' };
  await sync();
  assert.equal((await passes())[0].Status, 'paused');
});

test('a Square-billed pass: staff can edit who it belongs to, not its status or dates', async () => {
  subs = [{ id: 'SUB_1', status: 'ACTIVE', plan_variation_id: 'SQ_VAR_MONTHLY', customer_id: 'CUST_1', start_date: '2026-12-01', charged_through_date: '2027-01-01', invoice_ids: ['INV_1'] }];
  invoices.INV_1 = 'PAID';
  await sync();
  const [p] = await passes();
  assert.equal((await call('PUT', `/api/memberships/passes/${p.ID}`, { status: 'ended' })).status, 409);
  assert.equal((await call('PUT', `/api/memberships/passes/${p.ID}`, { paidThrough: '2027-06-30' })).status, 409);
  const same = await call('PUT', `/api/memberships/passes/${p.ID}`, { holderName: 'Ada King', status: 'active', startsOn: '2026-12-01', paidThrough: '2026-12-31' });
  assert.equal(same.status, 200, 'unchanged values are fine (the page sends the whole form)');
  await sync();
  assert.equal((await passes())[0].HolderName, 'Ada King', 'the sync keeps staff edits to the holder');
});

test('sync needs memberships on; Square errors come back as a plain message', async () => {
  squareHandlers.searchSubscriptions = async () => ({ ok: false, status: 500, json: async () => ({ errors: [{ detail: 'down' }] }) });
  const failed = await sync();
  assert.equal(failed.status, 502);
  assert.match(failed.json.error, /Could not read subscriptions/);
  await ctx.pgClient.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"MEMBERSHIPS_ENABLED":"false"}')::json`);
  try {
    assert.equal((await sync()).status, 409);
  } finally {
    await ctx.pgClient.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"MEMBERSHIPS_ENABLED":"true"}')::json`);
  }
});
