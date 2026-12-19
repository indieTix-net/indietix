import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer } from './helpers/testServer.mjs';

// Security review 2026-12, finding 2: venue settings used to be merged into
// one shared object that was never reset, so a key venue B lacks kept venue
// A's value on a warm Lambda. Both test servers share one app (one module),
// exactly like two venues hitting one warm container.

let venueA;
let venueB;
before(async () => {
  venueA = await startTestServer({ clientId: 'ISOVENUEA1', clientConfig: { OMDB_API_KEY: 'venue-a-omdb-key', CINEMA_CALENDAR_ID: 'a@group.calendar.google.com' } });
  venueB = await startTestServer({ clientId: 'ISOVENUEB1' }); // no OMDB key or calendar at all
});
after(async () => {
  await stopTestServer(venueB);
  await stopTestServer(venueA);
});

test('a setting venue B lacks never comes from venue A\'s earlier request', async () => {
  const a = await venueA.request('GET', '/api/integrations/status', { token: venueA.clientToken });
  assert.equal(a.status, 200);
  assert.equal(a.json.omdb, true);
  const b = await venueB.request('GET', '/api/integrations/status', { token: venueB.clientToken });
  assert.equal(b.status, 200);
  assert.equal(b.json.omdb, false, 'venue B must not see venue A\'s OMDB key');
  assert.equal(b.json.cinemaCalendar, false);
  const again = await venueA.request('GET', '/api/integrations/status', { token: venueA.clientToken });
  assert.equal(again.json.omdb, true);
});
