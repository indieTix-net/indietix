import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEventPages, isoWithOffset, postalAddress, plainText, slugify, jsonLd, showingEventData, KEEP_PAST_DAYS, sitemapXml, robotsTxt
} from '../src/utils/event-pages.mjs';

// A made-up venue (not any real one).
const VENUE = {
  name: 'Example Cinema',
  address: '12 Main Street, Springfield, ST 12345',
  siteUrl: 'https://example.indietix.net',
  logoUrl: 'https://example.indietix.net/venue-logos/EX1/logo.png'
};

const NOW = Date.parse('2026-12-01T18:00:00Z'); // Dec 1, noon Chicago

function movie(overrides = {}) {
  return {
    id: 1,
    kind: 'movie',
    title: 'The Night Train (1931)',
    description: 'A <b>restored</b> print.<br>Silent, with live piano.',
    posterUrl: 'https://cdn.example.com/poster.jpg',
    ticketUrl: 'https://store.example.com/product/the-night-train/1',
    ticketTypes: [{ name: 'Adult', priceCents: 1250 }, { name: 'Child', priceCents: 1000 }],
    showings: [
      { id: 11, startsAt: '2026-12-05 19:00:00', room: 'Main', descriptors: '', status: 'on_sale' },
      { id: 12, startsAt: '2026-12-06 14:30:00', room: 'Little', descriptors: 'Open Caption', status: 'sold_out' }
    ],
    ...overrides
  };
}

const ldBlocks = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));

// ---- time ----

test('start times carry the Chicago offset for that date (both daylight-saving changes)', () => {
  assert.equal(isoWithOffset('2026-12-05 19:00:00'), '2026-12-05T19:00:00-06:00');
  assert.equal(isoWithOffset('2026-07-04 21:15:00'), '2026-07-04T21:15:00-05:00');
  // 2026: CDT starts Sun Mar 8, ends Sun Nov 1
  assert.equal(isoWithOffset('2026-03-07 19:00:00'), '2026-03-07T19:00:00-06:00');
  assert.equal(isoWithOffset('2026-03-08 19:00:00'), '2026-03-08T19:00:00-05:00');
  assert.equal(isoWithOffset('2026-10-31 23:30:00'), '2026-10-31T23:30:00-05:00');
  assert.equal(isoWithOffset('2026-11-01 19:00:00'), '2026-11-01T19:00:00-06:00');
  assert.equal(isoWithOffset('not a time'), null);
});

// ---- helpers ----

test('addresses split into PostalAddress parts, others pass through as one line', () => {
  assert.deepEqual(postalAddress('644 Example Ave, Lawrence, KS 66044'), {
    '@type': 'PostalAddress', streetAddress: '644 Example Ave', addressLocality: 'Lawrence',
    addressRegion: 'KS', postalCode: '66044', addressCountry: 'US'
  });
  assert.equal(postalAddress('Somewhere odd').streetAddress, 'Somewhere odd');
  assert.equal(postalAddress(''), null);
});

test('descriptions become plain text and are shortened at a word', () => {
  assert.equal(plainText('A <b>restored</b> print.<br>Silent &amp; loud.'), 'A restored print.\nSilent & loud.');
  const long = plainText('word '.repeat(300), 50);
  assert.ok(long.length <= 51 && long.endsWith('…'));
});

test('slugs are plain lowercase words', () => {
  assert.equal(slugify('The Night Train (1931)'), 'the-night-train-1931');
  assert.equal(slugify('Amélie & Friends!'), 'amelie-and-friends');
  assert.equal(slugify('!!!'), 'event');
});

test('event data cannot break out of its script tag', () => {
  const out = jsonLd({ description: '</script><script>alert(1)</script> & more' });
  assert.ok(!out.includes('</script>') && !out.includes('<') && !out.includes('&'));
  assert.equal(JSON.parse(out).description, '</script><script>alert(1)</script> & more');
});

// ---- pages ----

test('builds a list page, a show page, one page per showing and a sitemap', () => {
  const { files, showingPages } = buildEventPages({ venue: VENUE, events: [movie()], now: NOW });
  assert.deepEqual(Object.keys(files).sort(), [
    'events/index.html',
    'events/sitemap.xml',
    'events/the-night-train-1931/2026-12-05-1900.html',
    'events/the-night-train-1931/2026-12-06-1430.html',
    'events/the-night-train-1931/index.html',
    'robots.txt'
  ]);
  assert.equal(showingPages, 2);
});

