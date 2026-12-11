import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { resolveMetaPageToken, sendFacebookPost, fitImageForInstagram, sendInstagramPost, sendTikTokPost, postImageUrls, __setCurrentClientConfigForTesting } from '../src/index.mjs';

const s3Mock = mockClient(S3Client);
const originalFetch = globalThis.fetch;
const META = { META_PAGE_ACCESS_TOKEN: 'system-user-token', META_PAGE_ID: 'page-123', META_IG_BUSINESS_ID: 'ig-456', S3_BUCKET_PREFIX: 'indietix-' };

const image = (width, height, format = 'jpeg') =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } })[format]().toBuffer();
const jsonResponse = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

beforeEach(() => {
  s3Mock.reset();
  __setCurrentClientConfigForTesting({ ...META });
});
after(() => { globalThis.fetch = originalFetch; });

test('resolveMetaPageToken: swaps a system-user token for the Page token', async () => {
  globalThis.fetch = async (url) => {
    assert.match(url, /\/page-123\?fields=access_token&access_token=system-user-token/);
    return jsonResponse({ access_token: 'page-token', id: 'page-123' });
  };
  assert.equal(await resolveMetaPageToken(), 'page-token');
});

test('resolveMetaPageToken: falls back to the stored token when the lookup fails', async () => {
  globalThis.fetch = async () => jsonResponse({ error: { message: 'nope' } }, false);
  assert.equal(await resolveMetaPageToken(), 'system-user-token');
  globalThis.fetch = async () => { throw new Error('network down'); };
  assert.equal(await resolveMetaPageToken(), 'system-user-token');
});

test('sendFacebookPost: posts the photo with the Page token, not the stored one', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options?.body ? Object.fromEntries(options.body) : null });
    if (/fields=access_token/.test(url)) return jsonResponse({ access_token: 'page-token' });
    return jsonResponse({ id: 'photo-1', post_id: 'page-123_post-1' });
  };
  const result = await sendFacebookPost({ PostContent: { caption: 'Tonight!', imageUrl: 'https://img.example/poster.jpg' } });
  assert.equal(result.platformPostId, 'page-123_post-1');
  const post = calls.find(c => /\/photos$/.test(c.url));
  assert.equal(post.body.access_token, 'page-token');
  assert.equal(post.body.url, 'https://img.example/poster.jpg');
  assert.equal(post.body.caption, 'Tonight!');
});

test('fitImageForInstagram: a 2:3 poster becomes a 1080x1350 JPEG (4:5)', async () => {
  const out = await fitImageForInstagram(await image(800, 1200));
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1080, 1350]);
});

test('fitImageForInstagram: a very wide image becomes 1.91:1', async () => {
  const meta = await sharp(await fitImageForInstagram(await image(3000, 1000))).metadata();
  assert.deepEqual([meta.width, meta.height], [1080, 565]);
});

test('fitImageForInstagram: an in-range JPEG is left alone; an in-range PNG is converted, same shape', async () => {
  assert.equal(await fitImageForInstagram(await image(1000, 1000)), null);
  const meta = await sharp(await fitImageForInstagram(await image(1000, 1000, 'png'))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1080, 1080]);
});

test('sendInstagramPost: a poster is fitted, uploaded publicly and published from the fitted copy', async () => {
  s3Mock.on(PutObjectCommand).resolves({});
  const poster = await image(800, 1200);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options?.body ? Object.fromEntries(options.body) : null });
    if (url === 'https://img.example/poster.jpg') return { ok: true, arrayBuffer: async () => poster };
    if (/\/ig-456\/media$/.test(url)) return jsonResponse({ id: 'container-1' });
    if (/container-1\?fields=status_code/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    if (/media_publish$/.test(url)) return jsonResponse({ id: 'ig-media-1' });
    throw new Error(`unexpected fetch ${url}`);
  };

  const result = await sendInstagramPost({ ID: 42, PostContent: { caption: 'Tonight!', imageUrl: 'https://img.example/poster.jpg' } }, 'M5E5N7KAHZA7Q');

  assert.equal(result.platformPostId, 'ig-media-1');
  const upload = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input;
  assert.equal(upload.Bucket, 'indietix-m5e5n7kahza7q');
  assert.match(upload.Key, /^digest-generated\/instagram_42_\d+\.jpg$/);
  const container = calls.find(c => /\/ig-456\/media$/.test(c.url));
  assert.equal(container.body.image_url, `https://indietix-m5e5n7kahza7q.s3.us-east-2.amazonaws.com/${upload.Key}`);
  assert.equal(result.instagramImageUrl, container.body.image_url);
});

