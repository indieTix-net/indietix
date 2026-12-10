import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { setupTestDatabase, teardownTestDatabase } from 'test-db-harness';
import { createDatabaseObjects } from '../../clientSetup-Teardown/src/index.js';
import { generatePlannedPosts, chooseCampaignAnchor, parseChicagoWallClock, chicagoWallClockToDate, __setCurrentClientConfigForTesting } from '../src/index.mjs';

let originalFetch;
let routes;
function route(matcher, responseBody) {
  routes.push({ matcher, responseBody });
}

let dbConfig, containerName, client;

before(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    const match = routes.find(r => r.matcher(url, options.method || 'GET', body));
    if (!match) throw new Error(`No mock route matched: ${options.method || 'GET'} ${url} body=${options.body}`);
    return { ok: true, status: 200, json: async () => match.responseBody, text: async () => JSON.stringify(match.responseBody) };
  };

  ({ dbConfig, containerName } = await setupTestDatabase({ dbName: 'generate_planned_posts_test' }));
  await createDatabaseObjects(dbConfig, 'generate_planned_posts_test', 1, 'Test Theatre', 'TT');
  client = new pg.Client(dbConfig);
  await client.connect();
});

after(async () => {
  globalThis.fetch = originalFetch;
  await client.end();
  await teardownTestDatabase(containerName);
});

beforeEach(async () => {
  routes = [];
  __setCurrentClientConfigForTesting({ SQUARE_ACCESS_TOKEN: 'token-1' });
  await client.query(`DELETE FROM "MarketingPost"`);
  await client.query(`DELETE FROM "MarketingSchedule"`);
});

const FAR_FUTURE_SHOWTIME = 'Sat 12-31-2099 7:00 PM (Main Theatre)';

function qrCodeItem(id) {
  return {
    type: 'ITEM', id,
    custom_attribute_values: { a: { name: 'UseQRCode', type: 'BOOLEAN', boolean_value: true } },
    item_data: { name: 'Digger (2026)', is_archived: false, modifier_list_info: [{ modifier_list_id: `${id}-modlist` }], variations: [], image_ids: [] }
  };
}

function mockCatalogWithOneItem(item) {
  route((url, method, body) => body?.object_types?.includes('CATEGORY'), { objects: [{ type: 'CATEGORY', id: 'cat-cinema', category_data: { name: 'Cinema' } }] });
  route((url, method, body) => body?.object_types?.includes('ITEM'), { objects: [item], related_objects: [] });
  route((url, method) => method === 'GET' && url.includes(`${item.id}-modlist`), {
    object: { modifier_list_data: { modifiers: [{ modifier_data: { name: FAR_FUTURE_SHOWTIME } }] } }
  });
}

test('generatePlannedPosts: an item with no enabled MarketingSchedule generates nothing', async () => {
  mockCatalogWithOneItem(qrCodeItem('item-no-schedule'));
  const inserted = await generatePlannedPosts(client, {});
  assert.equal(inserted, 0);
});

test('generatePlannedPosts: expands an enabled schedule\'s offsets into real MarketingPost draft rows', async () => {
  const item = qrCodeItem('item-with-schedule');
  mockCatalogWithOneItem(item);
  await client.query(
    `INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled")
     VALUES ($1, 'facebook', $2, true)`,
    [item.id, JSON.stringify({ offsets: [{ daysFromAnchor: -28, time: '11:30' }, { daysFromAnchor: -7, time: '11:30' }] })]
  );

  const inserted = await generatePlannedPosts(client, {});
  assert.equal(inserted, 2);

  const rows = await client.query(`SELECT * FROM "MarketingPost" WHERE "SquareItemID" = $1`, [item.id]);
  assert.equal(rows.rows.length, 2);
  assert.equal(rows.rows[0].Status, 'draft');
  assert.equal(rows.rows[0].Channel, 'facebook');
});

