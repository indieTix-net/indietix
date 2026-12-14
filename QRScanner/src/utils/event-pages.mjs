// ---- PUBLIC EVENT PAGES ----
// Builds a venue's public event pages from its native events (Event,
// TicketType, Showing): plain HTML anyone can read, with schema.org Event
// data (JSON-LD) Google uses for its event listings. See EVENT_PAGES_PLAN.md.
//
// Google's rules this follows (developers.google.com/search/docs/appearance/
// structured-data/event, checked 2026-11-28):
//   - one Event per performance, and each on its own page. So every showing
//     gets a page with exactly one Event; the show page and the list page
//     are for people and carry no event data.
//   - startDate with its UTC offset (StartsAt is Chicago wall-clock).
//   - offers.url must be a clickable link on the page to where that show's
//     tickets are sold.
//   - a cancelled showing keeps its date and says EventCancelled.
//
// Pure: no database, S3 or clock reads. The caller passes `now` and gets
// back { files: { path: body } } with paths relative to the venue's folder
// (venue-sites/<name>/), e.g. "events/chronovisor-2026/index.html".

export const EVENT_PAGES_FOLDER = 'events/';
export const DEFAULT_TIME_ZONE = 'America/Chicago';
// Showing pages stay up this long after the show (a click from an old
// search result still lands somewhere), then the next rebuild drops them.
export const KEEP_PAST_DAYS = 7;

const DESCRIPTION_LIMIT = 600;

// ---- text helpers ----

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// JSON inside <script type="application/ld+json">: escape anything that
// could end the script element or confuse an HTML parser.
export function jsonLd(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// Square descriptions can carry a little HTML; pages show plain text.
export function plainText(value, limit = DESCRIPTION_LIMIT) {
  const text = String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trim()}…`;
}

export function slugify(title) {
  const slug = String(title ?? '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug || 'event';
}

// ---- time ----

// 'YYYY-MM-DD HH:MM[:SS]' (StartsAt::text) -> its parts, or null.
export function parseWallClock(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value ?? ''));
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return { year: +y, month: +mo, day: +d, hour: +h, minute: +mi, second: +(s || 0) };
}

const offsetFormatters = new Map();
function offsetMinutesAt(utcMs, timeZone) {
  if (!offsetFormatters.has(timeZone)) {
    offsetFormatters.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }));
  }
  const name = offsetFormatters.get(timeZone).formatToParts(new Date(utcMs)).find(p => p.type === 'timeZoneName').value;
  const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name);
  if (!m || !m[1]) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

// The UTC offset (minutes) in force at a wall-clock time in timeZone.
export function wallClockOffset(parts, timeZone = DEFAULT_TIME_ZONE) {
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  // Guess with the offset at that instant read as UTC, then correct once:
  // right everywhere except inside the spring-forward gap (2-3 AM).
  const first = offsetMinutesAt(asUtc, timeZone);
  return offsetMinutesAt(asUtc - first * 60000, timeZone);
}

// '2026-12-05 19:00:00' -> '2026-12-05T19:00:00-06:00'
export function isoWithOffset(wallClock, timeZone = DEFAULT_TIME_ZONE) {
  const p = parseWallClock(wallClock);
  if (!p) return null;
  const offset = wallClockOffset(p, timeZone);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const pad = n => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function utcMillis(wallClock, timeZone = DEFAULT_TIME_ZONE) {
  const iso = isoWithOffset(wallClock, timeZone);
  return iso ? Date.parse(iso) : NaN;
}

// Wall-clock parts are formatted as UTC so no time zone conversion happens.
const dateFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const shortDateFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
function wallDate(wallClock) {
  const p = parseWallClock(wallClock);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute));
}
export const formatDate = w => dateFormat.format(wallDate(w));
export const formatShortDate = w => shortDateFormat.format(wallDate(w));
export const formatTime = w => timeFormat.format(wallDate(w));

function showingFileName(wallClock) {
  const p = parseWallClock(wallClock);
  const pad = n => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}`;
}