test('each showing page has exactly one Event; list and show pages have none', () => {
  const { files } = buildEventPages({ venue: VENUE, events: [movie()], now: NOW });
  assert.equal(ldBlocks(files['events/index.html']).length, 0);
  assert.equal(ldBlocks(files['events/the-night-train-1931/index.html']).length, 0);
  const [ev] = ldBlocks(files['events/the-night-train-1931/2026-12-05-1900.html']);
  assert.equal(ldBlocks(files['events/the-night-train-1931/2026-12-05-1900.html']).length, 1);
  assert.equal(ev['@type'], 'Event');
  assert.equal(ev.name, 'The Night Train (1931)');
  assert.equal(ev.startDate, '2026-12-05T19:00:00-06:00');
  assert.equal(ev.eventStatus, 'https://schema.org/EventScheduled');
  assert.equal(ev.location.name, 'Example Cinema');
  assert.equal(ev.location.address.addressLocality, 'Springfield');
  assert.equal(ev.description, 'A restored print.\nSilent, with live piano.');
  assert.deepEqual(ev.image, ['https://cdn.example.com/poster.jpg']);
  assert.deepEqual(ev.offers, {
    '@type': 'Offer', price: '10.00', priceCurrency: 'USD',
    availability: 'https://schema.org/InStock', url: 'https://store.example.com/product/the-night-train/1'
  });
  assert.equal(ev.url, 'https://example.indietix.net/events/the-night-train-1931/2026-12-05-1900.html');
});

test('the ticket link is a visible, clickable link on the showing page', () => {
  const { files } = buildEventPages({ venue: VENUE, events: [movie()], now: NOW });
  assert.match(files['events/the-night-train-1931/2026-12-05-1900.html'],
    /<a class="buy" href="https:\/\/store\.example\.com\/product\/the-night-train\/1">Buy tickets<\/a>/);
});

test('sold out: data says SoldOut, page says so and has no buy button; extras join the name', () => {
  const { files } = buildEventPages({ venue: VENUE, events: [movie()], now: NOW });
  const html = files['events/the-night-train-1931/2026-12-06-1430.html'];
  const [ev] = ldBlocks(html);
  assert.equal(ev.offers.availability, 'https://schema.org/SoldOut');
  assert.equal(ev.name, 'The Night Train (1931) (Open Caption)');
  assert.match(html, /Sold out/);
  assert.doesNotMatch(html, /class="buy"/);
});

test('a showing at capacity counts as sold out even if still on sale', () => {
  const event = movie();
  const data = showingEventData(VENUE, event, { ...event.showings[0], soldOut: true }, 'https://x/');
  assert.equal(data.offers.availability, 'https://schema.org/SoldOut');
});

test('cancelled: keeps its date, says EventCancelled, no offer, off the list, still in the sitemap so Google sees it', () => {
  const event = movie({ showings: [{ id: 11, startsAt: '2026-12-05 19:00:00', room: 'Main', status: 'cancelled' }] });
  const { files } = buildEventPages({ venue: VENUE, events: [event], now: NOW });
  const html = files['events/the-night-train-1931/2026-12-05-1900.html'];
  const [ev] = ldBlocks(html);
  assert.equal(ev.eventStatus, 'https://schema.org/EventCancelled');
  assert.equal(ev.startDate, '2026-12-05T19:00:00-06:00');
  assert.equal(ev.offers, undefined);
  assert.match(html, /has been cancelled/);
  assert.doesNotMatch(files['events/index.html'], /the-night-train/);
  assert.match(files['events/sitemap.xml'], /2026-12-05-1900\.html/);
});

test(`past showings keep a page for ${KEEP_PAST_DAYS} days, off the list and sitemap; older ones and expired are dropped`, () => {
  const event = movie({
    showings: [
      { id: 1, startsAt: '2026-11-28 19:00:00', status: 'on_sale' },  // 3 days ago
      { id: 2, startsAt: '2026-11-20 19:00:00', status: 'on_sale' },  // 11 days ago
      { id: 3, startsAt: '2026-12-10 19:00:00', status: 'expired' },
      { id: 4, startsAt: '2026-12-12 19:00:00', status: 'on_sale' }
    ]
  });
  const { files } = buildEventPages({ venue: VENUE, events: [event], now: NOW });
  const past = files['events/the-night-train-1931/2026-11-28-1900.html'];
  assert.ok(past);
  assert.match(past, /already happened/);
  assert.doesNotMatch(past, /class="buy"/);
  assert.equal(files['events/the-night-train-1931/2026-11-20-1900.html'], undefined);
  assert.equal(files['events/the-night-train-1931/2026-12-10-1900.html'], undefined);
  assert.doesNotMatch(files['events/sitemap.xml'], /2026-11-28/);
  assert.match(files['events/sitemap.xml'], /2026-12-12-1900\.html/);
});

test('an event with nothing left gets no pages; the list says nothing is scheduled', () => {
  const event = movie({ showings: [{ id: 1, startsAt: '2026-10-01 19:00:00', status: 'on_sale' }] });
  const { files } = buildEventPages({ venue: VENUE, events: [event], now: NOW });
  assert.deepEqual(Object.keys(files).sort(), ['events/index.html', 'events/sitemap.xml', 'robots.txt']);
  assert.match(files['events/index.html'], /Nothing scheduled/);
});

