import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

// Every function that connects to a venue database uses this package (no
// local copies of the TLS rules), declares it for its tests, and gets it
// copied into its code bundle at deploy time (BUNDLED_PACKAGES in
// infrastructure/lib/repo-config.sh). Missing the last part would deploy a
// function that can't start ("Cannot find package 'db-tls'").

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// folder -> [repo-config key, the source files that open database connections]
const CONSUMERS = {
  QRScanner: ['QRScanner', ['src/app.mjs', 'src/models/index.mjs']],
  getSquareOrders: ['getSquareOrders', ['src/index.mjs']],
  smsOptInOptOut: ['smsOptInOptOut', ['src/index.mjs']],
  marketingEngine: ['marketingEngine', ['src/index.mjs']],
  expireQRCodeSquareModifiers: ['expireQRCodeSquareModifiers', ['src/index.mjs']],
  squareTokenRefresher: ['squareTokenRefresher', ['src/index.mjs']],
  DailyPgQueryAndSftp: ['DailyPgQueryAndSftp', ['src/index.js']],
  'clientSetup-Teardown': ['clientSetup-Teardown', ['src/index.js']],
  clientReporting: ['clientReporting', ['src/index.js']]
};
const USES = /from 'db-tls'|require\('db-tls'\)/;
const LOCAL_COPY = /DATABASE TLS ----|ca-cert\.pem|rejectUnauthorized: false/;

function bundledPackages(repoKey) {
  const script = `SCRIPT_DIR="${path.join(ROOT, 'infrastructure')}"; . "$SCRIPT_DIR/lib/repo-config.sh"; load_config "$1"; printf %s "$BUNDLED_PACKAGES"`;
  return execFileSync('bash', ['-c', script, 'x', repoKey], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
}

for (const [folder, [repoKey, files]] of Object.entries(CONSUMERS)) {
  test(`${folder} uses the shared db-tls package`, () => {
    const sources = files.map((f) => read(`${folder}/${f}`));
    assert.ok(sources.some((s) => USES.test(s)), `${folder} doesn't import db-tls`);
    for (const [i, s] of sources.entries()) assert.doesNotMatch(s, LOCAL_COPY, `${folder}/${files[i]} has its own TLS rules`);
    const pkg = JSON.parse(read(`${folder}/package.json`));
    assert.equal(pkg.dependencies?.['db-tls'], 'file:../db-tls', `${folder}/package.json needs "db-tls": "file:../db-tls"`);
    assert.ok(bundledPackages(repoKey).includes('db-tls'), `repo-config.sh: ${repoKey} needs BUNDLED_PACKAGES="db-tls"`);
  });
}

test('the test-environment SQL runner uses it too', () => {
  const text = read('infrastructure/client-setup-teardown/sql-runner/index.mjs');
  assert.match(text, USES);
  assert.doesNotMatch(text, LOCAL_COPY);
  assert.match(read('infrastructure/bootstrap.sh'), /bundle_packages "\$SCRIPT_DIR\/client-setup-teardown\/sql-runner" db-tls/);
});

test('no other file in the repo carries its own copy', () => {
  let hits = '';
  try {
    hits = execFileSync('git', ['grep', '-l', '-e', 'ca-cert.pem', '--', '*.js', '*.mjs', ':!db-tls/'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (error) {
    if (error.status !== 1) throw error; // 1 = no matches
  }
  assert.equal(hits, '');
});
