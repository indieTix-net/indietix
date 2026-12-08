// ---- MEMBERSHIPS ----
// Member passes: a venue sells plans (what a pass covers, N admissions per
// period, optional guest and daily cap), each member carries one QR pass,
// and every admission at the door becomes a PassUse row plus a real $0
// "Member" ticket on that showing. The ticket makes capacity, check-in,
// Today's Dashboard and the box office reports count the admission; its
// ReportedValue is what the distributor reports show instead of $0.
//
// Rules (memberships plan, decided 2026-12-06):
// - Periods count from the pass's StartsOn (a month from the 15th runs to
//   the 14th). "term" = one allowance for the whole pass. No carryover.
// - An admission counts in the period its SHOWING falls in.
// - One member admission per showing: a second scan for the same showing
//   says "already admitted" and spends nothing (re-entry, double scans).
// - A guest (when the plan allows) uses one of the member's admissions and
//   comes in on the member's own scan, one guest per showing.
// - DailyCap limits the member's own admissions per show date.
// - A pass works from StartsOn through PaidThrough; past_due adds the grace
//   period (GraceUntil, else PaidThrough + MEMBER_GRACE_DAYS); cancelled runs
//   to PaidThrough; paused and ended don't work.
// - Showings a pass can use: within CHECKIN hours of now, not cancelled,
//   event not a draft, event allows passes, kind matches the plan.
// All dates here are venue wall-clock 'YYYY-MM-DD' / 'YYYY-MM-DDTHH:MM:SS'.

import crypto from 'node:crypto';

export class MembershipError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

export const PERIODS = ['day', 'week', 'month', 'year', 'term'];
export const COVERS = ['movie', 'event', 'both'];
export const PASS_STATUSES = ['active', 'past_due', 'paused', 'cancelled', 'ended'];
const DOOR_WINDOW_HOURS = 4;
const NOT_SOLD = ['refunded', 'cancelled', 'canceled', 'transferred', 'deleted'];
const MEMBERSHIP_LOCK = 7102;

// ---- dates ----
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s) => typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const fmt = (d) => d.toISOString().slice(0, 10);
export function addDays(s, n) { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); }
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);

// s + n months, clamped to the month's last day (Jan 31 + 1 = Feb 28/29).
export function addMonths(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const total = (y * 12 + (m - 1)) + n;
  const ny = Math.floor(total / 12), nm = total % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return fmt(new Date(Date.UTC(ny, nm, Math.min(d, last))));
}

// First day of the allowance period that `onDate` falls in.
export function periodStart(startsOn, period, onDate) {
  if (period === 'day') return onDate;
  if (period === 'term' || onDate < startsOn) return startsOn;
  if (period === 'week') return addDays(startsOn, Math.floor(daysBetween(startsOn, onDate) / 7) * 7);
  const step = period === 'year' ? 12 : 1;
  const [y1, m1] = startsOn.split('-').map(Number);
  const [y2, m2] = onDate.split('-').map(Number);
  let k = Math.floor(((y2 * 12 + m2) - (y1 * 12 + m1)) / step);
  while (k > 0 && addMonths(startsOn, k * step) > onDate) k--;
  while (addMonths(startsOn, (k + 1) * step) <= onDate) k++;
  return addMonths(startsOn, k * step);
}

const PERIOD_WORDS = { day: 'day', week: 'week', month: 'month', year: 'year', term: 'membership' };
export function allowanceText(plan) {
  const n = plan.AllowanceCount;
  return `${n} admission${n === 1 ? '' : 's'} per ${PERIOD_WORDS[plan.AllowancePeriod] || plan.AllowancePeriod}`;
}

const dateWords = (s) => toDate(s).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

// Last day the pass works (null = not working at all, for paused/ended).
export function lastValidDay(pass, graceDays) {
  if (pass.Status === 'paused' || pass.Status === 'ended') return null;
  const paid = String(pass.PaidThrough).slice(0, 10);
  if (pass.Status === 'past_due') {
    return pass.GraceUntil ? String(pass.GraceUntil).slice(0, 10) : addDays(paid, Math.max(0, graceDays));
  }
  return paid;
}