// ---- money + address ----

export function formatPrice(cents) {
  if (!Number.isFinite(cents)) return '';
  if (cents === 0) return 'Free';
  return `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;
}

// "644 Massachusetts St, Lawrence, KS 66044" -> PostalAddress parts; any
// other shape is passed through as one line, which Google also accepts.
export function postalAddress(address) {
  const text = String(address ?? '').trim();
  if (!text) return null;
  const m = /^(.+?),\s*([^,]+?),\s*([A-Za-z]{2})\.?\s+(\d{5}(?:-\d{4})?)(?:,\s*(USA|US|United States))?$/i.exec(text);
  if (!m) return { '@type': 'PostalAddress', streetAddress: text, addressCountry: 'US' };
  return {
    '@type': 'PostalAddress',
    streetAddress: m[1].trim(),
    addressLocality: m[2].trim(),
    addressRegion: m[3].toUpperCase(),
    postalCode: m[4],
    addressCountry: 'US'
  };
}

// ---- the data ----

/**
 * @typedef {object} Venue
 * @property {string} name        shown name (WEB_HEADER_COMPANY)
 * @property {string} address     one line, LEGAL_ADDRESS
 * @property {string} siteUrl     https://<name>.indietix.net (no trailing slash)
 * @property {string} [logoUrl]
 * @property {string} [timeZone]  default America/Chicago
 *
 * @typedef {object} PageEvent
 * @property {number} id
 * @property {'movie'|'event'} kind
 * @property {string} title
 * @property {string} [description]
 * @property {string} [posterUrl]
 * @property {string} [ticketUrl]   where this show's tickets are sold
 * @property {{name: string, priceCents: number}[]} ticketTypes
 * @property {PageShowing[]} showings
 *
 * @typedef {object} PageShowing
 * @property {number} id
 * @property {string} startsAt     Chicago wall-clock 'YYYY-MM-DD HH:MM:SS'
 * @property {string} [room]       Showing.Venue
 * @property {string} [descriptors] Showing.Descriptors ("Open Caption, 21+")
 * @property {'on_sale'|'sold_out'|'cancelled'|'expired'} status
 * @property {boolean} [soldOut]   sold to capacity (caller works it out)
 */

const showingName = (event, showing) => {
  const extra = String(showing.descriptors || '').trim();
  return extra ? `${event.title} (${extra})` : event.title;
};

function lowestPrice(event) {
  const prices = (event.ticketTypes || []).map(t => t.priceCents).filter(Number.isFinite);
  return prices.length ? Math.min(...prices) : null;
}

const isSoldOut = s => s.status === 'sold_out' || s.soldOut === true;

export function showingEventData(venue, event, showing, pageUrl) {
  const timeZone = venue.timeZone || DEFAULT_TIME_ZONE;
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: showingName(event, showing),
    startDate: isoWithOffset(showing.startsAt, timeZone),
    eventStatus: showing.status === 'cancelled' ? 'https://schema.org/EventCancelled' : 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    location: { '@type': 'Place', name: venue.name },
    organizer: { '@type': 'Organization', name: venue.name, url: venue.siteUrl },
    url: pageUrl
  };
  const address = postalAddress(venue.address);
  if (address) data.location.address = address;
  const description = plainText(event.description);
  if (description) data.description = description;
  if (event.posterUrl) data.image = [event.posterUrl];
  const price = lowestPrice(event);
  if (showing.status !== 'cancelled' && price !== null) {
    data.offers = {
      '@type': 'Offer',
      price: (price / 100).toFixed(2),
      priceCurrency: 'USD',
      availability: isSoldOut(showing) ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock'
    };
    if (event.ticketUrl) data.offers.url = event.ticketUrl;
  }
  return data;
}

// ---- HTML ----

const STYLE = `
:root{--bg:#faf8f5;--card:#fff;--text:#1d1a17;--muted:#6b635b;--line:#e6e0d8;--accent:#8b1e2d;--accent-text:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#141210;--card:#1e1b18;--text:#f1ece6;--muted:#a79e94;--line:#34302b;--accent:#c23a4d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}header,main,footer{max-width:960px;margin:0 auto;padding:16px}
header{display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--line)}
header img{max-height:48px;max-width:160px}header a{text-decoration:none;color:var(--text);font-weight:600}
h1{font-size:1.75rem;line-height:1.2;margin:16px 0 8px}h2{font-size:1.2rem;margin:24px 0 8px}
.muted{color:var(--muted)}.show{display:flex;gap:20px;flex-wrap:wrap}
.poster{width:220px;max-width:100%;border-radius:6px;align-self:flex-start}
.info{flex:1;min-width:240px}.desc{white-space:pre-line}
ul.times{list-style:none;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:8px}
ul.times a,ul.times span{display:inline-block;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);text-decoration:none;color:var(--text)}
.tag{font-size:.8rem;color:var(--muted)}.out{text-decoration:line-through}
.buy{display:inline-block;margin:12px 0;padding:10px 18px;border-radius:6px;background:var(--accent);color:var(--accent-text);text-decoration:none;font-weight:600}
.notice{padding:10px 14px;border-radius:6px;border:1px solid var(--accent);margin:12px 0}
.list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));gap:16px;padding:0;list-style:none}
.list li{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;display:flex;gap:12px}
.list img{width:80px;border-radius:4px;align-self:flex-start}.list h2{margin:0 0 4px;font-size:1.05rem}
footer{border-top:1px solid var(--line);font-size:.85rem;color:var(--muted)}
`.trim();

function page({ venue, title, description, canonical, body, eventData }) {
  const logo = venue.logoUrl
    ? `<img src="${escapeHtml(venue.logoUrl)}" alt="${escapeHtml(venue.name)}">`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${description ? `<meta name="description" content="${escapeHtml(description)}">\n` : ''}<link rel="canonical" href="${escapeHtml(canonical)}">
<style>${STYLE}</style>
${eventData ? `<script type="application/ld+json">${jsonLd(eventData)}</script>\n` : ''}</head>
<body>
<header><a href="${escapeHtml(venue.siteUrl)}/events/">${logo}<span>${escapeHtml(venue.name)}</span></a></header>
<main>
${body}
</main>
<footer>${escapeHtml(venue.name)}${venue.address ? ` · ${escapeHtml(venue.address)}` : ''}</footer>
</body>
</html>
`;
}