test('generatePlannedPosts: a disabled schedule row is ignored entirely', async () => {
  const item = qrCodeItem('item-disabled-schedule');
  mockCatalogWithOneItem(item);
  await client.query(
    `INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled")
     VALUES ($1, 'facebook', $2, false)`,
    [item.id, JSON.stringify({ offsets: [{ daysFromAnchor: -7, time: '11:30' }] })]
  );

  const inserted = await generatePlannedPosts(client, {});
  assert.equal(inserted, 0);
});

test('generatePlannedPosts: running twice does NOT create duplicate rows (idempotent via the unique slot constraint)', async () => {
  const item = qrCodeItem('item-idempotent');
  mockCatalogWithOneItem(item);
  await client.query(
    `INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled")
     VALUES ($1, 'facebook', $2, true)`,
    [item.id, JSON.stringify({ offsets: [{ daysFromAnchor: -7, time: '11:30' }] })]
  );

  const firstRun = await generatePlannedPosts(client, {});
  const secondRun = await generatePlannedPosts(client, {});

  assert.equal(firstRun, 1);
  assert.equal(secondRun, 0, 'the second run should insert nothing new -- same slot already exists');

  const rows = await client.query(`SELECT * FROM "MarketingPost" WHERE "SquareItemID" = $1`, [item.id]);
  assert.equal(rows.rows.length, 1);
});

test('generatePlannedPosts: an item with no parseable showtimes (no window) is skipped, not an error', async () => {
  const item = qrCodeItem('item-no-window');
  route((url, method, body) => body?.object_types?.includes('CATEGORY'), { objects: [{ type: 'CATEGORY', id: 'cat-cinema', category_data: { name: 'Cinema' } }] });
  route((url, method, body) => body?.object_types?.includes('ITEM'), { objects: [item], related_objects: [] });
  route((url, method) => method === 'GET' && url.includes(`${item.id}-modlist`), { object: { modifier_list_data: { modifiers: [] } } });

  await client.query(
    `INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled")
     VALUES ($1, 'facebook', $2, true)`,
    [item.id, JSON.stringify({ offsets: [{ daysFromAnchor: -7, time: '11:30' }] })]
  );

  const inserted = await generatePlannedPosts(client, {});
  assert.equal(inserted, 0);
});

// ---- campaign anchor: a multi-day run keeps counting from its opening ----
// The cleanup job removes past showtimes from Square during a run; the
// engine used to re-anchor on whatever showtime was left first, making a
// new set of drafts every day (found 2026-12-10).

const chicago = (y, mo, d, h, mi) => chicagoWallClockToDate(y, mo, d, h, mi);
const RUN = [['Fri', 15], ['Sat', 16], ['Sun', 17], ['Mon', 18], ['Tue', 19]]
  .flatMap(([w, d]) => [`${w} 01-${d}-2027 7:00 PM (Main)`, `${w} 01-${d}-2027 9:30 PM (Main)`]);

function mockRun(item, showtimes) {
  routes = [];
  route((url, method, body) => body?.object_types?.includes('CATEGORY'), { objects: [{ type: 'CATEGORY', id: 'cat-cinema', category_data: { name: 'Cinema' } }] });
  route((url, method, body) => body?.object_types?.includes('ITEM'), { objects: [item], related_objects: [] });
  route((url, method) => method === 'GET' && url.includes(`${item.id}-modlist`), {
    object: { modifier_list_data: { modifiers: showtimes.map(name => ({ modifier_data: { name } })) } }
  });
}

async function addSchedule(itemId, offsets) {
  await client.query(`INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled") VALUES ($1, 'facebook', $2, true)`,
    [itemId, JSON.stringify({ offsets })]);
}
const WEEK_3DAYS_AND_DAY2 = [{ daysFromAnchor: -7, time: '11:00' }, { daysFromAnchor: -3, time: '11:00' }, { daysFromAnchor: 2, time: '11:00' }];
const postTimes = async (itemId) => (await client.query(
  `SELECT "ScheduledFor"::text AS t FROM "MarketingPost" WHERE "SquareItemID" = $1 ORDER BY 1`, [itemId])).rows.map(r => r.t);

