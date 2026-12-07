import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer } from './helpers/testServer.mjs';

// Skeleton keys: holder fields, per-key 10-minute limit, and the venue's
// own calendar for expiry (UTC used to end a key around 6 PM Chicago).

let ctx;
const call = (method, path, body) => ctx.request(method, path, { token: ctx.clientToken, body });

before(async () => { ctx = await startTestServer(); });
after(async () => { await stopTestServer(ctx); });
beforeEach(async () => {
  await ctx.pgClient.query('DELETE FROM "SkeletonKeyUsage"');
  await ctx.pgClient.query('DELETE FROM "SkeletonKey"');
});

test('a key can name its holder; the scanner shows who it belongs to', async () => {
  const made = await call('POST', '/api/skeleton-keys', { qrCode: 'STAFF-JO', keyType: 'staff', description: 'Staff pass', holderName: 'Jo Doe', holderEmail: 'jo@example.com', holderPhone: '785-555-0101' });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.skeletonKey.holderPhone, '+17855550101');
  const scan = await call('POST', '/api/checkin', { qrCode: 'STAFF-JO' });
  assert.equal(scan.json.returnStatus, 'successful_skeleton_key_checkin');
  assert.equal(scan.json.holderName, 'Jo Doe');
  assert.equal((await call('POST', '/api/skeleton-keys', { qrCode: 'BAD', keyType: 'staff', description: 'x', holderPhone: 'nope' })).status, 400);
});

test('the 10-minute limit is per key (default 5)', async () => {
  await call('POST', '/api/skeleton-keys', { qrCode: 'GROUP', keyType: 'comp', description: 'Group comp', maxUsesPer10Min: 8 });
  await call('POST', '/api/skeleton-keys', { qrCode: 'PLAIN', keyType: 'comp', description: 'Plain comp' });
  const statuses = async (code, n) => { const out = []; for (let i = 0; i < n; i++) out.push((await call('POST', '/api/checkin', { qrCode: code })).json.returnStatus); return out; };
  const group = await statuses('GROUP', 9);
  assert.equal(group.filter((s) => s === 'successful_skeleton_key_checkin').length, 8);
  assert.equal(group[8], 'failed_skeleton_key_rate_limit');
  const plain = await statuses('PLAIN', 6);
  assert.equal(plain[5], 'failed_skeleton_key_rate_limit');
});

test('a key expiring today works all day by the venue\'s calendar; yesterday\'s is refused', async () => {
  const today = (await ctx.pgClient.query(`SELECT (NOW() AT TIME ZONE 'America/Chicago')::date::text AS d`)).rows[0].d;
  const yesterday = (await ctx.pgClient.query(`SELECT ((NOW() AT TIME ZONE 'America/Chicago')::date - 1)::text AS d`)).rows[0].d;
  await call('POST', '/api/skeleton-keys', { qrCode: 'TODAY', keyType: 'comp', description: 'Ends today', expiresAt: today });
  await call('POST', '/api/skeleton-keys', { qrCode: 'YDAY', keyType: 'comp', description: 'Ended', expiresAt: yesterday });
  assert.equal((await call('POST', '/api/checkin', { qrCode: 'TODAY' })).json.returnStatus, 'successful_skeleton_key_checkin');
  assert.equal((await call('POST', '/api/checkin', { qrCode: 'YDAY' })).json.returnStatus, 'failed_skeleton_key_expired');
});

test('the daily limit counts uses since the venue\'s midnight', async () => {
  const made = await call('POST', '/api/skeleton-keys', { qrCode: 'DAILY', keyType: 'comp', description: 'Once a day', maxUsesPerDay: 1 });
  // A use 1 minute after the venue's midnight counts today; one 1 minute before doesn't.
  const id = made.json.skeletonKey.id;
  await ctx.pgClient.query(`INSERT INTO "SkeletonKeyUsage" ("skeletonKeyId", "usedAt")
    VALUES ($1, ((date_trunc('day', NOW() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago') AT TIME ZONE current_setting('TimeZone')) - interval '1 minute')`, [id]);
  assert.equal((await call('POST', '/api/checkin', { qrCode: 'DAILY' })).json.returnStatus, 'successful_skeleton_key_checkin');
  assert.equal((await call('POST', '/api/checkin', { qrCode: 'DAILY' })).json.returnStatus, 'failed_skeleton_key_limit');
});