const priceList = event => (event.ticketTypes || [])
  .filter(t => Number.isFinite(t.priceCents))
  .map(t => `${escapeHtml(t.name)} ${escapeHtml(formatPrice(t.priceCents))}`)
  .join(' · ');

function buyButton(event, showing) {
  if (showing && showing.status === 'cancelled') return '';
  if (showing && isSoldOut(showing)) return '<p class="notice">Sold out</p>';
  if (!event.ticketUrl) return '';
  return `<a class="buy" href="${escapeHtml(event.ticketUrl)}">Buy tickets</a>`;
}

function timeChip(showing, href) {
  const label = `${escapeHtml(formatShortDate(showing.startsAt))}, ${escapeHtml(formatTime(showing.startsAt))}`;
  const extra = [showing.room, showing.descriptors].filter(Boolean).map(escapeHtml).join(' · ');
  const state = showing.status === 'cancelled' ? ' (cancelled)' : isSoldOut(showing) ? ' (sold out)' : '';
  const cls = state ? ' class="out"' : '';
  return `<li><a href="${escapeHtml(href)}"${cls}>${label}${state}${extra ? `<br><span class="tag">${extra}</span>` : ''}</a></li>`;
}

function showingPage(venue, event, showing, eventUrl, pageUrl, upcoming) {
  const name = showingName(event, showing);
  const when = `${formatDate(showing.startsAt)} at ${formatTime(showing.startsAt)}`;
  const description = plainText(event.description, 160);
  const status = showing.status === 'cancelled'
    ? '<p class="notice">This showing has been cancelled.</p>'
    : !upcoming ? '<p class="notice">This showing has already happened.</p>' : '';
  const body = `<div class="show">
${event.posterUrl ? `<img class="poster" src="${escapeHtml(event.posterUrl)}" alt="${escapeHtml(event.title)} poster">` : ''}
<div class="info">
<h1>${escapeHtml(name)}</h1>
<p><strong>${escapeHtml(when)}</strong><br>${escapeHtml(venue.name)}${showing.room ? `, ${escapeHtml(showing.room)}` : ''}</p>
${status}${upcoming ? buyButton(event, showing) : ''}
${priceList(event) ? `<p class="muted">${priceList(event)}</p>` : ''}
${plainText(event.description) ? `<p class="desc">${escapeHtml(plainText(event.description))}</p>` : ''}
<p><a href="${escapeHtml(eventUrl)}">All showtimes for ${escapeHtml(event.title)}</a></p>
</div>
</div>`;
  return page({
    venue,
    title: `${name} · ${formatShortDate(showing.startsAt)} ${formatTime(showing.startsAt)} · ${venue.name}`,
    description: description || `${name} at ${venue.name}, ${when}.`,
    canonical: pageUrl,
    body,
    eventData: showingEventData(venue, event, showing, pageUrl)
  });
}

