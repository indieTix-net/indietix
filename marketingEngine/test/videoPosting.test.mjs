import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  postMedia, postVideo, videoWaitedTooLong, emailMediaHtml,
  sendFacebookPost, sendInstagramPost, sendTikTokPost, sendDuePost,
  __setCurrentClientConfigForTesting
} from '../src/index.mjs';

const s3Mock = mockClient(S3Client);
const originalFetch = globalThis.fetch;
const META = { META_PAGE_ACCESS_TOKEN: 'system-user-token', META_PAGE_ID: 'page-123', META_IG_BUSINESS_ID: 'ig-456', S3_BUCKET_PREFIX: 'indietix-' };
const VIDEO = 'https://indietix-x.s3.us-east-2.amazonaws.com/movie-posters/marketing_post_7_1_video.mp4';
const STILL = 'https://indietix-x.s3.us-east-2.amazonaws.com/movie-posters/marketing_post_7_still.jpg';
const jsonResponse = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
const form = (options) => (options?.body instanceof URLSearchParams ? Object.fromEntries(options.body) : null);

beforeEach(() => {
  s3Mock.reset();
  __setCurrentClientConfigForTesting({ ...META });
});
after(() => { globalThis.fetch = originalFetch; });

test('postMedia: the video sits at videoPosition among the images (clamped), images keep their order', () => {
  const content = { imageUrls: ['a', 'b'], videoUrl: VIDEO, videoStillUrl: STILL, videoPosition: 1 };
  assert.deepEqual(postMedia(content).map(m => m.type === 'video' ? 'V' : m.url), ['a', 'V', 'b']);
  assert.deepEqual(postMedia({ ...content, videoPosition: 99 }).map(m => m.type === 'video' ? 'V' : m.url), ['a', 'b', 'V']);
  assert.deepEqual(postMedia({ ...content, videoPosition: undefined }).map(m => m.type === 'video' ? 'V' : m.url), ['V', 'a', 'b']);
  assert.equal(postMedia(content)[1].stillUrl, STILL);
  assert.equal(postVideo({ imageUrl: 'a' }), null);
  assert.deepEqual(postMedia({ imageUrl: 'a' }), [{ type: 'image', url: 'a' }]);
});

test('videoWaitedTooLong: an hour', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(videoWaitedTooLong({ startedAt: '2026-12-11T11:30:00Z' }, now), false);
  assert.equal(videoWaitedTooLong({ startedAt: '2026-12-11T10:59:00Z' }, now), true);
});

test('emailMediaHtml: a video is its still linked to the video plus a Watch button; no still = just the button', () => {
  const html = emailMediaHtml([{ type: 'image', url: 'https://i/a.jpg' }, { type: 'video', url: VIDEO, stillUrl: STILL }]);
  assert.match(html, /<img src="https:\/\/i\/a.jpg"/);
  assert.match(html, new RegExp(`<a href="${VIDEO}"><img src="${STILL}"`));
  assert.match(html, /Watch the video/);
  const bare = emailMediaHtml([{ type: 'video', url: VIDEO, stillUrl: null }]);
  assert.doesNotMatch(bare, /<img/);
  assert.match(bare, /Watch the video/);
});

test('sendFacebookPost: a video posts to /videos with file_url + description', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: form(options) });
    if (/fields=access_token/.test(url)) return jsonResponse({ access_token: 'page-token' });
    if (/\/page-123\/videos$/.test(url)) return jsonResponse({ id: 'video-9' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await sendFacebookPost({ PostContent: { caption: 'Trailer!', videoUrl: VIDEO, imageUrl: 'https://i/a.jpg' } });
  assert.equal(result.platformPostId, 'video-9');
  const post = calls.find(c => /\/videos$/.test(c.url));
  assert.deepEqual(post.body, { access_token: 'page-token', file_url: VIDEO, description: 'Trailer!' });
  assert.ok(!calls.some(c => /\/photos$/.test(c.url)), 'no photo upload when there is a video');
});

test('sendFacebookPost: a refused video names the problem', async () => {
  globalThis.fetch = async (url) => {
    if (/fields=access_token/.test(url)) return jsonResponse({ access_token: 'page-token' });
    return jsonResponse({ error: { code: 389, message: 'Unable to fetch video file from URL.' } }, false);
  };
  await assert.rejects(sendFacebookPost({ PostContent: { videoUrl: VIDEO } }), /Facebook video post failed.*Unable to fetch video/);
});