// null when the pass works on `today`, else { reason, message }.
export function passProblem(pass, today, graceDays) {
  const startsOn = String(pass.StartsOn).slice(0, 10);
  if (pass.Status === 'paused') return { reason: 'paused', message: 'This membership is paused' };
  if (pass.Status === 'ended') return { reason: 'ended', message: 'This membership has ended' };
  if (today < startsOn) return { reason: 'not_started', message: `This membership starts ${dateWords(startsOn)}` };
  const last = lastValidDay(pass, graceDays);
  if (today > last) {
    return { reason: 'expired', message: pass.Status === 'past_due' ? `Payment overdue: this membership stopped working after ${dateWords(last)}` : `This membership ran out ${dateWords(last)}` };
  }
  return null;
}

export function parseGraceDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 60 ? n : 3;
}

export function parseReportValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n < 100000 ? Math.round(n * 100) / 100 : null;
}

// ---- plans ----
function intOrNull(v, field, { min = 1 } = {}) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > 100000) throw new MembershipError(400, `${field} must be a whole number of at least ${min}`);
  return n;
}

export function validatePlan(body = {}) {
  const name = String(body.name || '').trim();
  if (!name || name.length > 100) throw new MembershipError(400, 'A plan needs a name (up to 100 characters)');
  const covers = body.covers || 'both';
  if (!COVERS.includes(covers)) throw new MembershipError(400, 'Covers must be movie, event or both');
  const period = body.allowancePeriod;
  if (!PERIODS.includes(period)) throw new MembershipError(400, 'Allowance period must be day, week, month, year or term');
  const count = intOrNull(body.allowanceCount, 'Admissions');
  if (count === null) throw new MembershipError(400, 'Admissions per period is required');
  return {
    name, covers, period, count,
    description: body.description ? String(body.description).slice(0, 2000) : null,
    dailyCap: intOrNull(body.dailyCap, 'Daily limit'),
    guestsAllowed: body.guestsAllowed === true,
    termMonths: intOrNull(body.termMonths, 'Term (months)'),
    active: body.active !== false,
    squarePlanId: squarePlanIdOrNull(body.squarePlanId)
  };
}

// The Square subscription plan (catalog SUBSCRIPTION_PLAN id) that bills
// this IndieTix plan; every billing option (variation) under it counts.
function squarePlanIdOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new MembershipError(400, 'That Square subscription plan id doesn\'t look right');
  return value;
}

const planOut = (p) => ({
  id: p.ID, name: p.Name, description: p.Description || '', covers: p.Covers,
  allowanceCount: p.AllowanceCount, allowancePeriod: p.AllowancePeriod, allowanceText: allowanceText(p),
  dailyCap: p.DailyCap, guestsAllowed: p.GuestsAllowed, termMonths: p.TermMonths, active: p.Active,
  squarePlanId: p.SquarePlanID || null, passCount: p.PassCount === undefined ? undefined : Number(p.PassCount)
});

export async function listPlans(pool) {
  const r = await pool.query(`
    SELECT p.*, (SELECT COUNT(*) FROM "MemberPass" m WHERE m."PlanID" = p."ID") AS "PassCount"
      FROM "MembershipPlan" p ORDER BY p."Active" DESC, p."Name", p."ID"`);
  return r.rows.map(planOut);
}

