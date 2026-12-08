import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, sesHandlers, resetV2Handlers } from './helpers/testServer.mjs';
import { addMonths } from '../src/utils/memberships.mjs';

// ---- MEMBER RESERVATIONS: staff and the member reserve ahead; the door checks them in ----

let ctx, emails;
const call = (method, path, body, token = ctx.clientToken) => ctx.request(method, path, { token, body });
const CHI_NOW = `(NOW() AT TIME ZONE 'America/Chicago')`;
// The email body is quoted-printable: undo its soft line breaks and =3D.
const unwrap = (raw) => raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');

before(async () => {
  ctx = await startTestServer({ clientConfig: {
    MEMBERSHIPS_ENABLED: 'true', MEMBER_REPORT_VALUE: '7.50', SENDER_EMAIL: 'tickets@example.com',
    STATIC_WEBSITE_URL: 'https://venue.example.com'
  } });
});
after(async () => { await stopTestServer(ctx); });

let soonShowing, nextWeek, smallShowing, pastPaid, jazz;
beforeEach(async () => {
  resetV2Handlers();
  emails = [];
  sesHandlers.sendRawEmail = async (params) => { emails.push(unwrap(params.RawMessage.Data.toString())); return { MessageId: 'm' }; };
  for (const t of ['PassUse', 'MemberPass', 'MembershipPlan', 'CheckInLog', 'Showing', 'Event', 'QRCodeProduct']) await ctx.pgClient.query(`DELETE FROM "${t}"`);
  const ev = async (kind, title) => (await ctx.pgClient.query(
    `INSERT INTO "Event" ("Kind", "Title", "EventType", "Distributor", "Status") VALUES ($1, $2, $3, 'Janus', 'active') RETURNING "ID"`,
    [kind, title, kind === 'movie' ? 'Movie' : 'Live'])).rows[0].ID;
  const show = async (eventId, offset, capacity = null) => (await ctx.pgClient.query(
    `INSERT INTO "Showing" ("EventID", "StartsAt", "Venue", "Label", "Capacity") VALUES ($1, date_trunc('minute', ${CHI_NOW} + $2::interval), 'Main', $3, $4) RETURNING "ID"`,
    [eventId, offset, `Show ${offset}`, capacity])).rows[0].ID;
  const film = await ev('movie', 'Stalker');
  soonShowing = await show(film, '1 hour', 10);
  nextWeek = await show(film, '6 days');
  smallShowing = await show(film, '3 days', 1);
  pastPaid = await show(film, '45 days');
  jazz = await show(await ev('event', 'Jazz Night'), '2 days');
});

async function makePass(over = {}, planOver = {}) {
  const plan = (await call('POST', '/api/memberships/plans', { name: 'Movie Club', covers: 'movie', allowanceCount: 4, allowancePeriod: 'month', guestsAllowed: true, ...planOver })).json.plan;
  const today = (await ctx.pgClient.query(`SELECT ${CHI_NOW}::date::text AS d`)).rows[0].d;
  const r = await call('POST', '/api/memberships/passes', { planId: plan.id, holderName: 'Ada Lovelace', holderEmail: 'ada@example.com', startsOn: today, paidThrough: addMonths(today, 1), ...over });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.pass;
}
const reserve = (passId, showingId, guest = false, token) => call('POST', `/api/memberships/passes/${passId}/reservations`, { showingId, guest }, token);
const scan = (qrCode, extra = {}) => call('POST', '/api/checkin', { qrCode, ...extra });
const ticketsOn = async (showingId) => (await ctx.pgClient.query(`SELECT * FROM "QRCodeProduct" WHERE "ShowingID" = $1 ORDER BY "ID"`, [showingId])).rows;

