// ---- MEMBERSHIP SQUARE SYNC ----
// Memberships billed by Square subscriptions (memberships plan, stage 2).
// IndieTix doesn't take subscription webhooks: every 15 minutes (and on the
// Memberships page's "Sync now") it reads the venue's subscriptions from
// Square and keeps one MemberPass per subscription in step. Square bills;
// IndieTix counts admissions. Liberty Hall's webhook is left as it is.
//
// A subscription belongs to an IndieTix plan when its plan variation is
// under the Square subscription plan linked on that plan (SquarePlanID).
//
// Square -> pass:
//   status   ACTIVE -> active, or past_due while its newest invoice is
//            unpaid, or cancelled once it has a canceled_date (Square
//            cancels at the end of the paid period); PAUSED -> paused; CANCELED and COMPLETED -> cancelled
//            (works to the paid-through date); DEACTIVATED -> ended;
//            PENDING -> active with StartsOn in the future.
//   dates    StartsOn = start_date. PaidThrough = the day before
//            charged_through_date, moved forward only while the newest
//            invoice is paid (a declined renewal doesn't extend the pass;
//            the grace days apply from the old date). Square keeps an
//            ACTIVE subscription billing even when a card is declined.
//   holder   name, email and phone from the Square customer, when the pass
//            is first made (staff edits are kept after that).
//
// squareFetch(token, path, init) is square-api-lib's: Square's raw response.

import { newPassCode, addDays, customerIdForPhone } from './memberships.mjs';

const UNPAID_INVOICE = new Set(['UNPAID', 'PARTIALLY_PAID', 'SCHEDULED', 'PAYMENT_PENDING']);

async function squareJson(squareFetch, token, path, init) {
  const res = await squareFetch(token, path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = (body.errors || []).map((e) => e.detail || e.code).join('; ') || `HTTP ${res.status}`;
    const error = new Error(`Square ${path}: ${detail}`);
    error.status = res.status;
    throw error;
  }
  return body;
}

