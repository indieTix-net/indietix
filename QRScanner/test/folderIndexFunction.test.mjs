import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// infrastructure/static-site/folder-index.js: the CloudFront Function on the
// static site's default behavior that serves index.html for folder addresses
// (/help/), and its inline copy in the test environments' template.yaml.
const source = readFileSync(new URL('../../infrastructure/static-site/folder-index.js', import.meta.url), 'utf8');
const template = readFileSync(new URL('../../infrastructure/static-site/template.yaml', import.meta.url), 'utf8');
const sandbox = {};
vm.runInNewContext(`${source}\nthis.handler = handler;`, sandbox);
const run = (uri) => sandbox.handler({ request: { uri, headers: {} } });

test('folder addresses get index.html', () => {
  assert.equal(run('/help/').uri, '/help/index.html');
  assert.equal(run('/a/b/').uri, '/a/b/index.html');
});

test('/help redirects to /help/', () => {
  const res = run('/help');
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, '/help/');
});

test('files and the site root are left alone', () => {
  assert.equal(run('/').uri, '/');
  assert.equal(run('/help/index.html').uri, '/help/index.html');
  assert.equal(run('/help/05-at-the-door.html').uri, '/help/05-at-the-door.html');
  assert.equal(run('/login.html').uri, '/login.html');
  assert.equal(run('/privacy.html').uri, '/privacy.html');
});

test("template.yaml's inline copy matches folder-index.js", () => {
  const strip = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  const inline = template.split('FunctionCode: |\n')[1].split('\n\n')[0];
  const fileCode = source.slice(source.indexOf('function handler'));
  assert.equal(strip(inline), strip(fileCode));
});