test('staff reserve a seat with a guest: unchecked $0 tickets hold the seats, admissions are spent, and a confirmation goes out', async () => {
  const pass = await makePass();
  const list = await call('GET', `/api/memberships/passes/${pass.id}/reservable`);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const ids = list.json.showings.map((s) => s.id);
  assert.ok(ids.includes(nextWeek) && ids.includes(soonShowing));
  assert.ok(!ids.includes(pastPaid), 'nothing past the paid-through date');
  assert.match(list.json.showings.find((s) => s.id === jazz).blocked, /covers movies only/);

  const r = await reserve(pass.id, nextWeek, true);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.emailed, r.json.guest, r.json.remaining], [true, true, 2]);
  const tickets = await ticketsOn(nextWeek);
  assert.deepEqual(tickets.map((t) => [t.ProductSeatCode, t.CheckedIn, t.Status, Number(t.ReportedValue)]),
    [['Member', false, 'valid', 7.5], ['Member guest', false, 'valid', 7.5]]);
  const uses = (await ctx.pgClient.query(`SELECT "Reserved" FROM "PassUse"`)).rows;
  assert.deepEqual(uses.map((u) => u.Reserved), [true, true]);

  assert.equal(emails.length, 1);
  assert.match(emails[0], /Subject: Reserved: Stalker at Test Venue/);
  assert.match(emails[0], /for you and a guest/);
  assert.match(emails[0], /Reserve another show: https:\/\/venue\.example\.com\/member-reserve\.html\?client=TESTCLIENT123&pass=\d+&t=[A-Za-z0-9_-]+/);

  const again = await reserve(pass.id, nextWeek);
  assert.equal(again.status, 409);
  assert.match(again.json.error, /Already reserved/);
  const shown = (await call('GET', `/api/memberships/passes/${pass.id}`)).json.pass;
  assert.deepEqual(shown.uses.map((u) => [u.reserved, u.checkedIn]), [[true, false], [true, false]]);
});