test('sendInstagramPost: an image already in range is published as-is, nothing uploaded', async () => {
  const square = await image(1000, 1000);
  let containerImage;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://img.example/square.jpg') return { ok: true, arrayBuffer: async () => square };
    if (/\/media$/.test(url)) { containerImage = Object.fromEntries(options.body).image_url; return jsonResponse({ id: 'c-2' }); }
    if (/fields=status_code/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    return jsonResponse({ id: 'ig-media-2' });
  };
  await sendInstagramPost({ ID: 43, PostContent: { caption: 'x', imageUrl: 'https://img.example/square.jpg' } }, 'M5E5N7KAHZA7Q');
  assert.equal(containerImage, 'https://img.example/square.jpg');
  assert.equal(s3Mock.commandCalls(PutObjectCommand).length, 0);
});

// ---- several images per post ----

test('postImageUrls: imageUrls wins (in order, max 10); else imageUrl; else none', () => {
  assert.deepEqual(postImageUrls({ imageUrl: 'a', imageUrls: ['b', '', null, 'c'] }), ['b', 'c']);
  assert.deepEqual(postImageUrls({ imageUrl: 'a' }), ['a']);
  assert.deepEqual(postImageUrls({ imageUrl: 'a', imageUrls: [] }), ['a']);
  assert.deepEqual(postImageUrls({}), []);
  assert.equal(postImageUrls({ imageUrls: Array.from({ length: 12 }, (_, i) => `u${i}`) }).length, 10);
});

