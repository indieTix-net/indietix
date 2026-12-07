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

import { MembershipError, allowanceText } from './memberships.mjs';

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

export function passEmail(pass, plan, venueName) {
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

At the door, show the QR code on the pass, on your phone or printed. Staff check the name on it, so it only works for you. It's the same pass for as long as you're a member: keep it.

See you soon,
${venueName}`
  };
}

export const passTextContent = (plan, venueName, url) => `Your ${venueName} member pass (${plan.Name}): ${url}`;

// One pass, now. Returns { emailed, texted, via, emailError, textReason }.
export async function sendMemberPass(pool, passId, deps) {
  const pass = (await pool.query(`SELECT *, "PaidThrough"::text AS "PaidThrough" FROM "MemberPass" WHERE "ID" = $1`, [passId])).rows[0];
  if (!pass) throw new MembershipError(404, 'Membership not found');
  if (pass.Status === 'ended') throw new MembershipError(409, 'This membership has ended');
  if (!pass.HolderEmail && !pass.HolderPhone) throw new MembershipError(409, 'Add the member\'s email or phone first');
  const plan = (await pool.query(`SELECT * FROM "MembershipPlan" WHERE "ID" = $1`, [pass.PlanID])).rows[0];
  if (!plan) throw new MembershipError(409, 'This membership\'s plan is missing');

  const config = deps.config || {};
  const venueName = config.WEB_HEADER_COMPANY || 'the venue';
  const info = passPdfInfo(pass, plan);
  const out = { emailed: false, texted: false, via: null, emailError: null, textReason: null };

  if (pass.HolderEmail) {
    if (!config.SENDER_EMAIL) {
      out.emailError = 'No sender email is set in Client Settings';
    } else {
      try {
        const pdf = await deps.renderPdf(pass.QRCode, info, 'email');
        const { subject, text } = passEmail(pass, plan, venueName);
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

  out.via = [out.emailed && 'email', out.texted && 'text'].filter(Boolean).join('+') || null;
  if (out.via) {
    await pool.query(`UPDATE "MemberPass" SET "PassSentAt" = CURRENT_TIMESTAMP, "PassSentVia" = $2 WHERE "ID" = $1`, [passId, out.via]);
  }
  return out;
}

// After a sync: Square-billed passes that haven't gone out yet, each tried
// at most 3 times (counted before sending, so a crash can't loop).
export async function sendPendingPasses(pool, deps) {
  const pending = (await pool.query(`
    SELECT "ID" FROM "MemberPass"
     WHERE "Source" = 'square' AND "PassSentAt" IS NULL AND "PassSendTries" < $1 AND "Status" <> 'ended'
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