function eventPage(venue, event, showings, eventUrl) {
  const times = showings.map(s => timeChip(s, s.url)).join('\n');
  const body = `<div class="show">
${event.posterUrl ? `<img class="poster" src="${escapeHtml(event.posterUrl)}" alt="${escapeHtml(event.title)} poster">` : ''}
<div class="info">
<h1>${escapeHtml(event.title)}</h1>
<p class="muted">${escapeHtml(venue.name)}</p>
${buyButton(event, null)}
${priceList(event) ? `<p class="muted">${priceList(event)}</p>` : ''}
${plainText(event.description) ? `<p class="desc">${escapeHtml(plainText(event.description))}</p>` : ''}
<h2>Showtimes</h2>
${times ? `<ul class="times">\n${times}\n</ul>` : '<p class="muted">No upcoming showtimes.</p>'}
</div>
</div>`;
  return page({
    venue,
    title: `${event.title} · ${venue.name}`,
    description: plainText(event.description, 160) || `${event.title} at ${venue.name}.`,
    canonical: eventUrl,
    body
  });
}

function listPage(venue, listed, listUrl) {
  const items = listed.map(({ event, url, showings }) => {
    const next = showings.slice(0, 3).map(s => `${formatShortDate(s.startsAt)} ${formatTime(s.startsAt)}`).join(' · ');
    const more = showings.length > 3 ? ` · +${showings.length - 3} more` : '';
    return `<li>${event.posterUrl ? `<img src="${escapeHtml(event.posterUrl)}" alt="" loading="lazy">` : ''}<div><h2><a href="${escapeHtml(url)}">${escapeHtml(event.title)}</a></h2><p class="tag">${escapeHtml(next + more)}</p></div></li>`;
  }).join('\n');
  const body = `<h1>Upcoming at ${escapeHtml(venue.name)}</h1>
${items ? `<ul class="list">\n${items}\n</ul>` : '<p class="muted">Nothing scheduled right now. Check back soon.</p>'}`;
  return page({
    venue,
    title: `Showtimes and tickets · ${venue.name}`,
    description: `Upcoming movies and events at ${venue.name}.`,
    canonical: listUrl,
    body
  });
}

// ---- SITEMAP DATES + ROBOTS ----
// sitemapXml([{ loc, lastmod? }]): lastmod (an ISO date-time) is when that
// page's content last changed; the publisher (app.mjs syncEventPageFiles)
// fills it in from its manifest, so Google can recrawl only what changed.
// Without it the entry is just <loc>.
export const ROBOTS_FILE = 'robots.txt';
export const SITEMAP_FILE = `${EVENT_PAGES_FOLDER}sitemap.xml`;

