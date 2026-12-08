import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer } from './helpers/testServer.mjs';
import { periodStart, addMonths, passProblem } from '../src/utils/memberships.mjs';

// ---- MEMBERSHIPS: plans, passes, admissions at the door ----

let ctx;
const call = (method, path, body, token = ctx.clientToken) => ctx.request(method, path, { token, body });
const CHI_NOW = `(NOW() AT TIME ZONE 'America/Chicago')`;

before(async () => {
  ctx = await startTestServer({ clientConfig: { MEMBERSHIPS_ENABLED: 'true', MEMBER_REPORT_VALUE: '7.50', MEMBER_GRACE_DAYS: '3' } });
});
after(async () => { await stopTestServer(ctx); });

let movieShowing, laterShowing, eventShowing, noPassShowing;
beforeEach(async () => {
  for (const t of ['PassUse', 'MemberPass', 'MembershipPlan', 'CheckInLog', 'Showing', 'Event', 'QRCodeProduct']) await ctx.pgClient.query(`DELETE FROM "${t}"`);
  const ev = async (kind, title, extra = '') => (await ctx.pgClient.query(
    `INSERT INTO "Event" ("Kind", "Title", "EventType", "Distributor", "Status"${extra ? ', "PassesAllowed", "MemberReportValue"' : ''})
     VALUES ($1, $2, $3, 'Janus', 'active'${extra}) RETURNING "ID"`, [kind, title, kind === 'movie' ? 'Movie' : 'Live'])).rows[0].ID;
  const show = async (eventId, offset, venue = 'Main Auditorium', capacity = null) => (await ctx.pgClient.query(
    `INSERT INTO "Showing" ("EventID", "StartsAt", "Venue", "Label", "Capacity") VALUES ($1, date_trunc('minute', ${CHI_NOW} + $2::interval), $3, $4, $5) RETURNING "ID"`,
    [eventId, offset, venue, `Show ${offset}`, capacity])).rows[0].ID;
  const film = await ev('movie', 'Stalker');
  movieShowing = await show(film, '1 hour', 'Main Auditorium', 2);
  laterShowing = await show(film, '30 hours');
  eventShowing = await show(await ev('event', 'Jazz Night'), '2 hours', 'Spacement');
  noPassShowing = await show(await ev('movie', 'Premiere', ', false, 12.00'), '90 minutes');
});

async function makePlan(over = {}) {
  const { status, json } = await call('POST', '/api/memberships/plans', { name: 'Movie Club', covers: 'movie', allowanceCount: 2, allowancePeriod: 'month', guestsAllowed: true, ...over });
  assert.equal(status, 200, JSON.stringify(json));
  return json.plan;
}
async function makePass(planId, over = {}) {
  const today = (await ctx.pgClient.query(`SELECT ${CHI_NOW}::date::text AS d`)).rows[0].d;
  const { status, json } = await call('POST', '/api/memberships/passes', { planId, holderName: 'Ada Lovelace', holderEmail: 'ada@example.com', holderPhone: '(785) 555-0142', startsOn: today, paidThrough: addMonths(today, 1), ...over });
  assert.equal(status, 200, JSON.stringify(json));
  return json.pass;
}
const scan = (qrCode, extra = {}, token) => call('POST', '/api/checkin', { qrCode, ...extra }, token);

// ---- date rules ----

test('periods count from the start date; months clamp to the month end', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(periodStart('2026-01-15', 'month', '2026-02-14'), '2026-01-15');
  assert.equal(periodStart('2026-01-15', 'month', '2026-02-15'), '2026-02-15');
  assert.equal(periodStart('2026-01-31', 'month', '2026-03-30'), '2026-02-28');
  assert.equal(periodStart('2026-01-31', 'month', '2026-03-31'), '2026-03-31');
  assert.equal(periodStart('2026-12-06', 'week', '2026-12-19'), '2026-12-13');
  assert.equal(periodStart('2026-12-06', 'year', '2027-12-05'), '2026-12-06');
  assert.equal(periodStart('2026-12-06', 'term', '2027-05-01'), '2026-12-06');
  assert.equal(periodStart('2026-12-06', 'day', '2026-12-09'), '2026-12-09');
});

