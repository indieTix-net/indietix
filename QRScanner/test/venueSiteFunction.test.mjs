import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// infrastructure/static-site/venue-legal-pages.js: the CloudFront Function
// that maps <name>.indietix.net's legal and event pages to venue-sites/<name>/.
const source = readFileSync(new URL('../../infrastructure/static-site/venue-legal-pages.js', import.meta.url), 'utf8');
const sandbox = {};
vm.runInNewContext(`${source}\nthis.handler = handler;`, sandbox);

const run = (host, uri) => sandbox.handler({ request: { uri, headers: host ? { host: { value: host } } : {} } });
const uriFor = (host, uri) => run(host, uri).uri;

test('legal pages on a venue address come from its folder; other hosts pass through', () => {
  assert.equal(uriFor('libertyhall.indietix.net', '/privacy.html'), '/venue-sites/libertyhall/privacy.html');
  assert.equal(uriFor('dyme6dznlnzgk.cloudfront.net', '/privacy.html'), '/privacy.html');
  assert.equal(uriFor('libertyhall.indietix.net', '/index.html'), '/index.html');
});

test('event pages on a venue address come from its events folder, with index.html for folders', () => {
  assert.equal(uriFor('libertyhall.indietix.net', '/events/'), '/venue-sites/libertyhall/events/index.html');
  assert.equal(uriFor('libertyhall.indietix.net', '/events/chronovisor-2026/'), '/venue-sites/libertyhall/events/chronovisor-2026/index.html');
  assert.equal(uriFor('libertyhall.indietix.net', '/events/chronovisor-2026/2026-12-05-1900.html'), '/venue-sites/libertyhall/events/chronovisor-2026/2026-12-05-1900.html');
  assert.equal(uriFor('LibertyHall.IndieTix.net', '/events/sitemap.xml'), '/venue-sites/libertyhall/events/sitemap.xml');
});

test('robots.txt on a venue address comes from its folder; other hosts pass through', () => {
  assert.equal(uriFor('libertyhall.indietix.net', '/robots.txt'), '/venue-sites/libertyhall/robots.txt');
  assert.equal(uriFor('dyme6dznlnzgk.cloudfront.net', '/robots.txt'), '/robots.txt');
  assert.equal(uriFor('libertyhall.indietix.net', '/events/robots.txt'), '/venue-sites/libertyhall/events/robots.txt');
});

test('/events redirects to /events/', () => {
  const res = run('libertyhall.indietix.net', '/events');
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, '/events/');
});

test('odd event paths and hosts are left alone', () => {
  assert.equal(uriFor('libertyhall.indietix.net', '/events/../site.json'), '/events/../site.json');
  assert.equal(uriFor('libertyhall.indietix.net', '/events/a/..%2fx'), '/events/a/..%2fx');
  assert.equal(uriFor('libertyhall.indietix.net', '/events/Upper.html'), '/events/Upper.html');
  assert.equal(uriFor('dyme6dznlnzgk.cloudfront.net', '/events/'), '/events/');
  assert.equal(uriFor('a--b.indietix.net', '/events/'), '/events/');
  assert.equal(uriFor(null, '/events/'), '/events/');
  assert.equal(uriFor('libertyhall.indietix.net', '/eventsx'), '/eventsx');
});