export async function createPlan(pool, body) {
  const v = validatePlan(body);
  const r = await pool.query(
    `INSERT INTO "MembershipPlan" ("Name", "Description", "Covers", "AllowanceCount", "AllowancePeriod", "DailyCap", "GuestsAllowed", "TermMonths", "Active", "SquarePlanID")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [v.name, v.description, v.covers, v.count, v.period, v.dailyCap, v.guestsAllowed, v.termMonths, v.active, v.squarePlanId]);
  return planOut(r.rows[0]);
}

// A change applies to every pass on the plan from the next scan; admissions
// already used stay used.
export async function updatePlan(pool, planId, body) {
  const v = validatePlan(body);
  const r = await pool.query(
    `UPDATE "MembershipPlan" SET "Name" = $2, "Description" = $3, "Covers" = $4, "AllowanceCount" = $5, "AllowancePeriod" = $6,
            "DailyCap" = $7, "GuestsAllowed" = $8, "TermMonths" = $9, "Active" = $10, "SquarePlanID" = $11, "UpdatedAt" = CURRENT_TIMESTAMP
      WHERE "ID" = $1 RETURNING *`,
    [planId, v.name, v.description, v.covers, v.count, v.period, v.dailyCap, v.guestsAllowed, v.termMonths, v.active, v.squarePlanId]);
  if (r.rows.length === 0) throw new MembershipError(404, 'Plan not found');
  return planOut(r.rows[0]);
}

// ---- passes ----
export const newPassCode = () => `MP-${crypto.randomBytes(16).toString('base64url')}`;

const passOut = (p) => ({
  id: p.ID, planId: p.PlanID, planName: p.PlanName, holderName: p.HolderName, holderEmail: p.HolderEmail || '',
  holderPhone: p.HolderPhone || '', qrCode: p.QRCode, status: p.Status, startsOn: String(p.StartsOn).slice(0, 10),
  paidThrough: String(p.PaidThrough).slice(0, 10), graceUntil: p.GraceUntil ? String(p.GraceUntil).slice(0, 10) : null,
  source: p.Source, notes: p.Notes || '', customerId: p.CustomerID, createdAt: p.CreatedAt,
  passSentAt: p.PassSentAt || null, passSentVia: p.PassSentVia || null
});

const PASS_SELECT = `SELECT m.*, m."StartsOn"::text AS "StartsOn", m."PaidThrough"::text AS "PaidThrough", m."GraceUntil"::text AS "GraceUntil", p."Name" AS "PlanName"
  FROM "MemberPass" m LEFT JOIN "MembershipPlan" p ON p."ID" = m."PlanID"`;

// deps.normalizePhone: E.164 or null (sms-utils). Invalid phone = 400.
function validatePassFields(body, deps, { partial = false } = {}) {
  const out = {};
  if (!partial || body.holderName !== undefined) {
    const name = String(body.holderName || '').trim();
    if (!name || name.length > 200) throw new MembershipError(400, 'The member\'s name is required');
    out.holderName = name;
  }
  if (!partial || body.holderEmail !== undefined) {
    const email = String(body.holderEmail || '').trim();
    if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 420)) throw new MembershipError(400, 'That email address doesn\'t look right');
    out.holderEmail = email || null;
  }
  if (!partial || body.holderPhone !== undefined) {
    const raw = String(body.holderPhone || '').trim();
    let phone = null;
    if (raw) {
      phone = deps.normalizePhone(raw);
      if (!phone) throw new MembershipError(400, 'That phone number doesn\'t look right');
    }
    out.holderPhone = phone;
  }
  for (const key of ['startsOn', 'paidThrough']) {
    if (!partial || body[key] !== undefined) {
      if (!isDate(body[key])) throw new MembershipError(400, `${key === 'startsOn' ? 'Start date' : 'Paid through'} must be a date`);
      out[key] = body[key];
    }
  }
  if (out.startsOn && out.paidThrough && out.paidThrough < out.startsOn) throw new MembershipError(400, 'Paid through can\'t be before the start date');
  if (body.status !== undefined) {
    if (!PASS_STATUSES.includes(body.status)) throw new MembershipError(400, 'Unknown membership status');
    out.status = body.status;
  }
  if (body.notes !== undefined) out.notes = body.notes ? String(body.notes).slice(0, 2000) : null;
  return out;
}

export async function customerIdForPhone(pool, phone) {
  if (!phone) return null;
  const r = await pool.query(`SELECT "ID" FROM "Customer" WHERE "PhoneNumber" = $1 LIMIT 1`, [phone]).catch(() => ({ rows: [] }));
  return r.rows[0]?.ID ?? null;
}

export async function createPass(pool, body, deps) {
  const planId = intOrNull(body.planId, 'Plan');
  if (!planId) throw new MembershipError(400, 'Choose a plan');
  const plan = await pool.query(`SELECT "ID", "Active" FROM "MembershipPlan" WHERE "ID" = $1`, [planId]);
  if (plan.rows.length === 0) throw new MembershipError(400, 'That plan doesn\'t exist');
  if (!plan.rows[0].Active) throw new MembershipError(400, 'That plan is turned off');
  const v = validatePassFields(body, deps);
  const customerId = await customerIdForPhone(pool, v.holderPhone);
  const r = await pool.query(
    `INSERT INTO "MemberPass" ("PlanID", "CustomerID", "HolderName", "HolderEmail", "HolderPhone", "QRCode", "Status", "StartsOn", "PaidThrough", "Source", "Notes", "CreatedBy")
     VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, 'manual', $9, $10) RETURNING "ID"`,
    [planId, customerId, v.holderName, v.holderEmail, v.holderPhone, newPassCode(), v.startsOn, v.paidThrough, v.notes ?? null, deps.createdBy || null]);
  return getPass(pool, r.rows[0].ID, deps);
}

export async function updatePass(pool, passId, body, deps) {
  const v = validatePassFields(body, deps, { partial: true });
  // A pass billed through Square follows Square: its status and dates come
  // from the subscription sync, so only who it belongs to and notes change here.
  const source = await pool.query(`SELECT "Source", "Status" AS "status", "StartsOn"::text AS "startsOn", "PaidThrough"::text AS "paidThrough" FROM "MemberPass" WHERE "ID" = $1`, [passId]);
  if (source.rows[0]?.Source === 'square') {
    for (const key of ['status', 'startsOn', 'paidThrough']) {
      if (v[key] !== undefined && v[key] !== source.rows[0][key]) throw new MembershipError(409, 'This membership is billed through Square: pause, cancel or change it in Square, and IndieTix follows within 15 minutes');
    }
  }
  if (body.planId !== undefined) {
    const planId = intOrNull(body.planId, 'Plan');
    const plan = await pool.query(`SELECT "ID" FROM "MembershipPlan" WHERE "ID" = $1`, [planId]);
    if (plan.rows.length === 0) throw new MembershipError(400, 'That plan doesn\'t exist');
    v.planId = planId;
  }
  const current = await pool.query(`SELECT "StartsOn"::text AS "StartsOn", "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" WHERE "ID" = $1`, [passId]);
  if (current.rows.length === 0) throw new MembershipError(404, 'Membership not found');
  const startsOn = v.startsOn || current.rows[0].StartsOn;
  const paidThrough = v.paidThrough || current.rows[0].PaidThrough;
  if (paidThrough < startsOn) throw new MembershipError(400, 'Paid through can\'t be before the start date');
  const cols = { planId: 'PlanID', holderName: 'HolderName', holderEmail: 'HolderEmail', holderPhone: 'HolderPhone', startsOn: 'StartsOn', paidThrough: 'PaidThrough', status: 'Status', notes: 'Notes' };
  const sets = [], params = [passId];
  for (const [key, col] of Object.entries(cols)) {
    if (v[key] !== undefined) { params.push(v[key]); sets.push(`"${col}" = $${params.length}`); }
  }
  if (v.holderPhone !== undefined) { params.push(await customerIdForPhone(pool, v.holderPhone)); sets.push(`"CustomerID" = $${params.length}`); }
  if (v.status === 'cancelled') sets.push(`"CancelledAt" = COALESCE("CancelledAt", CURRENT_TIMESTAMP)`);
  if (v.status && v.status !== 'past_due') sets.push(`"GraceUntil" = NULL`);
  if (sets.length) await pool.query(`UPDATE "MemberPass" SET ${sets.join(', ')}, "UpdatedAt" = CURRENT_TIMESTAMP WHERE "ID" = $1`, params);
  return getPass(pool, passId, deps);
}

export async function listPasses(pool, { search = '', planId = null, status = '', page = 1, pageSize = 50 } = {}) {
  const where = [], params = [];
  if (search) { params.push(`%${search.toLowerCase()}%`); where.push(`(lower(m."HolderName") LIKE $${params.length} OR lower(COALESCE(m."HolderEmail", '')) LIKE $${params.length} OR COALESCE(m."HolderPhone", '') LIKE $${params.length})`); }
  if (planId) { params.push(planId); where.push(`m."PlanID" = $${params.length}`); }
  if (status) { params.push(status); where.push(`m."Status" = $${params.length}`); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await pool.query(`SELECT COUNT(*)::int AS n FROM "MemberPass" m ${whereSql}`, params);
  params.push(pageSize, (page - 1) * pageSize);
  const r = await pool.query(`${PASS_SELECT} ${whereSql} ORDER BY lower(m."HolderName"), m."ID" LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { total: total.rows[0].n, page, pageSize, passes: r.rows.map(passOut) };
}