test('a pass works from its start through paid-through; past due adds the grace days; paused and ended never work', () => {
  const p = { StartsOn: '2026-12-01', PaidThrough: '2026-12-31', Status: 'active' };
  assert.equal(passProblem(p, '2026-12-31', 3), null);
  assert.equal(passProblem(p, '2027-01-01', 3).reason, 'expired');
  assert.equal(passProblem(p, '2026-11-30', 3).reason, 'not_started');
  assert.equal(passProblem({ ...p, Status: 'past_due' }, '2027-01-03', 3), null);
  assert.equal(passProblem({ ...p, Status: 'past_due' }, '2027-01-04', 3).reason, 'expired');
  assert.equal(passProblem({ ...p, Status: 'cancelled' }, '2026-12-31', 3), null, 'a cancelled pass runs to what was paid');
  assert.equal(passProblem({ ...p, Status: 'paused' }, '2026-12-10', 3).reason, 'paused');
  assert.equal(passProblem({ ...p, Status: 'ended' }, '2026-12-10', 3).reason, 'ended');
});

// ---- plans and passes ----

test('plans and passes: create, list, look up; bad input is refused plainly', async () => {
  const plan = await makePlan();
  assert.equal(plan.allowanceText, '2 admissions per month');
  assert.equal((await call('POST', '/api/memberships/plans', { name: 'x', allowanceCount: 0, allowancePeriod: 'month' })).status, 400);
  assert.equal((await call('POST', '/api/memberships/plans', { name: 'x', allowanceCount: 2, allowancePeriod: 'fortnight' })).status, 400);
  const pass = await makePass(plan.id);
  assert.match(pass.qrCode, /^MP-[A-Za-z0-9_-]{20,}$/);
  assert.equal(pass.holderPhone, '+17855550142');
  assert.equal(pass.thisPeriod.remaining, 2);
  const list = await call('GET', '/api/memberships/passes?search=lovelace');
  assert.equal(list.json.total, 1);
  assert.equal((await call('POST', '/api/memberships/passes', { planId: plan.id, holderName: 'X', holderPhone: 'abc', startsOn: '2026-12-01', paidThrough: '2026-12-31' })).status, 400);
  assert.equal((await call('POST', '/api/memberships/passes', { planId: plan.id, holderName: 'X', startsOn: '2026-12-31', paidThrough: '2026-12-01' })).status, 400);
  const qr = await call('GET', `/api/memberships/passes/${pass.id}/qr`);
  assert.match(qr.json.dataUrl, /^data:image\/png;base64,/);
});

test('memberships pages need edit permission, and never serve a login with a data filter', async () => {
  const door = await ctx.insertUser({ username: 'door-only', permissions: { view: false, edit: false, checkIn: true } });
  assert.equal((await call('GET', '/api/memberships/plans', undefined, door.token)).status, 403);
  const filtered = await ctx.insertUser({ username: 'promoter', dataFilter: { datafilters: [{ eventContains: 'jazz' }] } });
  assert.equal((await call('GET', '/api/memberships/plans', undefined, filtered.token)).status, 403);
  const pass = await makePass((await makePlan()).id);
  assert.equal((await scan(pass.qrCode, {}, filtered.token)).json.returnStatus, 'failed_no_QRCode');
});

// ---- at the door ----

