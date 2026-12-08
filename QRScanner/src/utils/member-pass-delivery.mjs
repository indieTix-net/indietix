// ---- MEMBER PASS DELIVERY ----
// Sends a member their pass: a PDF like a ticket (the venue's own ticket
// templates, the pass QR code, plan and holder name on it) by email, and
// by text when the member's phone has text consent (sms-utils' sendSms
// checks it). Square-billed passes go out automatically after the sync
// makes them (sendPendingPasses, up to 3 tries); staff can send or resend
// any pass from the Memberships page.
//
// The PDF carries no dates: the pass is the same code for as long as the
// person is a member, so a renewal never needs a new one.
//
// deps (app.mjs supplies the AWS parts):
//   config                      the venue's configuration
//   renderPdf(qrCode, info, kind)  PDF bytes; kind 'email' | 'text'
//   textLink(qrCode, info)      stores the text version, returns a link to it
//   sendEmail({ to, subject, text, attachments })
//   sendText(phone, content)    -> { sent, reason }
//   clientId                    the venue, for the "Prefer text?" link
//
// "Prefer text?": when texting is on and the pass didn't go by text, the
// email links to the same opt-in page tickets use, with a token on the
// pass (MemberPass.OptInToken, claimed by the first phone like Order's).
// The opt-in routes in app.mjs call findPassByOptInToken / textPassNow.

import crypto from 'node:crypto';
import { MembershipError, allowanceText, reserveToken } from './memberships.mjs';

const COVERS_WORDS = { movie: 'Movies', event: 'Events', both: 'Movies and events' };
const MAX_AUTO_TRIES = 3;

const dateWords = (s) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`)
  .toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const smsOn = (config) => config.SEND_SMS === true || config.SEND_SMS === 'true';

export function coversLine(plan) {
  return `${COVERS_WORDS[plan.Covers] || 'Admission'}, ${allowanceText(plan)}${plan.GuestsAllowed ? ', guest allowed with you' : ''}`;
}

// The three text lines a ticket PDF has (name, variation, details).
export function passPdfInfo(pass, plan) {
  return {
    name: `Member pass: ${plan.Name}`,
    variation: pass.HolderName,
    itemModifierValues: `${coversLine(plan)}. Personal pass, checked against your name.`
  };
}

// The member's own "Reserve a seat" page, or null when the venue has no
// web address (or no secret to sign the link with).
export function reserveLink(config, clientId, passId) {
  const t = reserveToken(config.JWT_SECRET, passId);
  if (!t || !config.STATIC_WEBSITE_URL || !clientId) return null;
  return `${config.STATIC_WEBSITE_URL}/member-reserve.html?client=${encodeURIComponent(clientId)}&pass=${passId}&t=${t}`;
}

export function passEmail(pass, plan, venueName, optInUrl = null, reserveUrl = null) {
  const first = String(pass.HolderName || '').trim().split(/\s+/)[0] || 'there';
  const billing = pass.Source === 'square'
    ? 'It renews through Square; you\'ll get Square\'s receipt each time.'
    : `Paid through ${dateWords(pass.PaidThrough)}.`;
  return {
    subject: `Your ${venueName} member pass`,
    text: `Hi ${first},

Welcome to ${plan.Name} at ${venueName}. Your member pass is attached.

What it covers: ${coversLine(plan)}.
${billing}
${reserveUrl ? `\nReserve a seat ahead (for shows that may sell out): ${reserveUrl}\n` : ''}${optInUrl ? `\nPrefer text? Get your pass on your phone instead: ${optInUrl}\n` : ''}
At the door, show the QR code on the pass, on your phone or printed. Staff check the name on it, so it only works for you. It's the same pass for as long as you're a member: keep it.

See you soon,
${venueName}`
  };
}

// Confirmation after a reservation (by the member or by staff).
export function reservationEmail({ holderName, venueName, title, label, guest, reserveUrl }) {
  const first = String(holderName || '').trim().split(/\s+/)[0] || 'there';
  return {
    subject: `Reserved: ${title} at ${venueName}`,
    text: `Hi ${first},

Your seat${guest ? 's are' : ' is'} reserved: ${title}, ${label}${guest ? ', for you and a guest' : ''}.