test('same title twice and two showings at the same minute get distinct addresses', () => {
  const a = movie({ id: 1, showings: [
    { id: 21, startsAt: '2026-12-05 19:00:00', room: 'Main', status: 'on_sale' },
    { id: 22, startsAt: '2026-12-05 19:00:00', room: 'Little', status: 'on_sale' }
  ] });
  const b = movie({ id: 2 });
  const { files } = buildEventPages({ venue: VENUE, events: [b, a], now: NOW });
  assert.ok(files['events/the-night-train-1931/2026-12-05-1900.html']);
  assert.ok(files['events/the-night-train-1931/2026-12-05-1900-22.html']);
  assert.ok(files['events/the-night-train-1931-2/index.html']);
});

test('the list is ordered by next showing and the sitemap lists upcoming pages', () => {
  const later = movie({ id: 1, title: 'Later Film', showings: [{ id: 1, startsAt: '2026-12-20 19:00:00', status: 'on_sale' }] });
  const sooner = movie({ id: 2, title: 'Sooner Film', showings: [{ id: 2, startsAt: '2026-12-02 19:00:00', status: 'on_sale' }] });
  const { files } = buildEventPages({ venue: VENUE, events: [later, sooner], now: NOW });
  const list = files['events/index.html'];
  assert.ok(list.indexOf('Sooner Film') < list.indexOf('Later Film'));
  const urls = [...files['events/sitemap.xml'].matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(urls.sort(), [
    'https://example.indietix.net/events/',
    'https://example.indietix.net/events/later-film/',
    'https://example.indietix.net/events/later-film/2026-12-20-1900.html',
    'https://example.indietix.net/events/sooner-film/',
    'https://example.indietix.net/events/sooner-film/2026-12-02-1900.html'
  ]);
});

test('venue and show text is escaped everywhere', () => {
  const venue = { ...VENUE, name: 'Bad <Venue> & "Co"' };
  const event = movie({ title: '<img src=x onerror=alert(1)>', description: '<script>alert(1)</script>' });
  const { files } = buildEventPages({ venue, events: [event], now: NOW });
  for (const [path, body] of Object.entries(files)) {
    assert.doesNotMatch(body, /<img src=x/, path);
    assert.doesNotMatch(body, /<script>alert/, path);
  }
  assert.match(files['events/index.html'], /Bad &lt;Venue&gt; &amp; &quot;Co&quot;/);
});

test('no ticket link: no buy button and no offers.url, price still given', () => {
  const { files } = buildEventPages({ venue: VENUE, events: [movie({ ticketUrl: '' })], now: NOW });
  const html = files['events/the-night-train-1931/2026-12-05-1900.html'];
  assert.doesNotMatch(html, /class="buy"/);
  const [ev] = ldBlocks(html);
  assert.equal(ev.offers.price, '10.00');
  assert.equal(ev.offers.url, undefined);
});

test('free shows say Free and price 0.00', () => {
  const event = movie({ ticketTypes: [{ name: 'Regular', priceCents: 0 }] });
  const { files } = buildEventPages({ venue: VENUE, events: [event], now: NOW });
  const html = files['events/the-night-train-1931/2026-12-05-1900.html'];
  assert.match(html, /Regular Free/);
  assert.equal(ldBlocks(html)[0].offers.price, '0.00');
});

// ---- SITEMAP DATES + ROBOTS ----
test('sitemap entries carry their page path; sitemapXml adds lastmod when given', () => {
  const { files, sitemapEntries } = buildEventPages({ venue: VENUE, events: [movie()], now: NOW });
  for (const e of sitemapEntries) assert.ok(e.path in files, `${e.path} is a built page`);
  assert.equal(sitemapEntries[0].path, 'events/index.html');
  assert.doesNotMatch(files['events/sitemap.xml'], /lastmod/, 'the builder alone has no dates');
  const xml = sitemapXml([{ loc: 'https://x.example/events/', lastmod: '2026-12-14T10:00:00Z' }, { loc: 'https://x.example/events/a&b/' }]);
  assert.match(xml, /<url><loc>https:\/\/x\.example\/events\/<\/loc><lastmod>2026-12-14T10:00:00Z<\/lastmod><\/url>/);
  assert.match(xml, /<url><loc>https:\/\/x\.example\/events\/a&amp;b\/<\/loc><\/url>/);
});

test('robots.txt allows everything and names the venue sitemap', () => {
  assert.equal(robotsTxt('https://marquee.indietix.net/'), 'User-agent: *\nAllow: /\n\nSitemap: https://marquee.indietix.net/events/sitemap.xml\n');
});
