import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, s3Handlers, resetV2Handlers, squareHandlers, resetSquareHandlers } from './helpers/testServer.mjs';
import { installFakeCatalog } from './helpers/fakeSquareCatalog.mjs';

// Publishing a venue's public event pages (PUBLIC EVENT PAGES in app.mjs)
// to its web-address folder, venue-sites/<name>/events/.

const BUCKET = 'env-qrscanner-static-site';
const SITE = 'venue-sites/testvenue/';
const SHOWTIMES = ['Fri 06-07-2030 7:00 PM (Main Auditorium)', 'Sat 06-08-2030 9:30 PM (Little Theater, Open Caption)'];
let ctx;
let store;
let puts;
let eventId;
// Imported after startTestServer: it swaps in the fake S3 before the app loads.
let rebuildAllEventPages;

before(async () => {
  ctx = await startTestServer({ clientConfig: { SQUARE_LOCATION_ID: 'LOC123', LEGAL_ADDRESS: '12 Main Street, Springfield, ST 12345' } });
  ({ rebuildAllEventPages } = await import('../src/app.mjs'));
});
after(async () => {
  delete process.env.STATIC_SITE_BUCKET;
  delete process.env.VENUE_SITE_DOMAIN;
  await stopTestServer(ctx);
});

async function setConfig(values) {
  await ctx.pgClient.query(`UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb`, [JSON.stringify(values)]);
}

beforeEach(async () => {
  process.env.STATIC_SITE_BUCKET = BUCKET;
  process.env.VENUE_SITE_DOMAIN = 'indietix.net';
  resetV2Handlers();
  resetSquareHandlers();
  installFakeCatalog(squareHandlers);
  store = new Map();
  puts = [];
  s3Handlers.putObject = async (params) => { store.set(params.Key, params); puts.push(params.Key); return { ETag: '"mock"' }; };
  s3Handlers.getObject = async (params) => {
    if (!store.has(params.Key)) throw Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' });
    return { Body: Buffer.from(store.get(params.Key).Body) };
  };
  s3Handlers.deleteObject = async (params) => { store.delete(params.Key); return {}; };
  s3Handlers.deleteObjects = async (params) => {
    for (const { Key } of params.Delete.Objects) store.delete(Key);
    return { Deleted: params.Delete.Objects };
  };
  s3Handlers.listObjectsV2 = async (params) => {
    const names = new Set([...store.keys()].filter((k) => k.startsWith(params.Prefix)).map((k) => k.slice(params.Prefix.length).split('/')[0]));
    return { CommonPrefixes: [...names].map((n) => ({ Prefix: `${params.Prefix}${n}/` })), IsTruncated: false };
  };
  // The venue owns testvenue.indietix.net
  store.set(`${SITE}site.json`, { Key: `${SITE}site.json`, Body: JSON.stringify({ clientId: ctx.clientId }) });
  for (const table of ['ExternalCatalogLink', 'Showing', 'TicketType', 'Event', 'QRCodeProductToOrder', 'QRCodeProduct']) {
    await ctx.pgClient.query(`DELETE FROM "${table}"`);
  }
  await setConfig({ SITE_SUBDOMAIN: 'testvenue', PUBLIC_EVENT_PAGES: 'true', ECOMMERCE_SITE_URL: 'https://shop.example.com' });
  const { status, json } = await ctx.request('POST', '/api/square/create-movie-item', {
    token: ctx.clientToken,
    body: { movieData: { title: 'Pages Test Movie', description: 'A <b>fine</b> film.', showtimes: SHOWTIMES }, createCalendarEvents: false }
  });
  assert.equal(status, 200, JSON.stringify(json));
  eventId = json.eventId;
});

const pagePaths = () => [...store.keys()].filter((k) => k.startsWith(`${SITE}events/`)).map((k) => k.slice(SITE.length)).sort();
const body = (path) => store.get(`${SITE}${path}`).Body;
const eventData = (path) => JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(body(path))[1]);
const listPublicly = (listed) => ctx.request('PUT', `/api/events/${eventId}/public-listing`, { token: ctx.clientToken, body: { listed } });
const itemId = async () => (await ctx.pgClient.query(`SELECT "ExternalID" FROM "ExternalCatalogLink" WHERE "EntityType" = 'event' AND "ExternalType" = 'ITEM'`)).rows[0].ExternalID;

test('Add Movie publishes the list, show, showing pages, sitemap and manifest', async () => {
  assert.deepEqual(pagePaths(), [
    'events/index.html',
    'events/manifest.json',
    'events/pages-test-movie/2030-06-07-1900.html',
    'events/pages-test-movie/2030-06-08-2130.html',
    'events/pages-test-movie/index.html',
    'events/sitemap.xml'
  ]);
  const page = store.get(`${SITE}events/pages-test-movie/2030-06-07-1900.html`);
  assert.equal(page.Bucket, BUCKET);
  assert.match(page.ContentType, /^text\/html/);
  const ev = eventData('events/pages-test-movie/2030-06-07-1900.html');
  assert.equal(ev.startDate, '2030-06-07T19:00:00-05:00');
  assert.equal(ev.location.address.addressLocality, 'Springfield');
  assert.equal(ev.url, 'https://testvenue.indietix.net/events/pages-test-movie/2030-06-07-1900.html');
  // The same store link the calendar events use
  assert.equal(ev.offers.url, `https://shop.example.com/product/pages-test-movie/${await itemId()}`);
  assert.equal(eventData('events/pages-test-movie/2030-06-08-2130.html').name, 'Pages Test Movie (Open Caption)');
  assert.match(store.get(`${SITE}events/sitemap.xml`).ContentType, /xml/);
});

