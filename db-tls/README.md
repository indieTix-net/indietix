# db-tls

**Last Edited:** 2026-12-18

Shared TLS settings for IndieTix's database connections (security review, December 2026, finding 10).

## What it does

- `databaseSsl(credentials)`: the `ssl` option for a `pg` connection described by a credentials secret. For an Aurora/RDS address (`*.rds.amazonaws.com`) TLS is always on, with Amazon's certificate checked, even when the secret has no `ssl` flag. Liberty Hall's secret doesn't have one, so before this its connections were unencrypted. Any other host gets TLS only when the secret says `"ssl": "true"`; local test databases stay plain.
- `databaseTls()`: the TLS settings on their own: `{ ca, rejectUnauthorized: true }`.

The certificate authorities come from `/var/runtime/ca-cert.pem`, which Lambda's Node runtime ships. It includes RDS's regional roots (checked for Node 22, including the `us-east-2` root production's cluster uses). The file is read once per container.

- **No file** (off Lambda): connections are still encrypted but the certificate isn't checked, and a warning is logged.
- **`DB_TLS_VERIFY=false`** on a function: the emergency switch. Encryption stays on, the check is skipped.
- **`DB_TLS_CA_FILE`**: points at a different bundle (used by the tests).

## Who uses it

QRScanner (`app.mjs`, `models/*`), getSquareOrders, smsOptInOptOut, marketingEngine, expireQRCodeSquareModifiers, squareTokenRefresher, DailyPgQueryAndSftp, clientSetup-Teardown, clientReporting, and test environments' SQL runner (`infrastructure/client-setup-teardown/sql-runner`).

It is CommonJS, so the CommonJS functions `require('db-tls')` and the ES-module ones `import { databaseSsl } from 'db-tls'`.

## How it ships: in each function's code, not as a layer

Unlike `sms-utils`, `ticket-pdf-lib` and `square-api-lib`, this package isn't a Lambda layer. A function can have at most 5 layers, and production QRScanner already has 5. Instead, `BUNDLED_PACKAGES="db-tls"` in `infrastructure/lib/repo-config.sh` makes `deploy.sh` and `bootstrap.sh` copy it into each function's own code bundle at `node_modules/db-tls`. A normal code deploy picks up a change, with no `attach-layer` step. Only small packages with no dependencies of their own should ship this way.

Each consumer also lists `"db-tls": "file:../db-tls"` in its `package.json` for its tests. `test/consumers.test.mjs` fails if a consumer stops using the package, keeps its own copy of the rules, or isn't bundled.

## Tests

```
npm test
```