test('reserving refuses: past the paid period, a sold-out showing, no admissions left, no guest on the plan', async () => {
  const pass = await makePass({}, { allowanceCount: 2, guestsAllowed: false });
  assert.match((await reserve(pass.id, pastPaid)).json.error, /only upcoming showings through/);
  assert.match((await reserve(pass.id, nextWeek, true)).json.error, /doesn't include a guest/);
  assert.equal((await reserve(pass.id, smallShowing)).status, 200);
  const other = await makePass({ holderName: 'Grace Hopper', holderEmail: 'grace@example.com' });
  const full = await reserve(other.id, smallShowing);
  assert.deepEqual([full.status, full.json.reason], [409, 'sold_out']);
  assert.equal((await reserve(pass.id, nextWeek)).status, 200);
  const none = await reserve(pass.id, soonShowing);
  assert.deepEqual([none.status, none.json.reason], [409, 'no_admissions_left']);
  const unpaid = await makePass({ holderName: 'Owes Money', status: 'past_due', startsOn: '2026-01-01', paidThrough: '2026-01-31' });
  assert.equal((await call('GET', `/api/memberships/passes/${unpaid.id}/reservable`)).json.problem.reason !== undefined, true);
});

test('at the door, scanning the pass checks the reservation in and spends nothing more', async () => {
  const pass = await makePass();
  assert.equal((await reserve(pass.id, soonShowing, true)).status, 200);
  const first = await scan(pass.qrCode);
  assert.equal(first.json.returnStatus, 'needs_member_admit');
  const shown = first.json.showings.find((s) => s.id === soonShowing);
  assert.deepEqual([shown.reservedMember, shown.reservedGuest, shown.admittedAt], [true, true, null]);
  assert.equal(first.json.member.remaining, 2);

  // The member alone first: their reserved ticket is checked in; the guest's waits.
  const member = await scan(pass.qrCode, { memberAdmit: { showingId: soonShowing, guest: false } });
  assert.equal(member.json.returnStatus, 'successful_member_checkin', JSON.stringify(member.json));
  assert.equal(member.json.fromReservation, true);
  assert.equal(member.json.member.remaining, 2, 'nothing more spent');
  // The reserved guest can still come in on a later scan.
  const guest = await scan(pass.qrCode, { memberAdmit: { showingId: soonShowing, guest: true } });
  assert.equal(guest.json.returnStatus, 'successful_member_checkin', JSON.stringify(guest.json));
  const tickets = await ticketsOn(soonShowing);
  assert.deepEqual(tickets.map((t) => t.CheckedIn), [true, true]);
  assert.equal((await ctx.pgClient.query('SELECT COUNT(*)::int AS n FROM "PassUse"')).rows[0].n, 2);
  assert.equal((await scan(pass.qrCode, { memberAdmit: { showingId: soonShowing } })).json.returnStatus, 'member_already_admitted');
});

test('a reservation for the member alone; the guest bought at the door uses one more admission', async () => {
  const pass = await makePass();
  await reserve(pass.id, soonShowing);
  const r = await scan(pass.qrCode, { memberAdmit: { showingId: soonShowing, guest: true } });
  assert.equal(r.json.returnStatus, 'successful_member_checkin', JSON.stringify(r.json));
  assert.equal(r.json.member.remaining, 2);
  assert.deepEqual((await ticketsOn(soonShowing)).map((t) => [t.ProductSeatCode, t.CheckedIn]), [['Member', true], ['Member guest', true]]);
});

test('reservations are final: staff can\'t undo one, the main login can (the seat and admission come back)', async () => {
  const pass = await makePass();
  await reserve(pass.id, nextWeek);
  const use = (await call('GET', `/api/memberships/passes/${pass.id}`)).json.pass.uses[0];
  const manager = await ctx.insertUser({ username: 'manager', permissions: { view: true, edit: true, checkIn: true } });
  const refused = await call('POST', `/api/memberships/uses/${use.id}/void`, undefined, manager.token);
  assert.equal(refused.status, 403);
  assert.equal((await call('POST', `/api/memberships/uses/${use.id}/void`)).status, 200);
  assert.equal((await ticketsOn(nextWeek))[0].Status, 'cancelled');
  assert.equal((await call('GET', `/api/memberships/passes/${pass.id}`)).json.pass.thisPeriod.remaining, 4);
});

test('the member\'s own link: the pass email carries it; only the signed link opens the page; reserving there emails a confirmation', async () => {
  const pass = await makePass();
  const link = /Reserve a seat ahead \(for shows that may sell out\): https:\/\/venue\.example\.com\/member-reserve\.html\?client=(\w+)&pass=(\d+)&t=([A-Za-z0-9_-]+)/;
  // Build the link the same way the pass email does.
  const { reserveLink } = await import('../src/utils/member-pass-delivery.mjs');
  const config = (await ctx.pgClient.query(`SELECT "configuration" FROM "Client" LIMIT 1`)).rows[0].configuration;
  const url = reserveLink(typeof config === 'string' ? JSON.parse(config) : config, ctx.clientId, pass.id);
  const m = link.exec(`Reserve a seat ahead (for shows that may sell out): ${url}`);
  assert.ok(m, url);
  const [, client, passId, t] = m;

  const bad = await ctx.request('GET', `/api/public/member-reserve?client=${client}&pass=${passId}&t=${t.slice(0, -2)}xx`);
  assert.equal(bad.status, 404);
  const otherPass = await ctx.request('GET', `/api/public/member-reserve?client=${client}&pass=${Number(passId) + 1}&t=${t}`);
  assert.equal(otherPass.status, 404, 'a token only opens its own pass');

  const page = await ctx.request('GET', `/api/public/member-reserve?client=${client}&pass=${passId}&t=${t}`);
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.equal(page.json.member.firstName, 'Ada');
  assert.equal(page.json.member.guestsAllowed, true);
  assert.equal(page.json.member.name, undefined, 'only the first name goes to the public page');
  const row = page.json.showings.find((s) => s.id === nextWeek);
  assert.deepEqual([row.reserved, row.soldOut, row.remaining], [false, false, 4]);

  const made = await ctx.request('POST', '/api/public/member-reserve', { body: { client, pass: passId, t, showingId: nextWeek, guest: true } });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.emailed, true);
  assert.match(emails.at(-1), /Your seats are reserved: Stalker/);
  const use = (await ctx.pgClient.query(`SELECT "UserType" FROM "PassUse" LIMIT 1`)).rows[0];
  assert.equal(use.UserType, 'member');
  const after = await ctx.request('GET', `/api/public/member-reserve?client=${client}&pass=${passId}&t=${t}`);
  assert.deepEqual(after.json.showings.find((s) => s.id === nextWeek).reserved, true);
});

