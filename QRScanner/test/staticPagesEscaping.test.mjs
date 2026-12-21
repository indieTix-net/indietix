import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

// Staff pages put buyer names, emails and event text into innerHTML. A buyer
// can type anything into their name, so every such value must be escaped, or
// a name like <img src=x onerror=...> runs as the staff member who opens the
// page (their login token is in the browser). auth-helper.js has the one
// shared helper, window.escapeHtml.
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'public');
const read = (file) => fs.readFileSync(path.join(PUBLIC, file), 'utf8');
const scripts = fs.readdirSync(PUBLIC).filter(f => f.endsWith('.js') && f !== 'config.js');
const pages = fs.readdirSync(PUBLIC).filter(f => f.endsWith('.html'));

function loadSharedEscape() {
  const sandbox = { window: {}, document: { addEventListener() {}, hidden: false }, localStorage: { getItem() { return null; } }, setInterval() {}, console };
  const block = read('auth-helper.js').match(/\/\/ ---- HTML ESCAPING ----[\s\S]*?\/\/ ---- END HTML ESCAPING ----/);
  assert.ok(block, 'auth-helper.js has the HTML ESCAPING block');
  vm.runInNewContext(block[0], sandbox);
  return sandbox.window.escapeHtml;
}

test('the shared helper escapes all five HTML characters, and null as empty', () => {
  const escapeHtml = loadSharedEscape();
  assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(0), '0');
});

test('no page escapes with the textContent trick, which leaves quotes alone (unsafe in attributes)', () => {
  for (const file of scripts) {
    assert.doesNotMatch(read(file), /\.textContent\s*=\s*[^;\n]*;\s*\n\s*(?:\/\/[^\n]*\n\s*)*return\s+\w+\.innerHTML/, file);
  }
});

test('every page that uses window.escapeHtml loads auth-helper.js first', () => {
  const users = new Set(scripts.filter(f => f !== 'auth-helper.js' && /window\.escapeHtml\(/.test(read(f))));
  for (const page of pages) {
    const html = read(page);
    for (const script of users) {
      const at = html.indexOf(`src="${script}"`);
      if (at === -1) continue;
      const helper = html.indexOf('src="auth-helper.js"');
      assert.ok(helper !== -1 && helper < at, `${page} loads ${script} without auth-helper.js before it`);
    }
  }
});

// Inside onclick="...", the browser decodes &#39; back to ' before running the
// JavaScript, so HTML escaping does not protect a quoted string there. Only
// numbers and fixed words may go in; text goes in as a JSON string literal.
test('no onclick handler wraps interpolated text in quotes', () => {
  const allowed = /^(?:card-\$\{index\}|\$\{channel\}|\$\{key\.qrCode\})$/; // index/channel are ours; skeleton QR codes are server-made letters and digits
  for (const file of scripts) {
    for (const m of read(file).matchAll(/onclick="[^"]*?'([^'"]*\$\{[^'"]*)'/g)) {
      assert.match(m[1], allowed, `${file}: ${m[0]}`);
    }
  }
});

// The Tickets and Orders row templates: every ${...} must be an escaped value
// (esc.x or h(...)), one of the helpers that escape themselves, or a fixed bit
// of markup chosen by a condition.
const SAFE_IN_ROWS = [
  /^esc\.\w+/, /^h\(/, /^window\.escapeHtml\(/,
  /^orderCell\(/, /^orderNumberLink\(/, /^formatDate\(/, /^formattedTotal$/, /^refundNote/, /^noActionsNote$/,
  /^index$/, /^checkedIn(?: \?|$)/, /^PRINT_AGENT_URL \?/, /^status === /, /^status\.toLowerCase\(\)\.replace\(/
];
for (const file of ['products.js', 'order.js']) {
  test(`${file}: row templates only insert escaped values`, () => {
    const text = read(file);
    const start = text.indexOf('row.innerHTML', text.indexOf('// ---- END ESCAPED ROW VALUES ----'));
    const end = text.indexOf('mobileCardsContainer.appendChild(card);', start);
    assert.ok(start > 0 && end > start, 'row template markers found');
    const expressions = [...text.slice(start, end).matchAll(/\$\{([^}`]*)/g)].map(m => m[1].trim());
    assert.ok(expressions.length > 20, 'found the row templates');
    for (const expression of expressions) {
      assert.ok(SAFE_IN_ROWS.some(re => re.test(expression)), `${file}: unescaped \${${expression}}`);
    }
  });
}

test('staff and public pages carry the Content-Security-Policy', () => {
  const skip = new Set(['privacy.html', 'terms.html', 'indietix-terms.html', 'indietix-privacy.html']);
  for (const page of pages) {
    if (skip.has(page) || page.startsWith('google')) continue;
    const meta = read(page).match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    assert.ok(meta, `${page} has no Content-Security-Policy`);
    for (const rule of ["object-src 'none'", "base-uri 'self'", "form-action 'self'"]) assert.ok(meta[1].includes(rule), `${page}: ${rule}`);
    assert.doesNotMatch(meta[1], /script-src[^;]*(?:\shttps:(?:\s|;)|\*)/, `${page}: scripts limited to named sites`);
  }
});