test('first scan spends nothing: the member, what\'s left, and the showings near now (blocked ones say why)', async () => {
  const pass = await makePass((await makePlan()).id);
  const { json } = await scan(pass.qrCode);
  assert.equal(json.returnStatus, 'needs_member_admit');
  assert.equal(json.member.name, 'Ada Lovelace');
  assert.equal(json.member.remaining, 2);
  assert.equal(json.member.guestsAllowed, true);
  const byId = Object.fromEntries(json.showings.map((s) => [s.id, s]));
  assert.equal(byId[movieShowing].blocked, null);
  assert.equal(byId[movieShowing].seatsLeft, 2);
  assert.match(byId[eventShowing].blocked, /covers movies only/);
  assert.match(byId[noPassShowing].blocked, /doesn't take member passes/);
  assert.equal(byId[laterShowing], undefined, 'a show tomorrow is not offered');
  assert.equal((await ctx.pgClient.query('SELECT COUNT(*)::int AS n FROM "PassUse"')).rows[0].n, 0);
});

test('admit with a guest: two checked-in $0 tickets carrying the report value; a rescan spends nothing', async () => {
  const pass = await makePass((await makePlan()).id);
  const { json } = await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing, guest: true } });
  assert.equal(json.returnStatus, 'successful_member_checkin', JSON.stringify(json));
  assert.equal(json.admitted, 2);
  assert.equal(json.member.remaining, 0);
  const tickets = (await ctx.pgClient.query(`SELECT * FROM "QRCodeProduct" WHERE "ShowingID" = $1 ORDER BY "ID"`, [movieShowing])).rows;
  assert.deepEqual(tickets.map((t) => [t.ProductSeatCode, Number(t.ProductPrice), Number(t.ReportedValue), t.CheckedIn, t.Status, t.ProductType, t.ProductName, t.Distributor]),
    [['Member', 0, 7.5, true, 'valid', 'Movie', 'Stalker', 'Janus'], ['Member guest', 0, 7.5, true, 'valid', 'Movie', 'Stalker', 'Janus']]);
  assert.equal((await ctx.pgClient.query(`SELECT COUNT(*)::int AS n FROM "CheckInLog" WHERE "Result" = 'successful_member_checkin'`)).rows[0].n, 2);

  const again = await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing } });
  assert.equal(again.json.returnStatus, 'member_already_admitted');
  assert.equal((await ctx.pgClient.query('SELECT COUNT(*)::int AS n FROM "PassUse"')).rows[0].n, 2);
  const late = await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing, guest: true } });
  assert.match(late.json.message, /same scan/);

  const full = await scan(pass.qrCode);
  assert.equal(full.json.member.remaining, 0);
  assert.equal(full.json.showings.find((s) => s.id === movieShowing).seatsLeft, 0, 'member tickets count against the showing\'s seats');
});

test('allowance: no admissions left, only one left for a member + guest, and the daily cap', async () => {
  const plan = await makePlan({ allowanceCount: 1, dailyCap: null });
  const pass = await makePass(plan.id);
  const two = await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing, guest: true } });
  assert.match(two.json.message, /Only 1 admission left/);
  assert.equal((await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing } })).json.returnStatus, 'successful_member_checkin');
  const none = await scan(pass.qrCode, { memberAdmit: { showingId: noPassShowing } });
  assert.equal(none.json.returnStatus, 'failed_member_pass');

  const capped = await makePass((await makePlan({ name: 'Daily', allowanceCount: 10, dailyCap: 1, covers: 'both' })).id, { holderName: 'Grace Hopper' });
  assert.equal((await scan(capped.qrCode, { memberAdmit: { showingId: movieShowing } })).json.returnStatus, 'successful_member_checkin');
  // Another show the same day (a fixed offset can cross midnight late in the evening).
  const sameDay = (await ctx.pgClient.query(
    `INSERT INTO "Showing" ("EventID", "StartsAt", "Venue", "Label")
     SELECT (SELECT "EventID" FROM "Showing" WHERE "ID" = $2), "StartsAt" + interval '1 minute', 'Spacement', 'Same day' FROM "Showing" WHERE "ID" = $1 RETURNING "ID"`,
    [movieShowing, eventShowing])).rows[0].ID;
  const second = await scan(capped.qrCode, { memberAdmit: { showingId: sameDay } });
  assert.equal(second.json.reason, 'daily_cap');
});

