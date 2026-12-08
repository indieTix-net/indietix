// ---- NATIVE EVENTS (nightly sync + drift check) ----
// After this job has cleaned up Square (past showtimes removed, finished
// items archived), bring the venue's own event records in line with it and
// report anything changed in Square by hand. Tables come from
// clientSetup-Teardown's 2026-11-20 migration; see NATIVE_EVENTS_PLAN.md.
//
// Updates IndieTix's records (never Square):
//  - showings more than 5 hours past (the same grace this job gives Square)
//    -> 'expired'; their showtime links closed once Square no longer has them
//  - events whose Square item is archived -> 'archived'
// Reports, without changing anything (SHOWTIME_DRIFT, alarm
// <prefix>-showtime-out-of-sync):
//  - a showtime on the item's Square list that IndieTix doesn't know
//    (added in Square instead of on the Showtimes page)
//  - an upcoming on-sale showtime missing from Square (deleted there by hand)
//  - a showtime renamed in Square
//  - an item deleted from Square, or unarchived there while IndieTix has it
//    archived
//  - an item that's no longer a ticket item in Square (its UseQRCode turned
//    off while it's not archived; 2026-12-08): reported alone, pointing at
//    the Showtimes page's Remove from IndieTix, which keeps the Square item
//  - the item's name, description or poster changed in Square (2026-11-23;
//    the Showtimes page edits them in both places). The poster is only
//    checked once IndieTix knows which image it is (an IMAGE link).
// A venue database without the tables is skipped quietly.
//
// Once a day, not every run (2026-12-08): this job runs every 30 minutes,
// so an unfixed difference used to be logged, alarm and send an alarm
// email every run (100+ emails for two hand-edited items). Each difference
// is now recorded in ShowtimeDriftNotice and reported (SHOWTIME_DRIFT line,
// so the alarm, plus summary.reported, which the handler emails to the
// venue with the details) when first seen and again once a day while it
// lasts; its row is removed once it's fixed. A venue without the table
// reports every run, as before.
import pg from 'pg';
import * as squareApi from 'square-api-lib';

const { Client } = pg;
const UNDEFINED_TABLE = '42P01';
const PAST_GRACE = `((NOW() AT TIME ZONE 'America/Chicago') - INTERVAL '5 hours')`;
const CHICAGO_NOW = `(NOW() AT TIME ZONE 'America/Chicago')`;
// A little under a day, so the reminder lands on the same run each day
// (runs are 30 minutes apart; exactly 24 hours could slip to the next one).
const REMIND_AFTER = `INTERVAL '1435 minutes'`;

async function batchRetrieve(accessToken, ids) {
  const objects = new Map();
  for (let i = 0; i < ids.length; i += 1000) {
    const response = await squareApi.squareFetch(accessToken, '/v2/catalog/batch-retrieve', {
      method: 'POST',
      body: JSON.stringify({ object_ids: ids.slice(i, i + 1000) })
    });
    if (!response.ok) throw new Error(`Square batch-retrieve: ${response.status} ${await response.text()}`);
    const body = await response.json();
    for (const o of body.objects || []) objects.set(o.id, o);
  }
  return objects;
}

// Same text, ignoring how whitespace and line breaks came back (as in
// QRScanner's native-events.mjs sameText).
function sameText(a, b) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

/**
 * Is UseQRCode (the venue's USE_QR_CODE name) on for this Square item, on
 * the item or any variation? The same test this job uses to find ticket
 * items (filterItemsByCustomAttribute in index.mjs).
 */
export function isTicketItem(item, attributeName = 'UseQRCode') {
  const on = (values) => Object.values(values || {}).some((a) => a?.name === attributeName && a?.boolean_value === true);
  return on(item?.custom_attribute_values) || (item?.item_data?.variations || []).some((v) => on(v?.custom_attribute_values));
}

/** Name, description and poster changed on the Square item by hand. */
export function detailsDrift(event, itemData) {
  const found = [];
  if (itemData.name !== undefined && itemData.name !== event.Title) {
    found.push(`its name was changed in Square to "${itemData.name}"`);
  }
  const description = itemData.description_plaintext ?? itemData.description ?? '';
  if (!sameText(description, event.Description)) found.push('its description was changed in Square');
  if (event.ImageID && (itemData.image_ids?.[0] || null) !== event.ImageID) found.push('its poster was changed in Square');
  return found;
}

/**
 * @param {object} dbConfig connection settings for the venue's own database
 * @param {string} accessToken the venue's Square token
 * @param {string} clientId for log lines
 * @param {{ useQrAttribute?: string }} [options] the venue's USE_QR_CODE name
 * @returns {Promise<{ skipped?: string, showingsExpired: number, linksClosed: number, eventsArchived: number, drift: string[] }>}
 */
