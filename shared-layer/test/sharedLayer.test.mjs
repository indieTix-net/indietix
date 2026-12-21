import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

// The indietixShared layer (shared-layer/README.md): every function that
// imports one of IndieTix's shared packages gets the layer, in production
// (USES_SHARED_LAYER in repo-config.sh, for attach-layer/status) and in
// test environments (SharedLayerArn in its bootstrap template). A function
// that imports a package without the layer can't start.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const INFRA = path.join(ROOT, 'infrastructure');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const LAYER = JSON.parse(read('shared-layer/package.json')).indietixLayer;
const OLD_LAYERS = ['SmsUtilsLayerArn', 'TicketPdfLibLayerArn', 'SquareApiLibLayerArn'];

function repoConfig(key) {
  const script = `SCRIPT_DIR="${INFRA}"; . "$SCRIPT_DIR/lib/repo-config.sh"; load_config "$1"; printf '%s\\n%s\\n%s\\n%s' "$SRC_DIR" "$FILES" "$USES_SHARED_LAYER" "$ALL_REPOS"`;
  const out = execFileSync('bash', ['-c', script, 'x', key], { encoding: 'utf8' }).split('\n');
  return { srcDir: out[0], files: out.slice(1, -2).filter(Boolean), usesShared: out.at(-2) === 'true', allRepos: out.at(-1).split(' ') };
}
const sharedImports = (text) => LAYER.packages.filter((p) => new RegExp(`from '${p}'|require\\('${p}'\\)|import\\('${p}'\\)`).test(text));

// bootstrap.sh: sync_stack_source "<stack dir>" "<repo>"
const STACKS = Object.fromEntries([...read('infrastructure/bootstrap.sh').matchAll(/sync_stack_source "([\w-]+)" "([\w-]+)"/g)].map((m) => [m[2], m[1]]));
const REPOS = [...new Set([...repoConfig('QRScanner').allRepos, 'squareTokenRefresher'])];

test('the layer lists real packages, each with src/ and package.json', () => {
  assert.deepEqual(LAYER.packages.slice().sort(), ['db-tls', 'sms-utils', 'square-api-lib', 'ticket-pdf-lib']);
  for (const p of LAYER.packages) {
    assert.ok(fs.existsSync(path.join(ROOT, p, 'src')), p);
    assert.equal(JSON.parse(read(`${p}/package.json`)).name, p);
  }
});

for (const repo of REPOS) {
  test(`${repo}: shared layer attached exactly when its code imports a shared package`, () => {
    const cfg = repoConfig(repo);
    const used = new Set(cfg.files.filter((f) => /\.m?js$/.test(f)).flatMap((f) => sharedImports(fs.readFileSync(path.join(cfg.srcDir, f), 'utf8'))));
    assert.equal(cfg.usesShared, used.size > 0, `repo-config.sh USES_SHARED_LAYER for ${repo} (imports: ${[...used].join(', ') || 'none'})`);
    const pkg = JSON.parse(read(`${path.relative(ROOT, path.dirname(cfg.srcDir))}/package.json`));
    for (const p of used) assert.equal(pkg.dependencies?.[p], `file:../${p}`, `${repo}/package.json needs "${p}": "file:../${p}"`);
    if (STACKS[repo]) {
      const template = read(`infrastructure/${STACKS[repo]}/template.yaml`);
      assert.equal(template.includes('!Ref SharedLayerArn'), used.size > 0, `infrastructure/${STACKS[repo]}/template.yaml SharedLayerArn`);
      for (const old of OLD_LAYERS) assert.ok(!template.includes(old), `${STACKS[repo]} still has ${old}`);
    }
  });
}

test('every database-connecting function uses db-tls, with no local copy of the TLS rules', () => {
  for (const repo of ['QRScanner', 'getSquareOrders', 'smsOptInOptOut', 'marketingEngine', 'expireQRCodeSquareModifiers',
    'squareTokenRefresher', 'DailyPgQueryAndSftp', 'clientSetup-Teardown', 'clientReporting']) {
    const cfg = repoConfig(repo);
    const text = cfg.files.filter((f) => /\.m?js$/.test(f)).map((f) => fs.readFileSync(path.join(cfg.srcDir, f), 'utf8')).join('\n');
    assert.ok(sharedImports(text).includes('db-tls'), `${repo} doesn't import db-tls`);
    assert.doesNotMatch(text, /ca-cert\.pem|DATABASE TLS ----/, `${repo} has its own TLS rules`);
  }
  const runner = read('infrastructure/client-setup-teardown/sql-runner/index.mjs');
  assert.deepEqual(sharedImports(runner), ['db-tls']);
  const template = read('infrastructure/client-setup-teardown/template.yaml');
  assert.equal(template.match(/!Ref SharedLayerArn/g)?.length, 2, 'setup function + SQL runner both get the layer');
});

test('bootstrap publishes one shared layer and passes it to every stack that needs it', () => {
  const bootstrap = read('infrastructure/bootstrap.sh');
  assert.match(bootstrap, /publish_layer_sandbox "shared-layer"/);
  assert.doesNotMatch(bootstrap, /publish_layer_sandbox "(sms-utils|ticket-pdf-lib|square-api-lib)/);
  for (const dir of fs.readdirSync(INFRA)) {
    const file = path.join(INFRA, dir, 'template.yaml');
    if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('SharedLayerArn:')) continue;
    assert.match(bootstrap, new RegExp(`deploy_stack "${dir}" "[\\w-]+"[^\\n]*(\\\\\\n[^\\n]*)*SharedLayerArn=`), `${dir} stack gets SharedLayerArn`);
  }
});

test('the built layer: only the four packages at the top, each with its own dependencies, each loads', { timeout: 240000 }, async () => {
  const staging = path.join(ROOT, 'shared-layer', '.build');
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const script = `SCRIPT_DIR="${INFRA}"; STAGING="${staging}"; . "$SCRIPT_DIR/lib/repo-config.sh"; . "$SCRIPT_DIR/lib/build-helpers.sh"; build_layer_zip shared-layer`;
  const zip = execFileSync('bash', ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').at(-1);
  assert.ok(fs.existsSync(zip), zip);
  const modules = path.join(staging, 'layer-final-shared-layer', 'nodejs', 'node_modules');
  assert.deepEqual(fs.readdirSync(modules).sort(), LAYER.packages.slice().sort());
  assert.ok(fs.existsSync(path.join(modules, 'sms-utils', 'node_modules', '@aws-sdk', 'client-pinpoint-sms-voice-v2')));
  assert.ok(fs.existsSync(path.join(modules, 'ticket-pdf-lib', 'node_modules', 'pdf-lib')));
  assert.ok(!fs.existsSync(path.join(modules, 'sms-utils', 'node_modules', 'aws-sdk-client-mock')), 'no dev dependencies');
  // ticket-pdf-lib's peer @aws-sdk/client-s3 comes from the function's own
  // layer above it; here, shared-layer's own devDependency plays that part.
  for (const p of LAYER.packages) {
    const main = JSON.parse(fs.readFileSync(path.join(modules, p, 'package.json'), 'utf8')).main;
    const mod = await import(pathToFileURL(path.join(modules, p, main)).href);
    assert.ok(Object.keys(mod).length > 0, p);
  }
});