// The venue's Square subscription plans with their billing options, for
// linking on the Memberships page: [{ id, name, variations: [{ id, name, cadence }] }].
export async function listSquareSubscriptionPlans(token, squareFetch) {
  const objects = [];
  let cursor;
  do {
    const q = new URLSearchParams({ types: 'SUBSCRIPTION_PLAN,SUBSCRIPTION_PLAN_VARIATION' });
    if (cursor) q.set('cursor', cursor);
    const body = await squareJson(squareFetch, token, `/v2/catalog/list?${q}`);
    objects.push(...(body.objects || []));
    cursor = body.cursor;
  } while (cursor);
  const plans = new Map();
  for (const o of objects.filter((x) => x.type === 'SUBSCRIPTION_PLAN' && !x.is_deleted)) {
    plans.set(o.id, { id: o.id, name: o.subscription_plan_data?.name || o.id, variations: [] });
    // Newer catalogs nest the variations in the plan.
    for (const v of o.subscription_plan_data?.subscription_plan_variations || []) addVariation(plans, o.id, v);
  }
  for (const v of objects.filter((x) => x.type === 'SUBSCRIPTION_PLAN_VARIATION' && !x.is_deleted)) {
    addVariation(plans, v.subscription_plan_variation_data?.subscription_plan_id, v);
  }
  return [...plans.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function addVariation(plans, planId, v) {
  const plan = plans.get(planId);
  if (!plan || plan.variations.some((x) => x.id === v.id)) return;
  const data = v.subscription_plan_variation_data || {};
  plan.variations.push({ id: v.id, name: data.name || v.id, cadence: data.phases?.[data.phases.length - 1]?.cadence || null });
}

async function listSubscriptions(token, squareFetch) {
  const out = [];
  let cursor;
  do {
    const body = await squareJson(squareFetch, token, '/v2/subscriptions/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 200, ...(cursor ? { cursor } : {}) })
    });
    out.push(...(body.subscriptions || []));
    cursor = body.cursor;
  } while (cursor);
  return out;
}

// Pure: where a pass should stand for this subscription and its newest
// invoice's status (null when unknown). `current` is the pass as stored, or
// null when it's new.
export function passFromSubscription(sub, invoiceStatus, current) {
  const startsOn = sub.start_date || current?.StartsOn || null;
  if (!startsOn) return { startsOn: null };
  const beforeStart = addDays(startsOn, -1);
  const unpaid = invoiceStatus !== null && UNPAID_INVOICE.has(invoiceStatus);
  const charged = sub.charged_through_date ? addDays(sub.charged_through_date, -1) : null;
  // Only a paid newest invoice moves the paid-through date forward.
  let paidThrough = current?.PaidThrough || beforeStart;
  if (charged && !unpaid && charged > paidThrough) paidThrough = charged;
  if (paidThrough < beforeStart) paidThrough = beforeStart;
  // Cancelling in Square keeps the subscription ACTIVE until the end of the
  // paid period, with canceled_date set (and a CANCEL action); the pass shows
  // cancelled from then on (it works to its paid-through date either way).
  const status = {
    ACTIVE: sub.canceled_date ? 'cancelled' : (unpaid ? 'past_due' : 'active'), PENDING: 'active', PAUSED: 'paused',
    CANCELED: 'cancelled', COMPLETED: 'cancelled', DEACTIVATED: 'ended'
  }[sub.status] || 'ended';
  return { status, startsOn, paidThrough };
}

// One venue. deps: { squareFetch, normalizePhone, token }. Returns counts.
export async function syncSquareMemberships(pool, deps) {
  const result = { created: 0, updated: 0, unchanged: 0, ignored: 0 };
  const linked = (await pool.query(`SELECT "ID", "SquarePlanID" FROM "MembershipPlan" WHERE "SquarePlanID" IS NOT NULL`)).rows;
  if (linked.length === 0) return { ...result, skipped: 'no plan is linked to a Square subscription plan' };
  const planBySquare = new Map(linked.map((p) => [p.SquarePlanID, p.ID]));
  const variationToPlan = new Map();
  for (const plan of await listSquareSubscriptionPlans(deps.token, deps.squareFetch)) {
    if (!planBySquare.has(plan.id)) continue;
    for (const v of plan.variations) variationToPlan.set(v.id, planBySquare.get(plan.id));
  }
  for (const sub of await listSubscriptions(deps.token, deps.squareFetch)) {
    const planId = variationToPlan.get(sub.plan_variation_id);
    if (!planId) { result.ignored++; continue; }
    const current = (await pool.query(
      `SELECT "ID", "PlanID", "Status", "StartsOn"::text AS "StartsOn", "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" WHERE "SquareSubscriptionID" = $1`, [sub.id])).rows[0] || null;
    let invoiceStatus = null;
    if (sub.invoice_ids?.length && ['ACTIVE', 'PENDING'].includes(sub.status)) {
      const inv = await squareJson(deps.squareFetch, deps.token, `/v2/invoices/${encodeURIComponent(sub.invoice_ids[0])}`).catch(() => null);
      invoiceStatus = inv?.invoice?.status || null;
    }
    const next = passFromSubscription(sub, invoiceStatus, current);
    if (!next.startsOn) { result.ignored++; continue; }
    if (!current) {
      let customer = {};
      if (sub.customer_id) {
        customer = (await squareJson(deps.squareFetch, deps.token, `/v2/customers/${encodeURIComponent(sub.customer_id)}`).catch(() => ({}))).customer || {};
      }
      const name = [customer.given_name, customer.family_name].filter(Boolean).join(' ') || customer.company_name || customer.email_address || 'Square member';
      let phone = null;
      try { phone = customer.phone_number ? deps.normalizePhone(customer.phone_number) : null; } catch { phone = null; }
      await pool.query(
        `INSERT INTO "MemberPass" ("PlanID", "CustomerID", "HolderName", "HolderEmail", "HolderPhone", "QRCode", "Status", "StartsOn", "PaidThrough", "Source", "SquareSubscriptionID", "SquareCustomerID", "CancelledAt", "CreatedBy")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'square', $10, $11, $12, 'Square subscription')`,
        [planId, await customerIdForPhone(pool, phone), name.slice(0, 200), customer.email_address || null, phone, newPassCode(),
          next.status, next.startsOn, next.paidThrough, sub.id, sub.customer_id || null, next.status === 'cancelled' ? new Date().toISOString() : null]);
      result.created++;
      continue;
    }
    if (current.Status === next.status && current.StartsOn === next.startsOn && current.PaidThrough === next.paidThrough && current.PlanID === planId) {
      result.unchanged++;
      continue;
    }
    await pool.query(
      `UPDATE "MemberPass" SET "PlanID" = $2, "Status" = $3::text, "StartsOn" = $4, "PaidThrough" = $5,
              "CancelledAt" = CASE WHEN $3::text = 'cancelled' THEN COALESCE("CancelledAt", CURRENT_TIMESTAMP) ELSE NULL END,
              "UpdatedAt" = CURRENT_TIMESTAMP
        WHERE "ID" = $1`, [current.ID, planId, next.status, next.startsOn, next.paidThrough]);
    result.updated++;
  }
  return result;
}
// ---- END MEMBERSHIP SQUARE SYNC ----