test('the pass email links the reservation page', async () => {
  const pass = await makePass();
  const { passEmail, reserveLink } = await import('../src/utils/member-pass-delivery.mjs');
  const url = reserveLink({ JWT_SECRET: 'k', STATIC_WEBSITE_URL: 'https://venue.example.com' }, 'TESTCLIENT123', pass.id);
  const { text } = passEmail({ HolderName: 'Ada Lovelace', Source: 'manual', PaidThrough: '2026-12-31' }, { Name: 'Movie Club', Covers: 'movie', AllowanceCount: 4, AllowancePeriod: 'month', GuestsAllowed: true }, 'Test Venue', null, url);
  assert.match(text, /Reserve a seat ahead \(for shows that may sell out\): https:\/\/venue\.example\.com\/member-reserve\.html\?client=TESTCLIENT123&pass=\d+&t=/);
  assert.equal(reserveLink({ JWT_SECRET: 'k' }, 'TESTCLIENT123', pass.id), null, 'no web address, no link');
});

test('periods: each showing carries its period dates, admissions left and the daily limit, as reserving checks them', async () => {
  const { periodEnd, periodRule } = await import('../src/utils/memberships.mjs');
  assert.equal(periodEnd('2026-06-19', 'month', '2026-12-10', '2027-06-18'), '2026-12-18');
  assert.equal(periodEnd('2026-06-19', 'month', '2026-12-20', '2027-06-18'), '2027-01-18');
  assert.equal(periodEnd('2026-01-31', 'month', '2026-02-28', null), '2026-03-30');
  assert.equal(periodEnd('2026-12-06', 'week', '2026-12-19', null), '2026-12-19');
  assert.equal(periodEnd('2026-12-06', 'term', '2027-03-01', '2027-06-01'), '2027-06-01');
  assert.equal(periodRule({ AllowancePeriod: 'month' }, '2026-06-19'), 'counted from the 19th of each month');
  assert.equal(periodRule({ AllowancePeriod: 'month' }, '2026-06-01'), 'counted from the 1st of each month');

  const pass = await makePass({}, { dailyCap: 1 });
  // A second showing the same day as soonShowing.
  const filmId = (await ctx.pgClient.query(`SELECT "EventID" FROM "Showing" WHERE "ID" = $1`, [soonShowing])).rows[0].EventID;
  const sameDay = (await ctx.pgClient.query(
    `INSERT INTO "Showing" ("EventID", "StartsAt", "Venue", "Label") SELECT "EventID", "StartsAt" + interval '1 minute', 'Main', 'Late show' FROM "Showing" WHERE "ID" = $1 RETURNING "ID"`, [soonShowing])).rows[0].ID;
  assert.ok(filmId);
  assert.equal((await reserve(pass.id, soonShowing)).status, 200);
  const list = (await call('GET', `/api/memberships/passes/${pass.id}/reservable`)).json;
  const row = list.showings.find((s) => s.id === sameDay);
  assert.deepEqual([row.dailyFull, row.remaining], [true, 3]);
  assert.ok(row.periodStart && row.periodEnd && row.periodEnd > row.periodStart);
  assert.equal(list.member.dailyCap, 1);
  assert.match(list.member.periodRule, /^counted from the \d+(st|nd|rd|th) of each month$/);
  const refused = await reserve(pass.id, sameDay);
  assert.deepEqual([refused.status, refused.json.reason], [409, 'daily_cap'], 'the page and the server agree');
});