export async function syncNativeEvents(dbConfig, accessToken, clientId, { useQrAttribute = 'UseQRCode' } = {}) {
  const summary = { showingsExpired: 0, linksClosed: 0, eventsArchived: 0, drift: [], reported: [] };
  const found = [];
  const db = new Client(dbConfig);
  await db.connect();
  try {
    let events;
    try {
      events = (await db.query(`
        SELECT e."ID", e."Title", e."Status", e."Description",
               MAX(l."ExternalID") FILTER (WHERE l."ExternalType" = 'ITEM') AS "ItemID",
               MAX(l."ExternalID") FILTER (WHERE l."ExternalType" = 'MODIFIER_LIST') AS "ListID",
               MAX(l."ExternalID") FILTER (WHERE l."ExternalType" = 'IMAGE') AS "ImageID"
        FROM "Event" e
        JOIN "ExternalCatalogLink" l ON l."EntityType" = 'event' AND l."EntityID" = e."ID" AND l."Provider" = 'square' AND l."DeletedAt" IS NULL
        WHERE e."Status" IN ('active', 'archived')
        GROUP BY e."ID"`)).rows;
    } catch (error) {
      if (error.code === UNDEFINED_TABLE) return { ...summary, skipped: 'no native event tables' };
      throw error;
    }

    // 1. Past showings -> expired (whatever Square says).
    summary.showingsExpired = (await db.query(
      `UPDATE "Showing" SET "Status" = 'expired' WHERE "Status" IN ('on_sale', 'sold_out') AND "StartsAt" < ${PAST_GRACE}`)).rowCount;
    if (events.length === 0) {
      await settleDrift(db, found, clientId, summary);
      return summary;
    }

    const ids = [...new Set(events.flatMap((e) => [e.ItemID, e.ListID]).filter(Boolean))];
    const square = await batchRetrieve(accessToken, ids);

    const showings = (await db.query(`
      SELECT s."ID", s."EventID", s."Label", s."Status", (s."StartsAt" >= ${CHICAGO_NOW}) AS "Upcoming",
             l."ExternalID", l."DeletedAt"
      FROM "Showing" s
      LEFT JOIN "ExternalCatalogLink" l ON l."EntityType" = 'showing' AND l."EntityID" = s."ID" AND l."ExternalType" = 'MODIFIER' AND l."Provider" = 'square'
      WHERE s."EventID" = ANY($1::int[])`, [events.map((e) => e.ID)])).rows;

    for (const event of events) {
      const drift = (message) => {
        summary.drift.push(`"${event.Title}": ${message}`);
        found.push({ key: `event ${event.ID}: ${message}`, eventId: event.ID, title: event.Title, message });
      };
      const item = event.ItemID ? square.get(event.ItemID) : null;
      if (event.ItemID && !item) { drift('its Square item was deleted in Square'); continue; }
      const archivedInSquare = item?.item_data?.is_archived === true;
      // Not checked on archived items: ones archived before 2026-11-20 lost
      // their custom attributes to an old archive bug.
      if (item && !archivedInSquare && !isTicketItem(item, useQrAttribute)) {
        drift(`it's no longer a ticket item in Square (${useQrAttribute} is off). If it isn't coming back, use Remove from IndieTix on the Showtimes page (the Square item is kept)`);
        continue;
      }

      // 2. Item archived in Square (by this job or by hand) -> event archived.
      if (archivedInSquare && event.Status === 'active') {
        await db.query(`UPDATE "Event" SET "Status" = 'archived', "UpdatedAt" = CURRENT_TIMESTAMP WHERE "ID" = $1 AND "Status" = 'active'`, [event.ID]);
        summary.eventsArchived += 1;
      } else if (!archivedInSquare && event.Status === 'archived') {
        drift('its Square item was unarchived in Square, but IndieTix has it archived');
      }
      if (item) {
        for (const message of detailsDrift(event, item.item_data || {})) drift(message);
      }

      const list = event.ListID ? square.get(event.ListID) : null;
      const inSquare = new Map((list?.modifier_list_data?.modifiers || []).map((m) => [m.id, m.modifier_data?.name || '']));
      const mine = showings.filter((s) => s.EventID === event.ID);
      const everLinked = new Set(mine.map((s) => s.ExternalID).filter(Boolean));

      for (const s of mine) {
        if (!s.ExternalID || s.DeletedAt) continue;
        if (!inSquare.has(s.ExternalID)) {
          // 3. Gone from Square: expected once it's past (this job removed it).
          if (s.Status === 'expired' || !s.Upcoming) {
            await db.query(
              `UPDATE "ExternalCatalogLink" SET "DeletedAt" = CURRENT_TIMESTAMP, "DeletedReason" = 'expired' WHERE "Provider" = 'square' AND "ExternalID" = $1 AND "DeletedAt" IS NULL`,
              [s.ExternalID]);
            summary.linksClosed += 1;
          } else if (s.Status === 'on_sale') {
            drift(`showtime "${s.Label}" was removed from Square, but IndieTix still has it on sale`);
          }
        } else if (inSquare.get(s.ExternalID) !== s.Label && s.Upcoming) {
          drift(`showtime "${s.Label}" was renamed in Square to "${inSquare.get(s.ExternalID)}"`);
        }
      }
      if (!archivedInSquare) {
        for (const [modifierId, name] of inSquare) {
          if (!everLinked.has(modifierId)) drift(`showtime "${name}" is in Square but not in IndieTix (added in Square)`);
        }
      }
    }
    await settleDrift(db, found, clientId, summary);
    return summary;
  } finally {
    await db.end().catch(() => {});
  }
}
// Which of this run's differences to report now: new ones, and ones last
// reported a day ago. Forgets fixed ones. Logs SHOWTIME_DRIFT (the alarm's
// marker) only for those, and fills summary.reported.
async function settleDrift(db, found, clientId, summary) {
  const unique = [...new Map(found.map((f) => [f.key, f])).values()];
  let due = unique;
  try {
    await db.query(`DELETE FROM "ShowtimeDriftNotice" WHERE NOT ("Message" = ANY($1::text[]))`, [unique.map((f) => f.key)]);
    if (unique.length) {
      const now = new Set((await db.query(`
        INSERT INTO "ShowtimeDriftNotice" ("Message", "EventID")
        SELECT * FROM unnest($1::text[], $2::int[])
        ON CONFLICT ("Message") DO UPDATE SET "LastNotifiedAt" = CURRENT_TIMESTAMP
          WHERE "ShowtimeDriftNotice"."LastNotifiedAt" <= CURRENT_TIMESTAMP - ${REMIND_AFTER}
        RETURNING "Message"`, [unique.map((f) => f.key), unique.map((f) => f.eventId)])).rows.map((r) => r.Message));
      due = unique.filter((f) => now.has(f.key));
    }
  } catch (error) {
    // Older venue database (no table) or a failed write: report everything,
    // as before, rather than staying quiet.
    if (error.code !== UNDEFINED_TABLE) console.warn(`Showtime differences for ${clientId}: couldn't check which were already reported (${error.message}); reporting all of them.`);
  }
  for (const f of due) {
    console.error(`SHOWTIME_DRIFT: ${clientId}: event ${f.eventId} "${f.title}": ${f.message}. Fix it on the Showtimes page (or undo the change in Square).`);
  }
  summary.reported = due.map((f) => `"${f.title}": ${f.message}`);
  const quiet = unique.length - due.length;
  if (quiet) console.log(`Showtime differences for ${clientId}: ${quiet} still open, already reported in the last day.`);
}