// One pass with its plan, where it stands today and its admissions.
export async function getPass(pool, passId, deps = {}) {
  const r = await pool.query(`${PASS_SELECT} WHERE m."ID" = $1`, [passId]);
  if (r.rows.length === 0) throw new MembershipError(404, 'Membership not found');
  const pass = r.rows[0];
  const plan = (await pool.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
  const uses = await pool.query(`
    SELECT u.*, u."ShowDate"::text AS "ShowDate", u."PeriodStart"::text AS "PeriodStart", e."Title", s."Label", s."StartsAt"::text AS "StartsAt"
      FROM "PassUse" u LEFT JOIN "Showing" s ON s."ID" = u."ShowingID" LEFT JOIN "Event" e ON e."ID" = s."EventID"
     WHERE u."MemberPassID" = $1 ORDER BY u."UsedAt" DESC, u."ID" DESC LIMIT 200`, [passId]);
  const today = deps.today || new Date().toISOString().slice(0, 10);
  const problem = passProblem(pass, today, parseGraceDays(deps.graceDays));
  let left = null;
  if (plan) {
    const start = periodStart(String(pass.StartsOn).slice(0, 10), plan.AllowancePeriod, today);
    const used = uses.rows.filter((u) => !u.VoidedAt && u.PeriodStart === start).length;
    left = { periodStart: start, used, remaining: Math.max(0, plan.AllowanceCount - used) };
  }
  return {
    ...passOut(pass), plan: plan ? planOut(plan) : null, problem, thisPeriod: left,
    uses: uses.rows.map((u) => ({
      id: u.ID, title: u.Title, showing: u.Label, startsAt: u.StartsAt, showDate: u.ShowDate, guest: u.Guest,
      reserved: u.Reserved, usedAt: u.UsedAt, voidedAt: u.VoidedAt, voidedBy: u.VoidedBy, ticketId: u.QRCodeProductID
    }))
  };
}

export async function findPassByCode(pool, qrCode) {
  if (typeof qrCode !== 'string' || !qrCode.startsWith('MP-')) return null;
  try {
    const r = await pool.query(`${PASS_SELECT} WHERE m."QRCode" = $1`, [qrCode]);
    return r.rows[0] || null;
  } catch (error) {
    if (error.code === '42P01') return null; // venue without the membership tables yet
    throw error;
  }
}

// ---- at the door ----
const covers = (plan, kind) => plan.Covers === 'both' || plan.Covers === kind;
const KIND_WORDS = { movie: 'movies', event: 'events' };

// Showings near `nowText` and what this pass can do at each.
async function doorShowings(db, pass, plan, nowText) {
  const r = await db.query(`
    SELECT s."ID", s."Label", s."Venue", s."StartsAt"::text AS "StartsAt", s."Capacity", s."HeldSeats", s."StartsAt"::date::text AS "ShowDate",
           e."ID" AS "EventID", e."Title", e."Kind", e."PassesAllowed",
           (SELECT COUNT(*)::int FROM "QRCodeProduct" q WHERE q."ShowingID" = s."ID" AND COALESCE(q."Status", 'valid') <> ALL($3::text[])) AS "Sold",
           (SELECT MIN(u."UsedAt") FROM "PassUse" u WHERE u."MemberPassID" = $4 AND u."ShowingID" = s."ID" AND NOT u."Guest" AND u."VoidedAt" IS NULL) AS "AdmittedAt",
           EXISTS (SELECT 1 FROM "PassUse" u WHERE u."MemberPassID" = $4 AND u."ShowingID" = s."ID" AND u."Guest" AND u."VoidedAt" IS NULL) AS "GuestAdmitted"
      FROM "Showing" s JOIN "Event" e ON e."ID" = s."EventID"
     WHERE s."Status" <> 'cancelled' AND e."Status" <> 'draft'
       AND s."StartsAt" BETWEEN $1::timestamp - make_interval(hours => $2) AND $1::timestamp + make_interval(hours => $2)
     ORDER BY abs(extract(epoch FROM (s."StartsAt" - $1::timestamp))), s."StartsAt", s."ID"`,
    [nowText, DOOR_WINDOW_HOURS, NOT_SOLD, pass.ID]);
  return r.rows.map((s) => {
    let blocked = null;
    if (s.PassesAllowed === false) blocked = 'This show doesn\'t take member passes';
    else if (!covers(plan, s.Kind)) blocked = `This membership covers ${KIND_WORDS[plan.Covers]} only`;
    return {
      id: s.ID, eventId: s.EventID, title: s.Title, label: s.Label, venue: s.Venue, startsAt: s.StartsAt, showDate: s.ShowDate, kind: s.Kind,
      seatsLeft: s.Capacity === null ? null : Math.max(0, s.Capacity - s.HeldSeats - s.Sold),
      admittedAt: s.AdmittedAt, guestAdmitted: s.GuestAdmitted, blocked
    };
  });
}

async function usedInPeriod(db, passId, start) {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM "PassUse" WHERE "MemberPassID" = $1 AND "PeriodStart" = $2 AND "VoidedAt" IS NULL`, [passId, start]);
  return r.rows[0].n;
}
async function memberUsesOn(db, passId, showDate) {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM "PassUse" WHERE "MemberPassID" = $1 AND "ShowDate" = $2 AND NOT "Guest" AND "VoidedAt" IS NULL`, [passId, showDate]);
  return r.rows[0].n;
}

