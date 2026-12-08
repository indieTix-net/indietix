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
// - Reservations (RESERVATIONS below): a member reserves a future showing
//   in their paid period (show date <= PaidThrough), alone or with a guest.
//   It spends the admission(s) now and writes the $0 tickets unchecked
//   (PassUse.Reserved), so the seats count as sold; scanning the pass at
//   the door checks them in without spending again. Final: only the main
//   login can undo one (void).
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

// Last day of the allowance period that `onDate` falls in ('term' runs to
// the paid-through date), so pages can say "Dec 19 - Jan 18".
export function periodEnd(startsOn, period, onDate, paidThrough) {
  if (period === 'day') return onDate;
  if (period === 'term' || onDate < startsOn) return paidThrough || null;
  const start = periodStart(startsOn, period, onDate);
  if (period === 'week') return addDays(start, 6);
  const step = period === 'year' ? 12 : 1;
  let k = 0;
  while (addMonths(startsOn, k * step) < start) k++;
  return addDays(addMonths(startsOn, (k + 1) * step), -1);
}

// How a plan's periods run, in words: "counted from the 19th of each month".
export function periodRule(plan, startsOn) {
  const day = Number(String(startsOn).slice(8, 10));
  const nth = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;
  switch (plan.AllowancePeriod) {
    case 'month': return `counted from the ${nth(day)} of each month`;
    case 'week': return `counted from each ${toDate(startsOn).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' })}`;
    case 'year': return `counted from ${toDate(startsOn).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' })} each year`;
    case 'day': return 'each day';
    default: return 'for the whole membership';
  }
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
    SELECT u.*, u."ShowDate"::text AS "ShowDate", u."PeriodStart"::text AS "PeriodStart", e."Title", s."Label", s."StartsAt"::text AS "StartsAt", q."CheckedIn"
      FROM "PassUse" u LEFT JOIN "Showing" s ON s."ID" = u."ShowingID" LEFT JOIN "Event" e ON e."ID" = s."EventID"
      LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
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
      reserved: u.Reserved, checkedIn: u.CheckedIn === true, usedAt: u.UsedAt, voidedAt: u.VoidedAt, voidedBy: u.VoidedBy, ticketId: u.QRCodeProductID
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

// Showings a pass can see, and what it can do at each. Door: within
// DOOR_WINDOW_HOURS of now. Reservations: { from (timestamp), to (date) }.
// A pending reservation (tickets written, not checked in) isn't an
// admission yet: AdmittedAt only counts uses that are walk-ins or whose
// ticket was checked in.
async function passShowings(db, pass, plan, { nowText, window, showingId = null, from = null, to = null }) {
  // $1 = pass, $2 = sold-out statuses, $3 = one showing or null, then the window's own.
  const [where, order, extra] = window
    ? [`s."StartsAt" BETWEEN $4::timestamp - make_interval(hours => $5) AND $4::timestamp + make_interval(hours => $5)`,
       `abs(extract(epoch FROM (s."StartsAt" - $4::timestamp))), `, [nowText, DOOR_WINDOW_HOURS]]
    : [`s."StartsAt" > $4::timestamp AND s."StartsAt"::date <= $5::date`, '', [from || nowText, to]];
  const r = await db.query(`
    SELECT s."ID", s."Label", s."Venue", s."StartsAt"::text AS "StartsAt", s."Capacity", s."HeldSeats", s."StartsAt"::date::text AS "ShowDate",
           e."ID" AS "EventID", e."Title", e."Kind", e."PassesAllowed",
           (SELECT COUNT(*)::int FROM "QRCodeProduct" q WHERE q."ShowingID" = s."ID" AND COALESCE(q."Status", 'valid') <> ALL($2::text[])) AS "Sold",
           (SELECT MIN(CASE WHEN u."Reserved" THEN q."LastEditedDate" ELSE u."UsedAt" END) FROM "PassUse" u LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
             WHERE u."MemberPassID" = $1 AND u."ShowingID" = s."ID" AND NOT u."Guest" AND u."VoidedAt" IS NULL AND (NOT u."Reserved" OR q."CheckedIn")) AS "AdmittedAt",
           EXISTS (SELECT 1 FROM "PassUse" u LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
             WHERE u."MemberPassID" = $1 AND u."ShowingID" = s."ID" AND u."Guest" AND u."VoidedAt" IS NULL AND (NOT u."Reserved" OR q."CheckedIn")) AS "GuestAdmitted",
           EXISTS (SELECT 1 FROM "PassUse" u LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
             WHERE u."MemberPassID" = $1 AND u."ShowingID" = s."ID" AND NOT u."Guest" AND u."VoidedAt" IS NULL AND u."Reserved" AND NOT COALESCE(q."CheckedIn", false)) AS "ReservedMember",
           EXISTS (SELECT 1 FROM "PassUse" u LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
             WHERE u."MemberPassID" = $1 AND u."ShowingID" = s."ID" AND u."Guest" AND u."VoidedAt" IS NULL AND u."Reserved" AND NOT COALESCE(q."CheckedIn", false)) AS "ReservedGuest"
      FROM "Showing" s JOIN "Event" e ON e."ID" = s."EventID"
     WHERE s."Status" <> 'cancelled' AND e."Status" <> 'draft'
       AND ($3::int IS NULL OR s."ID" = $3)
       AND ${where}
     ORDER BY ${order}s."StartsAt", s."ID"
     LIMIT 300`,
    [pass.ID, NOT_SOLD, showingId, ...extra]);
  return r.rows.map((s) => {
    let blocked = null;
    if (s.PassesAllowed === false) blocked = 'This show doesn\'t take member passes';
    else if (!covers(plan, s.Kind)) blocked = `This membership covers ${KIND_WORDS[plan.Covers]} only`;
    return {
      id: s.ID, eventId: s.EventID, title: s.Title, label: s.Label, venue: s.Venue, startsAt: s.StartsAt, showDate: s.ShowDate, kind: s.Kind,
      seatsLeft: s.Capacity === null ? null : Math.max(0, s.Capacity - s.HeldSeats - s.Sold),
      admittedAt: s.AdmittedAt, guestAdmitted: s.GuestAdmitted, reservedMember: s.ReservedMember, reservedGuest: s.ReservedGuest, blocked
    };
  });
}
const doorShowings = (db, pass, plan, nowText) => passShowings(db, pass, plan, { nowText, window: true });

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

// The $0 Member / Member guest tickets and their PassUse rows, one per
// entry in `guests` (false = the member, true = their guest). Door
// admissions are written checked in; reservations unchecked (Reserved).
async function writeMemberTickets(client, { pass, plan, showing, guests, start, opts, reserved }) {
  const event = (await client.query(`SELECT * FROM "Event" WHERE "ID" = $1`, [showing.eventId])).rows[0];
  const item = await client.query(`SELECT "ExternalID" FROM "ExternalCatalogLink" WHERE "EntityType" = 'event' AND "EntityID" = $1 AND "ExternalType" = 'ITEM' AND "DeletedAt" IS NULL LIMIT 1`, [event.ID]);
  const sample = await client.query(`SELECT "ProductLocation" FROM "QRCodeProduct" WHERE "ShowingID" = $1 AND "ProductLocation" IS NOT NULL LIMIT 1`, [showing.id]);
  const reportValue = parseReportValue(event.MemberReportValue) ?? parseReportValue(opts.reportValueDefault);
  const [firstName, ...rest] = pass.HolderName.split(/\s+/);
  const tickets = [];
  for (const isGuest of guests) {
    const code = ticketCode();
    const ins = await client.query(
      `INSERT INTO "QRCodeProduct" ("QRCode", "CheckedIn", "CreatedDate", "ExpirationDate", "LastEditedDate", "ProductMetadata",
         "ProductDate", "ProductName", "ProductLocation", "ProductType", "ProductDetails", "ProductPrice", "ReportedValue", "ProductID",
         "EmailAddress", "FirstName", "LastName", "PhoneNumber", "Distributor", "ProductVenue", "ProductSeatCode", "Status", "CustomerID", "ShowingID")
       VALUES ($1, $19, NOW(), $2::timestamp + interval '1 day', NOW(), $3, $2, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'valid', $17, $18)
       RETURNING "ID"`,
      [code, showing.startsAt, JSON.stringify({ memberPassId: pass.ID, planId: plan.ID, planName: plan.Name, guest: isGuest, ...(reserved ? { reserved: true } : {}) }),
        event.Title, sample.rows[0]?.ProductLocation || opts.location || 'IndieTix',
        event.EventType || (event.Kind === 'movie' ? 'Movie' : 'Event'), showing.label, reportValue,
        item.rows[0]?.ExternalID || `event-${event.ID}`, pass.HolderEmail, isGuest ? 'Guest of' : firstName,
        isGuest ? pass.HolderName : (rest.join(' ') || null), pass.HolderPhone, event.Distributor || 'Unknown', showing.venue,
        isGuest ? 'Member guest' : 'Member', pass.CustomerID, showing.id, !reserved]);
    await client.query(
      `INSERT INTO "PassUse" ("MemberPassID", "QRCodeProductID", "ShowingID", "ShowDate", "PeriodStart", "Guest", "Reserved", "UserType", "UserID")
       VALUES ($1, $2, $3, $4, $5, $6, $9, $7, $8)`,
      [pass.ID, ins.rows[0].ID, showing.id, showing.showDate, start, isGuest, opts.user?.userType || null, opts.user?.userId ?? null, Boolean(reserved)]);
    tickets.push({ id: ins.rows[0].ID, qrCode: code, guest: isGuest });
  }
  return tickets;
}

// A reservation's tickets still waiting at the door, by member / guest.
async function pendingReservation(db, passId, showingId) {
  const r = await db.query(`
    SELECT u."Guest", q."ID", q."QRCode" FROM "PassUse" u JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID"
     WHERE u."MemberPassID" = $1 AND u."ShowingID" = $2 AND u."Reserved" AND u."VoidedAt" IS NULL AND NOT COALESCE(q."CheckedIn", false)
       AND COALESCE(q."Status", 'valid') = 'valid'
     ORDER BY u."ID"`, [passId, showingId]);
  const out = {};
  for (const row of r.rows) out[row.Guest ? 'guest' : 'member'] ||= { id: row.ID, qrCode: row.QRCode, guest: row.Guest };
  return out;
}
async function checkInReserved(client, tickets) {
  for (const t of tickets) await client.query(`UPDATE "QRCodeProduct" SET "CheckedIn" = true, "LastEditedDate" = NOW() WHERE "ID" = $1`, [t.id]);
}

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
    const pending = await pendingReservation(client, pass.ID, showing.id);
    if (guest && !plan.GuestsAllowed && !pending.guest) throw new MembershipError(409, 'This membership doesn\'t include a guest', { reason: 'no_guest' });
    if (showing.admittedAt && !pending.member) {
      if (guest && pending.guest) {
        await checkInReserved(client, [pending.guest]);
        await client.query('COMMIT');
        return { tickets: [pending.guest], fromReservation: true, showing, member: { name: pass.HolderName, planName: plan.Name } };
      }
      if (guest) throw new MembershipError(409, 'A guest has to come in with the member, on the same scan', { reason: 'guest_late' });
      await client.query('COMMIT');
      return { alreadyAdmitted: true, admittedAt: showing.admittedAt, showing, member: { name: pass.HolderName } };
    }
    // Reserved tickets are checked in; anything not reserved is a new admission.
    const reservedNow = [pending.member, guest ? pending.guest : null].filter(Boolean);
    const newGuests = [...(pending.member ? [] : [false]), ...(guest && !pending.guest ? [true] : [])];
    const startsOn = String(pass.StartsOn).slice(0, 10);
    const start = periodStart(startsOn, plan.AllowancePeriod, showing.showDate);
    const remaining = plan.AllowanceCount - await usedInPeriod(client, pass.ID, start);
    const need = newGuests.length;
    if (need > 0 && remaining < need) {
      throw new MembershipError(409, remaining > 0
        ? `Only ${remaining} admission left this ${PERIOD_WORDS[plan.AllowancePeriod]}: admit the member alone`
        : `No admissions left this ${PERIOD_WORDS[plan.AllowancePeriod]} (${allowanceText(plan)})`, { reason: 'no_admissions_left', remaining: Math.max(0, remaining) });
    }
    if (newGuests.includes(false) && plan.DailyCap && await memberUsesOn(client, pass.ID, showing.showDate) >= plan.DailyCap) {
      throw new MembershipError(409, `Daily limit reached (${plan.DailyCap} a day)`, { reason: 'daily_cap' });
    }
    await checkInReserved(client, reservedNow);
    const written = need ? await writeMemberTickets(client, { pass, plan, showing, guests: newGuests, start, opts, reserved: false }) : [];
    const tickets = [...reservedNow, ...written];
    await client.query('COMMIT');
    return { tickets, fromReservation: reservedNow.length > 0, showing, member: { name: pass.HolderName, planName: plan.Name, remaining: Math.max(0, remaining - need) } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ---- RESERVATIONS ----
// The showings a member can reserve: after now, up to their paid-through
// date, each with seats left, why it can't be used (blocked), whether it's
// already reserved/admitted, and the admissions left in its period.
export async function reservableShowings(pool, passId, { nowText, graceDays }) {
  const r = await pool.query(`${PASS_SELECT} WHERE m."ID" = $1`, [passId]);
  if (r.rows.length === 0) throw new MembershipError(404, 'Membership not found');
  const pass = r.rows[0];
  const plan = (await pool.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
  const startsOnText = String(pass.StartsOn).slice(0, 10);
  const member = {
    name: pass.HolderName, planName: plan ? plan.Name : 'Unknown plan', allowanceText: plan ? allowanceText(plan) : '',
    allowanceCount: plan ? plan.AllowanceCount : 0, periodRule: plan ? periodRule(plan, startsOnText) : '',
    dailyCap: plan?.DailyCap || null, guestsAllowed: Boolean(plan?.GuestsAllowed),
    paidThrough: String(pass.PaidThrough).slice(0, 10), email: pass.HolderEmail || null
  };
  if (!plan) return { member, showings: [], problem: { reason: 'no_plan', message: 'This membership\'s plan no longer exists' } };
  const problem = reserveProblem(pass, nowText.slice(0, 10), graceDays);
  if (problem) return { member, showings: [], problem };
  const startsOn = String(pass.StartsOn).slice(0, 10);
  const showings = await passShowings(pool, pass, plan, { nowText, from: nowText, to: member.paidThrough });
  // Per showing: its allowance period (dates + admissions left) and
  // whether the member's daily limit is already reached that day, the same
  // checks reserveShowing makes.
  const usedBy = new Map();
  const dayUses = new Map();
  for (const s of showings) {
    const start = periodStart(startsOn, plan.AllowancePeriod, s.showDate);
    if (s.showDate < startsOn) s.blocked = s.blocked || 'Before this membership starts';
    if (!usedBy.has(start)) usedBy.set(start, await usedInPeriod(pool, pass.ID, start));
    s.periodStart = start;
    s.periodEnd = periodEnd(startsOn, plan.AllowancePeriod, s.showDate, member.paidThrough);
    s.remaining = Math.max(0, plan.AllowanceCount - usedBy.get(start));
    if (plan.DailyCap) {
      if (!dayUses.has(s.showDate)) dayUses.set(s.showDate, await memberUsesOn(pool, pass.ID, s.showDate));
      s.dailyFull = dayUses.get(s.showDate) >= plan.DailyCap;
    } else {
      s.dailyFull = false;
    }
  }
  return { member, showings };
}

// Reserving needs a membership that works today and isn't behind on
// payment: only the paid period can be reserved.
function reserveProblem(pass, today, graceDays) {
  const problem = passProblem(pass, today, graceDays);
  if (problem && problem.reason !== 'not_started') return problem;
  if (String(pass.PaidThrough).slice(0, 10) < today) return { reason: 'unpaid', message: 'This membership isn\'t paid ahead, so there\'s nothing to reserve' };
  return null;
}

// Reserve one showing for the member (and a guest when the plan allows).
// Spends the admission(s) now; the tickets wait unchecked for the door.
// opts: { nowText, graceDays, reportValueDefault, location, user }
export async function reserveShowing(pool, passId, showingId, guest, opts) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`${PASS_SELECT} WHERE m."ID" = $1`, [passId]);
    if (found.rows.length === 0) throw new MembershipError(404, 'Membership not found');
    const pass = found.rows[0];
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [MEMBERSHIP_LOCK, pass.ID]);
    const plan = (await client.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
    if (!plan) throw new MembershipError(409, 'This membership\'s plan no longer exists', { reason: 'no_plan' });
    const problem = reserveProblem(pass, opts.nowText.slice(0, 10), opts.graceDays);
    if (problem) throw new MembershipError(409, problem.message, { reason: problem.reason });
    const paidThrough = String(pass.PaidThrough).slice(0, 10);
    const [showing] = await passShowings(client, pass, plan, { nowText: opts.nowText, from: opts.nowText, to: paidThrough, showingId });
    if (!showing) throw new MembershipError(409, `That showing can't be reserved: only upcoming showings through ${dateWords(paidThrough)} (paid through)`, { reason: 'not_reservable' });
    if (showing.blocked) throw new MembershipError(409, showing.blocked, { reason: 'not_covered' });
    const startsOn = String(pass.StartsOn).slice(0, 10);
    if (showing.showDate < startsOn) throw new MembershipError(409, `This membership starts ${dateWords(startsOn)}`, { reason: 'not_started' });
    if (showing.reservedMember || showing.admittedAt) throw new MembershipError(409, 'Already reserved for this showing', { reason: 'already_reserved' });
    if (guest && !plan.GuestsAllowed) throw new MembershipError(409, 'This membership doesn\'t include a guest', { reason: 'no_guest' });
    const start = periodStart(startsOn, plan.AllowancePeriod, showing.showDate);
    const remaining = plan.AllowanceCount - await usedInPeriod(client, pass.ID, start);
    const need = guest ? 2 : 1;
    if (remaining < need) {
      throw new MembershipError(409, remaining > 0
        ? `Only ${remaining} admission left that ${PERIOD_WORDS[plan.AllowancePeriod]}: reserve without the guest`
        : `No admissions left that ${PERIOD_WORDS[plan.AllowancePeriod]} (${allowanceText(plan)})`, { reason: 'no_admissions_left', remaining: Math.max(0, remaining) });
    }
    if (plan.DailyCap && await memberUsesOn(client, pass.ID, showing.showDate) >= plan.DailyCap) {
      throw new MembershipError(409, `Daily limit reached (${plan.DailyCap} a day)`, { reason: 'daily_cap' });
    }
    if (showing.seatsLeft !== null && showing.seatsLeft < need) {
      throw new MembershipError(409, showing.seatsLeft > 0 ? `Only ${showing.seatsLeft} seat left: reserve without the guest` : 'This showing is sold out', { reason: 'sold_out', seatsLeft: showing.seatsLeft });
    }
    const tickets = await writeMemberTickets(client, { pass, plan, showing, guests: guest ? [false, true] : [false], start, opts, reserved: true });
    await client.query('COMMIT');
    return {
      tickets, showing,
      member: { name: pass.HolderName, email: pass.HolderEmail || null, planName: plan.Name, remaining: remaining - need }
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// The member's own reservation link: /member-reserve.html?client=&pass=&t=
// t is an HMAC of the pass ID with a key derived from the venue's secret,
// so no token is stored and only someone given the link can open it.
export function reserveToken(secret, passId) {
  if (!secret) return null;
  return crypto.createHmac('sha256', `member-reserve:${secret}`).update(String(passId)).digest('base64url').slice(0, 32);
}
export function checkReserveToken(secret, passId, token) {
  const want = reserveToken(secret, passId);
  if (!want || typeof token !== 'string' || token.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(token));
}
// ---- END RESERVATIONS ----

// Undo an admission (wrong showing picked, or a reservation the venue
// cancels): the admission counts again and its $0 ticket is cancelled.
export async function voidPassUse(pool, useId, by) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`UPDATE "PassUse" SET "VoidedAt" = CURRENT_TIMESTAMP, "VoidedBy" = $2 WHERE "ID" = $1 AND "VoidedAt" IS NULL RETURNING "QRCodeProductID", "MemberPassID", "Reserved"`, [useId, by || null]);
    if (r.rows.length === 0) throw new MembershipError(404, 'Admission not found, or already undone');
    if (r.rows[0].QRCodeProductID) {
      await client.query(`UPDATE "QRCodeProduct" SET "Status" = 'cancelled', "CheckedIn" = false, "LastEditedDate" = NOW() WHERE "ID" = $1`, [r.rows[0].QRCodeProductID]);
    }
    await client.query('COMMIT');
    return { memberPassId: r.rows[0].MemberPassID, ticketId: r.rows[0].QRCodeProductID, reserved: r.rows[0].Reserved };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
// ---- END MEMBERSHIPS ----