test('a rebuild with nothing changed writes nothing', async () => {
  puts.length = 0;
  assert.equal((await listPublicly(true)).status, 200);
  assert.deepEqual(puts, []);
});

test("Don't list publicly removes the show's pages and takes it off the list; listing again brings them back", async () => {
  const { status, json } = await listPublicly(false);
  assert.equal(status, 200);
  assert.deepEqual(json, { success: true, listed: false });
  assert.deepEqual(pagePaths(), ['events/index.html', 'events/manifest.json', 'events/sitemap.xml']);
  assert.doesNotMatch(body('events/index.html'), /Pages Test Movie/);
  assert.equal((await ctx.request('GET', `/api/events/${eventId}`, { token: ctx.clientToken })).json.event.publicListing, false);
  await listPublicly(true);
  assert.equal(pagePaths().length, 6);
});

test('public-listing: needs true/false and the edit permission', async () => {
  assert.equal((await listPublicly('no')).status, 400);
  const door = await ctx.insertUser({ username: 'door-pages', permissions: { view: false, edit: false, checkIn: true } });
  const res = await ctx.request('PUT', `/api/events/${eventId}/public-listing`, { token: door.token, body: { listed: false } });
  assert.equal(res.status, 403);
});

// ---- SITEMAP DATES + ROBOTS ----
const lastmods = () => Object.fromEntries([...body('events/sitemap.xml').matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)].map((m) => [m[1].replace('https://testvenue.indietix.net/', ''), m[2]]));