// What the scanner shows when a member pass is scanned: who it is, what's
// left, and the showings it can be used for right now. Spends nothing.
export async function memberAtDoor(pool, pass, { nowText, graceDays }) {
  const plan = (await pool.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
  const today = nowText.slice(0, 10);
  const member = { name: pass.HolderName, planName: plan ? plan.Name : 'Unknown plan', allowanceText: plan ? allowanceText(plan) : '', guestsAllowed: Boolean(plan?.GuestsAllowed), paidThrough: String(pass.PaidThrough).slice(0, 10) };
  if (!plan) return { member, problem: { reason: 'no_plan', message: 'This membership\'s plan no longer exists' } };
  const problem = passProblem(pass, today, graceDays);
  if (problem) return { member, problem };
  const startsOn = String(pass.StartsOn).slice(0, 10);
  const start = periodStart(startsOn, plan.AllowancePeriod, today);
  member.remaining = Math.max(0, plan.AllowanceCount - await usedInPeriod(pool, pass.ID, start));
  const showings = await doorShowings(pool, pass, plan, nowText);
  if (showings.length === 0) return { member, problem: { reason: 'no_showing', message: 'No showing right now (within 4 hours) to admit this member to' } };
  if (showings.every((s) => s.blocked)) return { member, showings, problem: { reason: 'not_covered', message: showings[0].blocked } };
  return { member, showings };
}

function ticketCode() { return `MEMBER-${crypto.randomBytes(12).toString('base64url')}`; }

// Admit a member (and optionally their guest) to one showing: the allowance
// check and the new tickets happen in one transaction under a per-pass
// lock, so two scanners can't both spend the last admission. Returns
// { alreadyAdmitted, admittedAt } when the member is already in for that
// showing (nothing spent), else { tickets: [{id, qrCode, guest}] }.
// opts: { nowText, graceDays, reportValueDefault, location, user: {userType, userId} }
export async function admitMember(pool, qrCode, showingId, guest, opts) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`${PASS_SELECT} WHERE m."QRCode" = $1`, [qrCode]);
    if (found.rows.length === 0) throw new MembershipError(404, 'Membership not found');
    const pass = found.rows[0];
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [MEMBERSHIP_LOCK, pass.ID]);
    const plan = (await client.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
    if (!plan) throw new MembershipError(409, 'This membership\'s plan no longer exists', { reason: 'no_plan' });
    const problem = passProblem(pass, opts.nowText.slice(0, 10), opts.graceDays);
    if (problem) throw new MembershipError(409, problem.message, { reason: problem.reason });
    const showing = (await doorShowings(client, pass, plan, opts.nowText)).find((s) => s.id === showingId);
    if (!showing) throw new MembershipError(409, 'That showing isn\'t open for member admission right now', { reason: 'no_showing' });
    if (showing.blocked) throw new MembershipError(409, showing.blocked, { reason: 'not_covered' });
    if (guest && !plan.GuestsAllowed) throw new MembershipError(409, 'This membership doesn\'t include a guest', { reason: 'no_guest' });
    if (showing.admittedAt) {
      if (guest) throw new MembershipError(409, 'A guest has to come in with the member, on the same scan', { reason: 'guest_late' });
      await client.query('COMMIT');
      return { alreadyAdmitted: true, admittedAt: showing.admittedAt, showing, member: { name: pass.HolderName } };
    }
    const startsOn = String(pass.StartsOn).slice(0, 10);
    const start = periodStart(startsOn, plan.AllowancePeriod, showing.showDate);
    const remaining = plan.AllowanceCount - await usedInPeriod(client, pass.ID, start);
    const need = guest ? 2 : 1;
    if (remaining < need) {
      throw new MembershipError(409, remaining > 0
        ? `Only ${remaining} admission left this ${PERIOD_WORDS[plan.AllowancePeriod]}: admit the member alone`
        : `No admissions left this ${PERIOD_WORDS[plan.AllowancePeriod]} (${allowanceText(plan)})`, { reason: 'no_admissions_left', remaining: Math.max(0, remaining) });
    }
    if (plan.DailyCap && await memberUsesOn(client, pass.ID, showing.showDate) >= plan.DailyCap) {
      throw new MembershipError(409, `Daily limit reached (${plan.DailyCap} a day)`, { reason: 'daily_cap' });
    }

    const event = (await client.query(`SELECT * FROM "Event" WHERE "ID" = $1`, [showing.eventId])).rows[0];
    const item = await client.query(`SELECT "ExternalID" FROM "ExternalCatalogLink" WHERE "EntityType" = 'event' AND "EntityID" = $1 AND "ExternalType" = 'ITEM' AND "DeletedAt" IS NULL LIMIT 1`, [event.ID]);
    const sample = await client.query(`SELECT "ProductLocation" FROM "QRCodeProduct" WHERE "ShowingID" = $1 AND "ProductLocation" IS NOT NULL LIMIT 1`, [showing.id]);
    const reportValue = parseReportValue(event.MemberReportValue) ?? parseReportValue(opts.reportValueDefault);
    const [firstName, ...rest] = pass.HolderName.split(/\s+/);
    const tickets = [];
    for (const isGuest of guest ? [false, true] : [false]) {
      const code = ticketCode();
      const ins = await client.query(
        `INSERT INTO "QRCodeProduct" ("QRCode", "CheckedIn", "CreatedDate", "ExpirationDate", "LastEditedDate", "ProductMetadata",
           "ProductDate", "ProductName", "ProductLocation", "ProductType", "ProductDetails", "ProductPrice", "ReportedValue", "ProductID",
           "EmailAddress", "FirstName", "LastName", "PhoneNumber", "Distributor", "ProductVenue", "ProductSeatCode", "Status", "CustomerID", "ShowingID")
         VALUES ($1, true, NOW(), $2::timestamp + interval '1 day', NOW(), $3, $2, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'valid', $17, $18)
         RETURNING "ID"`,
        [code, showing.startsAt, JSON.stringify({ memberPassId: pass.ID, planId: plan.ID, planName: plan.Name, guest: isGuest }),
          event.Title, sample.rows[0]?.ProductLocation || opts.location || 'IndieTix',
          event.EventType || (event.Kind === 'movie' ? 'Movie' : 'Event'), showing.label, reportValue,
          item.rows[0]?.ExternalID || `event-${event.ID}`, pass.HolderEmail, isGuest ? 'Guest of' : firstName,
          isGuest ? pass.HolderName : (rest.join(' ') || null), pass.HolderPhone, event.Distributor || 'Unknown', showing.venue,
          isGuest ? 'Member guest' : 'Member', pass.CustomerID, showing.id]);
      await client.query(
        `INSERT INTO "PassUse" ("MemberPassID", "QRCodeProductID", "ShowingID", "ShowDate", "PeriodStart", "Guest", "Reserved", "UserType", "UserID")
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8)`,
        [pass.ID, ins.rows[0].ID, showing.id, showing.showDate, start, isGuest, opts.user?.userType || null, opts.user?.userId ?? null]);
      tickets.push({ id: ins.rows[0].ID, qrCode: code, guest: isGuest });
    }
    await client.query('COMMIT');
    return { tickets, showing, member: { name: pass.HolderName, planName: plan.Name, remaining: remaining - need } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Undo an admission (wrong showing picked, or a reservation the venue
// cancels): the admission counts again and its $0 ticket is cancelled.
export async function voidPassUse(pool, useId, by) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`UPDATE "PassUse" SET "VoidedAt" = CURRENT_TIMESTAMP, "VoidedBy" = $2 WHERE "ID" = $1 AND "VoidedAt" IS NULL RETURNING "QRCodeProductID", "MemberPassID"`, [useId, by || null]);
    if (r.rows.length === 0) throw new MembershipError(404, 'Admission not found, or already undone');
    if (r.rows[0].QRCodeProductID) {
      await client.query(`UPDATE "QRCodeProduct" SET "Status" = 'cancelled', "CheckedIn" = false, "LastEditedDate" = NOW() WHERE "ID" = $1`, [r.rows[0].QRCodeProductID]);
    }
    await client.query('COMMIT');
    return { memberPassId: r.rows[0].MemberPassID };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
// ---- END MEMBERSHIPS ----