test('sendFacebookPost: several images are uploaded unpublished, then one feed post attaches them in order', async () => {
  const calls = [];
  let photo = 0;
  globalThis.fetch = async (url, options) => {
    const body = options?.body ? [...options.body.entries()] : null;
    calls.push({ url, body });
    if (/fields=access_token/.test(url)) return jsonResponse({ access_token: 'page-token' });
    if (/\/photos$/.test(url)) return jsonResponse({ id: `photo-${++photo}` });
    if (/\/feed$/.test(url)) return jsonResponse({ id: 'page-123_post-9' });
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await sendFacebookPost({ PostContent: { caption: 'Two pics', imageUrl: 'https://img.example/a.jpg', imageUrls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'] } });
  assert.equal(result.platformPostId, 'page-123_post-9');
  const uploads = calls.filter(c => /\/photos$/.test(c.url)).map(c => Object.fromEntries(c.body));
  assert.deepEqual(uploads.map(u => [u.url, u.published, u.access_token]), [
    ['https://img.example/a.jpg', 'false', 'page-token'],
    ['https://img.example/b.jpg', 'false', 'page-token']
  ]);
  const feed = Object.fromEntries(calls.find(c => /\/feed$/.test(c.url)).body);
  assert.equal(feed.message, 'Two pics');
  assert.equal(feed['attached_media[0]'], JSON.stringify({ media_fbid: 'photo-1' }));
  assert.equal(feed['attached_media[1]'], JSON.stringify({ media_fbid: 'photo-2' }));
});

test('sendFacebookPost: a failed photo upload in a multi-image post fails the post with which image', async () => {
  globalThis.fetch = async (url) => {
    if (/fields=access_token/.test(url)) return jsonResponse({ access_token: 'page-token' });
    if (/\/photos$/.test(url)) return jsonResponse({ error: { message: 'bad image' } }, false);
    throw new Error(`unexpected fetch ${url}`);
  };
  await assert.rejects(() => sendFacebookPost({ PostContent: { caption: 'x', imageUrls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'] } }), /image 1 of 2.*bad image/);
});

test('fitImageForInstagram: a forced ratio puts every image on the same 4:5 shape', async () => {
  const wide = await sharp(await fitImageForInstagram(await image(1600, 900), 4 / 5)).metadata();
  assert.deepEqual([wide.width, wide.height], [1080, 1350]);
  assert.equal(await fitImageForInstagram(await image(1080, 1350), 4 / 5), null);
  assert.notEqual(await fitImageForInstagram(await image(1000, 1000), 4 / 5), null);
});

test('sendInstagramPost: several images become a carousel, all fitted to 4:5, caption on the carousel only', async () => {
  s3Mock.on(PutObjectCommand).resolves({});
  const poster = await image(800, 1200);
  const wide = await image(1600, 900);
  const containers = [];
  let published;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://img.example/poster.jpg') return { ok: true, arrayBuffer: async () => poster };
    if (url === 'https://img.example/wide.jpg') return { ok: true, arrayBuffer: async () => wide };
    if (/\/ig-456\/media$/.test(url)) { containers.push(Object.fromEntries(options.body)); return jsonResponse({ id: `c-${containers.length}` }); }
    if (/fields=status_code/.test(url)) return jsonResponse({ status_code: 'FINISHED' });
    if (/media_publish$/.test(url)) { published = Object.fromEntries(options.body); return jsonResponse({ id: 'ig-carousel-1' }); }
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await sendInstagramPost({ ID: 50, PostContent: { caption: 'Swipe!', imageUrls: ['https://img.example/poster.jpg', 'https://img.example/wide.jpg'] } }, 'M5E5N7KAHZA7Q');

  assert.equal(result.platformPostId, 'ig-carousel-1');
  assert.equal(containers.length, 3);
  assert.equal(containers[0].is_carousel_item, 'true');
  assert.equal(containers[1].is_carousel_item, 'true');
  assert.equal(containers[0].caption, undefined);
  assert.deepEqual([containers[2].media_type, containers[2].children, containers[2].caption], ['CAROUSEL', 'c-1,c-2', 'Swipe!']);
  assert.equal(published.creation_id, 'c-3');
  const uploads = s3Mock.commandCalls(PutObjectCommand).map(call => call.args[0].input);
  assert.equal(uploads.length, 2);
  assert.match(uploads[0].Key, /^digest-generated\/instagram_50_0_\d+\.jpg$/);
  assert.match(uploads[1].Key, /^digest-generated\/instagram_50_1_\d+\.jpg$/);
  for (const upload of uploads) {
    const meta = await sharp(upload.Body).metadata();
    assert.deepEqual([meta.width, meta.height], [1080, 1350]);
  }
  assert.equal(result.instagramImageUrls.length, 2);
});

test('sendTikTokPost: sends every image as the photo post, in order', async () => {
  __setCurrentClientConfigForTesting({ TIKTOK_ACCESS_TOKEN: 'tt-token' });
  let initBody;
  globalThis.fetch = async (url, options) => {
    if (/creator_info/.test(url)) return jsonResponse({ data: { privacy_level_options: ['PUBLIC_TO_EVERYONE'] }, error: { code: 'ok' } });
    if (/content\/init/.test(url)) { initBody = JSON.parse(options.body); return jsonResponse({ data: { publish_id: 'pub-1' }, error: { code: 'ok' } }); }
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await sendTikTokPost(null, { PostContent: { caption: 'x', imageUrls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'] } }, 'M5E5N7KAHZA7Q');
  assert.equal(result.platformPostId, 'pub-1');
  assert.deepEqual(initBody.source_info.photo_images, ['https://img.example/a.jpg', 'https://img.example/b.jpg']);
});