test('a blocked showing, a guest on a no-guest plan, and an expired or paused pass are refused', async () => {
  const plan = await makePlan({ guestsAllowed: false });
  const pass = await makePass(plan.id);
  assert.equal((await scan(pass.qrCode, { memberAdmit: { showingId: eventShowing } })).json.reason, 'not_covered');
  assert.equal((await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing, guest: true } })).json.reason, 'no_guest');
  await call('PUT', `/api/memberships/passes/${pass.id}`, { status: 'paused' });
  assert.equal((await scan(pass.qrCode)).json.reason, 'paused');
  await call('PUT', `/api/memberships/passes/${pass.id}`, { status: 'active', startsOn: '2026-01-01', paidThrough: '2026-01-31' });
  const expired = await scan(pass.qrCode);
  assert.equal(expired.json.returnStatus, 'failed_member_pass');
  assert.equal(expired.json.reason, 'expired');
});

test('undoing an admission gives it back and cancels its ticket', async () => {
  const pass = await makePass((await makePlan()).id);
  await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing } });
  const detail = (await call('GET', `/api/memberships/passes/${pass.id}`)).json.pass;
  assert.equal(detail.thisPeriod.remaining, 1);
  assert.equal((await call('POST', `/api/memberships/uses/${detail.uses[0].id}/void`)).status, 200);
  const after = (await call('GET', `/api/memberships/passes/${pass.id}`)).json.pass;
  assert.equal(after.thisPeriod.remaining, 2);
  assert.equal((await ctx.pgClient.query(`SELECT "Status" FROM "QRCodeProduct" WHERE "ID" = $1`, [detail.uses[0].ticketId])).rows[0].Status, 'cancelled');
  assert.equal((await call('POST', `/api/memberships/uses/${detail.uses[0].id}/void`)).status, 404, 'only once');
});

test('per-event pass settings: switch passes off and set a report value that beats the venue default', async () => {
  const eventId = (await ctx.pgClient.query(`SELECT "EventID" FROM "Showing" WHERE "ID" = $1`, [movieShowing])).rows[0].EventID;
  assert.equal((await call('PUT', `/api/events/${eventId}/member-settings`, { passesAllowed: true, memberReportValue: '9' })).status, 200);
  assert.equal((await call('PUT', `/api/events/${eventId}/member-settings`, { passesAllowed: true, memberReportValue: 'nine' })).status, 400);
  const pass = await makePass((await makePlan()).id);
  await scan(pass.qrCode, { memberAdmit: { showingId: movieShowing } });
  assert.equal(Number((await ctx.pgClient.query(`SELECT "ReportedValue" FROM "QRCodeProduct" WHERE "ShowingID" = $1`, [movieShowing])).rows[0].ReportedValue), 9);
  await call('PUT', `/api/events/${eventId}/member-settings`, { passesAllowed: false, memberReportValue: '' });
  const pass2 = await makePass((await makePlan({ name: 'Second' })).id, { holderName: 'Alan Turing' });
  assert.equal((await scan(pass2.qrCode, { memberAdmit: { showingId: movieShowing } })).json.reason, 'not_covered');
});

test('memberships turned off: passes are refused at the door', async () => {
  const pass = await makePass((await makePlan()).id);
  await ctx.pgClient.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"MEMBERSHIPS_ENABLED":"false"}')::json`);
  try {
    const { json } = await scan(pass.qrCode);
    assert.equal(json.returnStatus, 'failed_member_pass');
    assert.match(json.message, /turned off/);
  } finally {
    await ctx.pgClient.query(`UPDATE "Client" SET configuration = (configuration::jsonb || '{"MEMBERSHIPS_ENABLED":"true"}')::json`);
  }
});