export function sitemapXml(entries) {
  const lines = entries.map(e => e.lastmod
    ? `  <url><loc>${escapeHtml(e.loc)}</loc><lastmod>${escapeHtml(e.lastmod)}</lastmod></url>`
    : `  <url><loc>${escapeHtml(e.loc)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${lines}
</urlset>
`;
}

// The venue address's /robots.txt (served from venue-sites/<name>/ by the
// CloudFront Function): everything may be crawled, and here is the sitemap.
export function robotsTxt(siteUrl) {
  return `User-agent: *
Allow: /

Sitemap: ${siteUrl.replace(/\/+$/, '')}/${SITEMAP_FILE}
`;
}
// ---- END SITEMAP DATES + ROBOTS ----

/**
 * Every file of a venue's event pages.
 * @param {{ venue: Venue, events: PageEvent[], now: Date|number }} input
 * @returns {{ files: Record<string, string>, showingPages: number, sitemapEntries: {loc: string, path: string}[] }}
 */
export function buildEventPages({ venue, events, now }) {
  const timeZone = venue.timeZone || DEFAULT_TIME_ZONE;
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const keepAfter = nowMs - KEEP_PAST_DAYS * 86400000;
  const base = `${venue.siteUrl.replace(/\/+$/, '')}/${EVENT_PAGES_FOLDER}`;
  const files = {};
  const listed = [];
  const sitemapEntries = [{ loc: base, path: `${EVENT_PAGES_FOLDER}index.html` }];
  const usedSlugs = new Set();
  let showingPages = 0;

  const sortedEvents = [...events].sort((a, b) => a.id - b.id);
  for (const event of sortedEvents) {
    const showings = (event.showings || [])
      .filter(s => s.status !== 'expired' && parseWallClock(s.startsAt))
      .map(s => ({ ...s, startMs: utcMillis(s.startsAt, timeZone) }))
      .filter(s => s.startMs >= keepAfter)
      .sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    if (!showings.length) continue;

    let slug = slugify(event.title);
    if (usedSlugs.has(slug)) slug = `${slug}-${event.id}`;
    usedSlugs.add(slug);
    const eventUrl = `${base}${slug}/`;

    const usedNames = new Set();
    for (const s of showings) {
      let fileName = showingFileName(s.startsAt);
      if (usedNames.has(fileName)) fileName = `${fileName}-${s.id}`;
      usedNames.add(fileName);
      s.path = `${EVENT_PAGES_FOLDER}${slug}/${fileName}.html`;
      s.url = `${base}${slug}/${fileName}.html`;
    }

    const upcoming = showings.filter(s => s.startMs >= nowMs);
    for (const s of showings) {
      files[s.path] = showingPage(venue, event, s, eventUrl, s.url, s.startMs >= nowMs);
      showingPages++;
      if (s.startMs >= nowMs) sitemapEntries.push({ loc: s.url, path: s.path });
    }
    files[`${EVENT_PAGES_FOLDER}${slug}/index.html`] = eventPage(venue, event, upcoming, eventUrl);

    const listable = upcoming.filter(s => s.status !== 'cancelled');
    if (listable.length) {
      listed.push({ event, url: eventUrl, showings: listable, nextMs: listable[0].startMs });
      sitemapEntries.push({ loc: eventUrl, path: `${EVENT_PAGES_FOLDER}${slug}/index.html` });
    }
  }

  listed.sort((a, b) => a.nextMs - b.nextMs || a.event.title.localeCompare(b.event.title));
  files[`${EVENT_PAGES_FOLDER}index.html`] = listPage(venue, listed, base);
  files[SITEMAP_FILE] = sitemapXml(sitemapEntries);
  files[ROBOTS_FILE] = robotsTxt(venue.siteUrl);
  return { files, showingPages, sitemapEntries };
}
// ---- END PUBLIC EVENT PAGES ----