test('generatePlannedPosts: a 5-night run gets its 3 posts once, while the cleanup job removes past nights', async () => {
  const item = qrCodeItem('item-run');
  await addSchedule(item.id, WEEK_3DAYS_AND_DAY2);

  mockRun(item, RUN);
  assert.equal(await generatePlannedPosts(client, {}, chicago(2027, 1, 1, 12, 0)), 3);
  for (let night = 1; night < 5; night++) {
    mockRun(item, RUN.slice(night * 2)); // earlier nights already removed from Square
    assert.equal(await generatePlannedPosts(client, {}, chicago(2027, 1, 15 + night, 1, 0)), 0, `night ${night + 1}`);
  }
  assert.deepEqual(await postTimes(item.id), ['2027-01-08 11:00:00', '2027-01-12 11:00:00', '2027-01-17 11:00:00']);
  const saved = await client.query(`SELECT "AnchorDate"::text AS a FROM "MarketingSchedule" WHERE "SquareItemID" = $1`, [item.id]);
  assert.equal(saved.rows[0].a, '2027-01-15 19:00:00');
});

test('generatePlannedPosts: never makes a draft that is already due (schedule added mid-run)', async () => {
  const item = qrCodeItem('item-mid-run');
  await addSchedule(item.id, WEEK_3DAYS_AND_DAY2);
  mockRun(item, RUN.slice(4)); // Sun-Tue left
  assert.equal(await generatePlannedPosts(client, {}, chicago(2027, 1, 17, 1, 0)), 1);
  assert.deepEqual(await postTimes(item.id), ['2027-01-19 11:00:00']);
});

test('generatePlannedPosts: an opening moved later before it happened re-anchors on the new first showtime', async () => {
  const item = qrCodeItem('item-moved');
  await addSchedule(item.id, [{ daysFromAnchor: -3, time: '11:00' }]);
  mockRun(item, RUN);
  await generatePlannedPosts(client, {}, chicago(2027, 1, 1, 12, 0));
  mockRun(item, ['Fri 01-22-2027 7:00 PM (Main)']);
  assert.equal(await generatePlannedPosts(client, {}, chicago(2027, 1, 2, 12, 0)), 1);
  assert.deepEqual(await postTimes(item.id), ['2027-01-12 11:00:00', '2027-01-19 11:00:00']);
  const saved = await client.query(`SELECT "AnchorDate"::text AS a FROM "MarketingSchedule" WHERE "SquareItemID" = $1`, [item.id]);
  assert.equal(saved.rows[0].a, '2027-01-22 19:00:00');
});

test('generatePlannedPosts: an earlier showtime added before the opening becomes the anchor', () => {
  const saved = chicago(2027, 1, 15, 19, 0), earlier = chicago(2027, 1, 14, 19, 0);
  assert.equal(chooseCampaignAnchor(saved, earlier, chicago(2027, 1, 1, 0, 0)), earlier);
  assert.equal(chooseCampaignAnchor(saved, chicago(2027, 1, 16, 19, 0), chicago(2027, 1, 16, 1, 0)), saved);
  assert.equal(chooseCampaignAnchor(null, earlier, chicago(2027, 1, 1, 0, 0)), earlier);
  assert.equal(parseChicagoWallClock('2027-01-15 19:00:00').getTime(), saved.getTime());
  assert.equal(parseChicagoWallClock(null), null);
});

test('generatePlannedPosts: a database without the AnchorDate column still works (old behavior)', async () => {
  await client.query(`ALTER TABLE "MarketingSchedule" DROP COLUMN "AnchorDate"`);
  try {
    const item = qrCodeItem('item-no-column');
    await addSchedule(item.id, WEEK_3DAYS_AND_DAY2);
    mockRun(item, RUN);
    assert.equal(await generatePlannedPosts(client, {}, chicago(2027, 1, 1, 12, 0)), 3);
  } finally {
    await client.query(`ALTER TABLE "MarketingSchedule" ADD COLUMN "AnchorDate" TIMESTAMP WITHOUT TIME ZONE`);
  }
});