// ---- SHOWTIME DIFFERENCES EMAIL ----
// The alarm email only says the alarm went off; this one says what's
// different. Sent by the handler to the venue's contact email and
// OWNER_BCC_EMAIL, from its SENDER_EMAIL (like DailyPg's delivery alerts).
const cleanHeader = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim();
const encodeHeader = (value) => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`);

/**
 * @param {{ clientId: string, configuration?: object, contactEmail?: string }} client
 * @param {string[]} reported summary.reported
 * @returns {null | { clientId: string, skipped: string } | { clientId: string, from: string, to: string[], raw: string }}
 */
export function buildDriftEmail(client, reported) {
  if (!reported?.length) return null;
  const { clientId, configuration = {}, contactEmail } = client;
  const from = cleanHeader(configuration.SENDER_EMAIL);
  const to = [...new Set([contactEmail, configuration.OWNER_BCC_EMAIL].map(cleanHeader).filter((e) => e.includes('@')))];
  if (!from || !to.length) return { clientId, skipped: `no ${!from ? 'SENDER_EMAIL' : 'contact email'} to send it to` };
  const venue = cleanHeader(configuration.WEB_HEADER_COMPANY || configuration.THEATER_NAME || clientId);
  const site = cleanHeader(configuration.STATIC_WEBSITE_URL).replace(/\/+$/, '');
  const text = [
    `IndieTix's showtime check found ${reported.length === 1 ? 'a difference' : 'differences'} between Square and IndieTix at ${venue}:`,
    '',
    ...reported.map((r) => `  - ${r}`),
    '',
    'These were changed in Square by hand. Tickets already sold are not affected.',
    `To fix: make the event match on the Showtimes page${site ? ` (${site}/showtimes.html)` : ''}, or undo the change in Square.`,
    '',
    'You will get this once a day for each difference until it matches.',
    '',
    `Venue ID: ${clientId}`
  ].join('\n');
  const raw = [
    `From: ${from}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeader(`IndieTix: showtimes out of sync with Square at ${venue}`)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text
  ].join('\r\n');
  return { clientId, from, to, raw };
}
// ---- END SHOWTIME DIFFERENCES EMAIL ----
// ---- END NATIVE EVENTS ----