test('sendInstagramPost: a video alone is a Reel; still processing = pending, nothing published', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: form(options) });
    if (/\/ig-456\/media$/.test(url)) return jsonResponse({ id: 'reel-1' });
    if (/reel-1\?fields=status_code,status/.test(url)) return jsonResponse({ status_code: 'IN_PROGRESS' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await sendInstagramPost({ ID: 7, PostContent: { caption: 'Watch', videoUrl: VIDEO } }, 'X');
  assert.equal(result.pending, true);
  assert.equal(result.content.instagramPending.containerId, 'reel-1');
  assert.ok(result.content.instagramPending.startedAt);
  const created = calls.find(c => /\/media$/.test(c.url)).body;
  assert.deepEqual([created.media_type, created.video_url, created.caption, created.share_to_feed], ['REELS', VIDEO, 'Watch', 'true']);
  assert.ok(!calls.some(c => /media_publish/.test(c.url)));
});

test('sendInstagramPost: a pending Reel that finished is published (no new container)', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: form(options) });
    if (/reel-1\?fields=status_code,status/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    if (/media_publish$/.test(url)) return jsonResponse({ id: 'ig-reel-media' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const pending = { startedAt: new Date().toISOString(), containerId: 'reel-1', childIds: [] };
  const result = await sendInstagramPost({ ID: 7, PostContent: { videoUrl: VIDEO, instagramPending: pending } }, 'X');
  assert.equal(result.platformPostId, 'ig-reel-media');
  assert.equal(calls.find(c => /media_publish/.test(c.url)).body.creation_id, 'reel-1');
  assert.ok(!calls.some(c => /\/ig-456\/media$/.test(c.url)));
});

test('sendInstagramPost: Instagram refusing the video, or an hour of processing, fails with a reason', async () => {
  globalThis.fetch = async () => jsonResponse({ status_code: 'ERROR', status: 'Error: 2207026' });
  const pending = { startedAt: new Date().toISOString(), containerId: 'reel-1', childIds: [] };
  await assert.rejects(sendInstagramPost({ ID: 7, PostContent: { videoUrl: VIDEO, instagramPending: pending } }, 'X'), /couldn't use the video \(ERROR: Error: 2207026\)/);
  globalThis.fetch = async () => jsonResponse({ status_code: 'IN_PROGRESS' });
  const old = { ...pending, startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() };
  await assert.rejects(sendInstagramPost({ ID: 7, PostContent: { videoUrl: VIDEO, instagramPending: old } }, 'X'), /still processing the video after an hour/);
});

test('sendInstagramPost: images + video = carousel children in order; carousel made once the video child finishes', async () => {
  s3Mock.on(PutObjectCommand).resolves({});
  const jpeg45 = await sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();
  let videoReady = false;
  const created = [];
  globalThis.fetch = async (url, options) => {
    if (url.startsWith('https://i/')) return { ok: true, arrayBuffer: async () => jpeg45 };
    if (/\/ig-456\/media$/.test(url)) {
      const body = form(options);
      created.push(body);
      if (body.media_type === 'CAROUSEL') return jsonResponse({ id: 'carousel-1' });
      return jsonResponse({ id: body.media_type === 'VIDEO' ? 'child-video' : `child-${created.length}` });
    }
    if (/child-video\?/.test(url)) return jsonResponse({ status_code: videoReady ? 'FINISHED' : 'IN_PROGRESS' });
    if (/(child-\d|carousel-1)\?/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    if (/media_publish$/.test(url)) return jsonResponse({ id: 'ig-carousel' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const content = { caption: 'Both', imageUrls: ['https://i/a.jpg', 'https://i/b.jpg'], videoUrl: VIDEO, videoPosition: 1 };
  const first = await sendInstagramPost({ ID: 7, PostContent: content }, 'X');
  assert.equal(first.pending, true);
  assert.deepEqual(created.map(c => c.media_type || 'IMAGE'), ['IMAGE', 'VIDEO', 'IMAGE']);
  assert.ok(created.every(c => c.is_carousel_item === 'true' && !c.caption));
  assert.equal(created[1].video_url, VIDEO);
  assert.equal(first.content.instagramPending.containerId, null);
  assert.equal(first.content.instagramPending.childIds.length, 3);

  videoReady = true;
  const second = await sendInstagramPost({ ID: 7, PostContent: { ...content, ...first.content } }, 'X');
  assert.equal(second.platformPostId, 'ig-carousel');
  const carousel = created.find(c => c.media_type === 'CAROUSEL');
  assert.equal(carousel.children, first.content.instagramPending.childIds.join(','));
  assert.equal(carousel.caption, 'Both');
  assert.equal(created.filter(c => c.media_type === 'VIDEO').length, 1, 'video child not re-created');
});

test('sendTikTokPost: a video goes to /video/init with PULL_FROM_URL; then status decides', async () => {
  __setCurrentClientConfigForTesting({ TIKTOK_ACCESS_TOKEN: 'tt' });
  let status = 'PROCESSING_DOWNLOAD';
  let init;
  globalThis.fetch = async (url, options) => {
    if (/creator_info/.test(url)) return jsonResponse({ data: { privacy_level_options: ['SELF_ONLY'] } });
    if (/video\/init/.test(url)) { init = JSON.parse(options.body); return jsonResponse({ data: { publish_id: 'pub-1' }, error: { code: 'ok' } }); }
    if (/status\/fetch/.test(url)) return jsonResponse({ data: { status, fail_reason: 'duration_check_failed', publicaly_available_post_id: [123] }, error: { code: 'ok' } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const first = await sendTikTokPost(null, { PostContent: { caption: 'Clip', videoUrl: VIDEO, imageUrl: 'https://i/a.jpg' } }, 'X');
  assert.deepEqual(init.source_info, { source: 'PULL_FROM_URL', video_url: VIDEO });
  assert.equal(init.post_info.privacy_level, 'SELF_ONLY');
  assert.equal(first.pending, true);
  assert.equal(first.content.tiktokPending.publishId, 'pub-1');

  status = 'PUBLISH_COMPLETE';
  const done = await sendTikTokPost(null, { PostContent: { videoUrl: VIDEO, ...first.content } }, 'X');
  assert.equal(done.platformPostId, '123');

  status = 'FAILED';
  await assert.rejects(sendTikTokPost(null, { PostContent: { videoUrl: VIDEO, ...first.content } }, 'X'), /duration_check_failed/);
});

test('sendDuePost: a pending result keeps the post approved and saves progress; sent clears it; failure clears it', async () => {
  __setCurrentClientConfigForTesting({ ...META });
  const queries = [];
  const pg = { query: async (sql, params) => { queries.push({ sql, params }); return { rows: [] }; } };
  globalThis.fetch = async (url) => {
    if (/\/ig-456\/media$/.test(url)) return jsonResponse({ id: 'reel-1' });
    if (/reel-1\?/.test(url)) return jsonResponse({ status_code: 'IN_PROGRESS' });
    throw new Error(`unexpected fetch ${url}`);
  };
  await sendDuePost(pg, { ID: 7, Channel: 'instagram', PostType: 'campaign', SquareItemID: 'I', PostContent: { caption: 'c', videoUrl: VIDEO } }, null, 'X');
  assert.equal(queries.length, 1);
  assert.doesNotMatch(queries[0].sql, /"Status"/);
  assert.equal(JSON.parse(queries[0].params[1]).instagramPending.containerId, 'reel-1');

  queries.length = 0;
  globalThis.fetch = async (url) => {
    if (/reel-1\?/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    if (/media_publish$/.test(url)) return jsonResponse({ id: 'm-1' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const pending = { startedAt: new Date().toISOString(), containerId: 'reel-1', childIds: [] };
  await sendDuePost(pg, { ID: 7, Channel: 'instagram', PostType: 'campaign', SquareItemID: 'I', PostContent: { videoUrl: VIDEO, instagramPending: pending } }, null, 'X');
  assert.match(queries[0].sql, /'sent'/);
  assert.equal(JSON.parse(queries[0].params[2]).instagramPending, undefined);

  queries.length = 0;
  globalThis.fetch = async () => jsonResponse({ status_code: 'ERROR' });
  await sendDuePost(pg, { ID: 7, Channel: 'instagram', PostType: 'campaign', SquareItemID: 'I', PostContent: { videoUrl: VIDEO, instagramPending: pending } }, null, 'X');
  assert.match(queries[0].sql, /'failed'/);
  assert.match(queries[0].sql, /- 'instagramPending' - 'tiktokPending'/);
});
