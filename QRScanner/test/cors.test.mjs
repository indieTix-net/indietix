import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer } from './helpers/testServer.mjs';

// Only this environment's static site and venue addresses may call the API
// from a browser (the Public API, /v1, stays open to any site).

let ctx;
let corsAllowedOrigin;
before(async () => {
  ctx = await startTestServer();
  ({ corsAllowedOrigin } = await import('../src/app.mjs'));
});
after(async () => {
  delete process.env.CORS_ALLOWED_ORIGINS;
  delete process.env.VENUE_SITE_DOMAIN;
  await stopTestServer(ctx);
});

const env = { CORS_ALLOWED_ORIGINS: 'https://d123.cloudfront.net, https://old.example.org/', VENUE_SITE_DOMAIN: 'indietix.net' };

test('allowed: listed static sites and https venue addresses', () => {
  assert.equal(corsAllowedOrigin('https://d123.cloudfront.net', '/api/products', env), 'https://d123.cloudfront.net');
  assert.equal(corsAllowedOrigin('https://old.example.org', '/api/products', env), 'https://old.example.org');
  assert.equal(corsAllowedOrigin('https://libertyhall.indietix.net', '/api/products', env), 'https://libertyhall.indietix.net');
  assert.equal(corsAllowedOrigin('https://indietix.net', '/api/products', env), 'https://indietix.net');
});

test('refused: other sites, look-alikes, http, ports, nested names', () => {
  for (const origin of ['https://evil.example.com', 'https://indietix.net.evil.com', 'https://evilindietix.net',
    'http://libertyhall.indietix.net', 'https://libertyhall.indietix.net:8443', 'https://a.b.indietix.net', 'null', 'not a url']) {
    assert.equal(corsAllowedOrigin(origin, '/api/products', env), null, origin);
  }
});

test('the Public API and unconfigured installs allow any site; no Origin, no header', () => {
  assert.equal(corsAllowedOrigin('https://evil.example.com', '/v1/tickets', env), '*');
  assert.equal(corsAllowedOrigin('https://evil.example.com', '/api/products', {}), '*');
  assert.equal(corsAllowedOrigin(undefined, '/api/products', env), null);
});

test('preflight: allowed origin gets methods and headers; others get none', async () => {
  process.env.CORS_ALLOWED_ORIGINS = 'https://site.example';
  const ok = await ctx.request('OPTIONS', '/api/products', { headers: { origin: 'https://site.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://site.example');
  assert.match(ok.headers.get('access-control-allow-headers'), /Authorization/);
  const no = await ctx.request('OPTIONS', '/api/products', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
  assert.equal(no.status, 204);
  assert.equal(no.headers.get('access-control-allow-origin'), null);
  const real = await ctx.request('GET', '/api/client', { token: ctx.clientToken, headers: { origin: 'https://site.example' } });
  assert.equal(real.status, 200);
  assert.equal(real.headers.get('access-control-allow-origin'), 'https://site.example');
  assert.match(real.headers.get('vary') || '', /Origin/);
});