test('robots.txt names the sitemap and every sitemap entry has a last-changed date', async () => {
  const robots = store.get(`${SITE}robots.txt`);
  assert.ok(robots, 'robots.txt is written next to events/');
  assert.match(robots.ContentType, /^text\/plain/);
  assert.equal(robots.Body, 'User-agent: *\nAllow: /\n\nSitemap: https://testvenue.indietix.net/events/sitemap.xml\n');
  const dates = lastmods();
  assert.deepEqual(Object.keys(dates).sort(), [
    'events/', 'events/pages-test-movie/', 'events/pages-test-movie/2030-06-07-1900.html', 'events/pages-test-movie/2030-06-08-2130.html'
  ]);
  for (const d of Object.values(dates)) assert.match(d, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const manifest = JSON.parse(body('events/manifest.json'));
  assert.ok(manifest.modified['robots.txt'] && manifest.modified['events/index.html']);
});

test('only pages whose content changed get a new date', async () => {
  const OLD = '2020-01-01T00:00:00Z';
  const manifest = JSON.parse(body('events/manifest.json'));
  for (const path of Object.keys(manifest.modified)) manifest.modified[path] = OLD;
  store.set(`${SITE}events/manifest.json`, { Key: `${SITE}events/manifest.json`, Body: JSON.stringify(manifest) });

  // Sell out the first showing: its page changes, the second showing's doesn't.
  const [first] = (await ctx.pgClient.query(`SELECT "ID" FROM "Showing" ORDER BY "StartsAt"`)).rows;
  await ctx.pgClient.query(`UPDATE "Showing" SET "Capacity" = 1, "HeldSeats" = 0 WHERE "ID" = $1`, [first.ID]);
  await ctx.pgClient.query(
    `INSERT INTO "QRCodeProduct" ("QRCode", "ExpirationDate", "ProductDate", "ProductName", "ProductLocation", "ProductType", "ProductDetails", "ProductID", "ProductMetadata", "Status", "ShowingID")
     VALUES ('QR-dates-1', '2030-09-01', '2030-06-07 19:00:00', 'Pages Test Movie', 'LOC123', 'Movie', 'x', 'MOCK_VAR_1', '{}', 'valid', $1)`, [first.ID]);
  await listPublicly(true);

  const dates = lastmods();
  assert.notEqual(dates['events/pages-test-movie/2030-06-07-1900.html'], OLD, 'the sold-out showing changed');
  assert.equal(dates['events/pages-test-movie/2030-06-08-2130.html'], OLD, 'the other showing did not');
  assert.equal(JSON.parse(body('events/manifest.json')).modified['robots.txt'], OLD);

  // Nothing changed since: nothing is written, dates stay.
  puts.length = 0;
  await listPublicly(true);
  assert.deepEqual(puts, []);
});

test('turning the setting off in Client Settings removes every page', async () => {
  const { status } = await ctx.request('PUT', '/api/client', { token: ctx.clientToken, body: { contactName: 'Test Contact', clientEmail: 'contact@example.com', configuration: { PUBLIC_EVENT_PAGES: 'false' } } });
  assert.equal(status, 200);
  assert.deepEqual(pagePaths(), []);
  assert.ok(!store.has(`${SITE}robots.txt`), 'robots.txt goes with them');
  assert.ok(store.has(`${SITE}site.json`), 'the web address itself is untouched');
});

test('a showing at capacity is sold out on its page', async () => {
  const [first] = (await ctx.pgClient.query(`SELECT "ID" FROM "Showing" ORDER BY "StartsAt"`)).rows;
  await ctx.pgClient.query(`UPDATE "Showing" SET "Capacity" = 1, "HeldSeats" = 0 WHERE "ID" = $1`, [first.ID]);
  await ctx.pgClient.query(
    `INSERT INTO "QRCodeProduct" ("QRCode", "ExpirationDate", "ProductDate", "ProductName", "ProductLocation", "ProductType", "ProductDetails", "ProductID", "ProductMetadata", "Status", "ShowingID")
     VALUES ('QR-pages-1', '2030-09-01', '2030-06-07 19:00:00', 'Pages Test Movie', 'LOC123', 'Movie', 'x', 'MOCK_VAR_1', '{}', 'valid', $1)`, [first.ID]);
  await listPublicly(true);
  assert.equal(eventData('events/pages-test-movie/2030-06-07-1900.html').offers.availability, 'https://schema.org/SoldOut');
  assert.equal(eventData('events/pages-test-movie/2030-06-08-2130.html').offers.availability, 'https://schema.org/InStock');
});

test("nothing is written to a web address the venue doesn't own", async () => {
  store.clear();
  store.set(`${SITE}site.json`, { Key: `${SITE}site.json`, Body: JSON.stringify({ clientId: 'SOMEONEELSE' }) });
  puts.length = 0;
  await listPublicly(true);
  assert.deepEqual(puts, []);
});

test('the nightly run finds venues from venue-sites/ and rebuilds them', async () => {
  store.delete(`${SITE}events/pages-test-movie/2030-06-07-1900.html`);
  store.delete(`${SITE}events/manifest.json`);
  const result = await rebuildAllEventPages();
  assert.equal(result.venues, 1);
  assert.equal(result.results[ctx.clientId].pages, 2);
  assert.ok(store.has(`${SITE}events/pages-test-movie/2030-06-07-1900.html`));
});

test('claiming a web address publishes its event pages; moving to a new name removes the old ones', async () => {
  // Start with no address: the venue claims one in Client Settings
  store.clear();
  await setConfig({ SITE_SUBDOMAIN: null });
  const claim = (name) => ctx.request('PUT', '/api/client/site-address', { token: ctx.clientToken, body: { name } });
  assert.equal((await claim('testvenue')).status, 200);
  assert.ok(store.has(`${SITE}events/pages-test-movie/2030-06-07-1900.html`));
  assert.equal((await claim('newvenue')).status, 200);
  assert.deepEqual(pagePaths(), [], 'the old name keeps no event pages');
  assert.ok(store.has('venue-sites/newvenue/events/pages-test-movie/2030-06-07-1900.html'));
});

test('a venue without a Square connection gets no ticket links', async () => {
  await setConfig({ SQUARE_ACCESS_TOKEN: '' });
  await listPublicly(true);
  assert.equal(eventData('events/pages-test-movie/2030-06-07-1900.html').offers.url, undefined);
  await setConfig({ SQUARE_ACCESS_TOKEN: 'test-square-access-token' });
});

test('a store address saved with /product on the end still links to one /product', async () => {
  await setConfig({ ECOMMERCE_SITE_URL: 'https://shop.example.com/product' });
  await listPublicly(true);
  assert.equal(eventData('events/pages-test-movie/2030-06-07-1900.html').offers.url, `https://shop.example.com/product/pages-test-movie/${await itemId()}`);
  await setConfig({ ECOMMERCE_SITE_URL: 'https://shop.example.com' });
});

test('ticket links come from the provider each item is sold through, never from another POS', async () => {
  const id = await itemId();
  const setProvider = (provider) => ctx.pgClient.query(
    `UPDATE "ExternalCatalogLink" SET "Provider" = $1 WHERE "EntityType" = 'event' AND "ExternalType" = 'ITEM'`, [provider]);
  await setProvider('otherpos'); // a POS IndieTix can't link to yet
  await listPublicly(true);
  assert.equal(eventData('events/pages-test-movie/2030-06-07-1900.html').offers.url, undefined);
  await setProvider('square');
  await listPublicly(true);
  assert.equal(eventData('events/pages-test-movie/2030-06-07-1900.html').offers.url, `https://shop.example.com/product/pages-test-movie/${id}`);
});

test('PUBLIC_EVENT_PAGES is a Client Settings key', async () => {
  await ctx.request('PUT', '/api/client', { token: ctx.clientToken, body: { contactName: 'Test Contact', clientEmail: 'contact@example.com', configuration: { PUBLIC_EVENT_PAGES: 'true' } } });
  const config = (await ctx.request('GET', '/api/client', { token: ctx.clientToken })).json;
  assert.equal(JSON.stringify(config).includes('"PUBLIC_EVENT_PAGES":"true"'), true);
});