At the door, show your member pass; staff scan it and you're in${guest ? ' (your guest comes in on the same scan)' : ''}. This uses ${guest ? 'two of your admissions' : 'one of your admissions'}, and reservations are final.
${reserveUrl ? `\nReserve another show: ${reserveUrl}\n` : ''}
See you soon,
${venueName}`
  };
}

export const passTextContent = (plan, venueName, url) => `Your ${venueName} member pass (${plan.Name}): ${url}`;

const loadPass = async (pool, passId) =>
  (await pool.query(`SELECT *, "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" WHERE "ID" = $1`, [passId])).rows[0];
const loadPlan = async (pool, planId) =>
  (await pool.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [planId])).rows[0];

// The pass's opt-in link (made once, kept), or null when texting is off,
// the venue has no web address, or the database predates the column.
async function passOptInUrl(pool, pass, config, clientId) {
  if (!smsOn(config) || !config.STATIC_WEBSITE_URL || !clientId) return null;
  try {
    const r = await pool.query(
      `UPDATE "MemberPass" SET "OptInToken" = COALESCE("OptInToken", $2) WHERE "ID" = $1 RETURNING "OptInToken"`,
      [pass.ID, crypto.randomBytes(16).toString('base64url')]);
    const token = r.rows[0]?.OptInToken;
    return token ? `${config.STATIC_WEBSITE_URL}/opt-in/${token}?client=${clientId}` : null;
  } catch (error) {
    if (error.code === '42703') return null;
    throw error;
  }
}

// For the opt-in page: the pass and its plan by token, or null.
export async function findPassByOptInToken(pool, token) {
  try {
    const pass = (await pool.query(`SELECT *, "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" WHERE "OptInToken" = $1 LIMIT 1`, [token])).rows[0];
    if (!pass) return null;
    return { pass, plan: await loadPlan(pool, pass.PlanID) };
  } catch (error) {
    if (error.code === '42703' || error.code === '42P01') return null;
    throw error;
  }
}

// Text the pass to a phone that just agreed to texts (opt-in page). Keeps
// the phone on the pass if it had none, and records the text.
export async function textPassNow(pool, passId, phone, deps) {
  const pass = await loadPass(pool, passId);
  if (!pass || pass.Status === 'ended') return { sent: false, reason: 'ended' };
  const plan = await loadPlan(pool, pass.PlanID);
  if (!plan) return { sent: false, reason: 'no_plan' };
  const venueName = deps.config?.WEB_HEADER_COMPANY || 'the venue';
  const url = await deps.textLink(pass.QRCode, passPdfInfo(pass, plan));
  const r = await deps.sendText(phone, passTextContent(plan, venueName, url));
  if (r?.sent) {
    await pool.query(`
      UPDATE "MemberPass" SET "HolderPhone" = COALESCE("HolderPhone", $2), "PassSentAt" = CURRENT_TIMESTAMP,
             "PassSentVia" = CASE WHEN "PassSentVia" LIKE 'email%' THEN 'email+text' ELSE 'text' END
       WHERE "ID" = $1`, [passId, phone]);
  }
  return { sent: !!r?.sent, reason: r?.reason || null };
}

// One pass, now. Returns { emailed, texted, via, emailError, textReason }.
export async function sendMemberPass(pool, passId, deps) {
  const pass = await loadPass(pool, passId);
  if (!pass) throw new MembershipError(404, 'Membership not found');
  if (pass.Status === 'ended') throw new MembershipError(409, 'This membership has ended');
  if (!pass.HolderEmail && !pass.HolderPhone) throw new MembershipError(409, 'Add the member\'s email or phone first');
  const plan = await loadPlan(pool, pass.PlanID);
  if (!plan) throw new MembershipError(409, 'This membership\'s plan is missing');

  const config = deps.config || {};
  const venueName = config.WEB_HEADER_COMPANY || 'the venue';
  const info = passPdfInfo(pass, plan);
  const out = { emailed: false, texted: false, via: null, emailError: null, textReason: null };

  // Text first, so the email offers "Prefer text?" only when it didn't go.
  if (pass.HolderPhone) {
    if (!smsOn(config)) {
      out.textReason = 'sms_disabled';
    } else {
      try {
        const url = await deps.textLink(pass.QRCode, info);
        const r = await deps.sendText(pass.HolderPhone, passTextContent(plan, venueName, url));
        out.texted = !!r?.sent;
        if (!out.texted) out.textReason = r?.reason || 'not_sent';
      } catch (error) {
        console.error(`Member pass ${passId}: text failed:`, error.message);
        out.textReason = 'error';
      }
    }
  }

  if (pass.HolderEmail) {
    if (!config.SENDER_EMAIL) {
      out.emailError = 'No sender email is set in Client Settings';
    } else {
      try {
        const pdf = await deps.renderPdf(pass.QRCode, info, 'email');
        const optInUrl = out.texted ? null : await passOptInUrl(pool, pass, config, deps.clientId);
        const { subject, text } = passEmail(pass, plan, venueName, optInUrl, reserveLink(config, deps.clientId, pass.ID));
        await deps.sendEmail({
          to: pass.HolderEmail, subject, text,
          attachments: [{ filename: 'Member-Pass.pdf', content: Buffer.from(pdf), contentType: 'application/pdf' }]
        });
        out.emailed = true;
      } catch (error) {
        console.error(`Member pass ${passId}: email failed:`, error.message);
        out.emailError = 'The email couldn\'t be sent';
      }
    }
  }

  out.via = [out.emailed && 'email', out.texted && 'text'].filter(Boolean).join('+') || null;
  if (out.via) {
    await pool.query(`UPDATE "MemberPass" SET "PassSentAt" = CURRENT_TIMESTAMP, "PassSentVia" = $2 WHERE "ID" = $1`, [passId, out.via]);
  }
  return out;
}

// After a sync: Square-billed passes that haven't gone out yet, each tried
// at most 3 times (counted before sending, so a crash can't loop).
// Only active (or past-due) members: someone who already cancelled or
// paused doesn't get an unprompted welcome; staff can still Send pass.
export async function sendPendingPasses(pool, deps) {
  const pending = (await pool.query(`
    SELECT "ID" FROM "MemberPass"
     WHERE "Source" = 'square' AND "PassSentAt" IS NULL AND "PassSendTries" < $1 AND "Status" IN ('active', 'past_due')
       AND ("HolderEmail" IS NOT NULL OR "HolderPhone" IS NOT NULL)
     ORDER BY "ID" LIMIT 50`, [MAX_AUTO_TRIES])).rows;
  const result = { sent: 0, notSent: 0 };
  for (const { ID } of pending) {
    await pool.query(`UPDATE "MemberPass" SET "PassSendTries" = "PassSendTries" + 1 WHERE "ID" = $1`, [ID]);
    try {
      const r = await sendMemberPass(pool, ID, deps);
      if (r.via) result.sent++; else result.notSent++;
    } catch (error) {
      console.error(`Member pass ${ID}: not sent:`, error.message);
      result.notSent++;
    }
  }
  return result;
}
// ---- END MEMBER PASS DELIVERY ----
