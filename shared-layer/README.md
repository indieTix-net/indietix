# shared-layer

**Last Edited:** 2026-12-19

The definition of `indietixShared`, the one Lambda layer that carries IndieTix's own shared packages:

| Package | What it is |
|---|---|
| `sms-utils` | Phone normalization and the one SMS sender |
| `ticket-pdf-lib` | QR codes and ticket PDFs |
| `square-api-lib` | Every Square API call |
| `db-tls` | Database TLS with Aurora's certificate checked |

The list lives in `package.json` (`indietixLayer.packages`). Each package stays its own folder, with its own tests and README; this folder only says what goes into the layer.

## Why one layer

A Lambda function can have at most 5 layers. Production QRScanner had exactly 5: its own dependencies, `smsUtils`, `ticketPdfLib`, `squareApiLib` and `LambdaInsightsExtension`. `db-tls` had no room. With all four packages in one layer, QRScanner has 3 and every other function at most 2, and the next shared package joins this layer instead of taking a slot. One build and one version also replace three separately versioned layers. (December 2026.)

Every consumer carries all four packages, about 9.5 MB zipped (pdf-lib and the SMS client are most of it). Functions load only what they import.

## How it's built

`build_shared_layer_zip` in `infrastructure/lib/build-helpers.sh` puts each package at `nodejs/node_modules/<package>`, with **its own dependencies nested inside it** (`node_modules/<package>/node_modules`), installed from that package's own lockfile, production dependencies only.

So only the four package names sit at the layer's top level. Nothing in this layer can overwrite a function's own layer, or be overwritten by it, whatever the layer order. Layer order once crashed QRScanner, when a shared layer overwrote its newer AWS SDK files (2026-11-24).

Peer dependencies still come from the function: `ticket-pdf-lib`'s `@aws-sdk/client-s3` is found one level up, in the function's own layer, exactly as before.

## Who gets it

Each function whose code imports one of the packages has `USES_SHARED_LAYER="true"` in `infrastructure/lib/repo-config.sh` and `SharedLayerArn` in its bootstrap template:
- QRScanner, getSquareOrders, smsOptInOptOut, marketingEngine, expireQRCodeSquareModifiers, squareTokenRefresher (test environments only), DailyPgQueryAndSftp, clientSetup-Teardown and clientReporting.
- Test environments' SQL runner.

Consumers still list each package as `"<name>": "file:../<name>"` in their `package.json` for tests.

`test/sharedLayer.test.mjs` fails if any of that drifts. It also builds the layer and loads every package from it.

## Deploying

```bash
cd infrastructure
./deploy.sh deploy-layer shared-layer                # build + publish a new version (once)
./deploy.sh attach-layer shared-layer-QRScanner      # attach to one function
./deploy.sh status                                   # lists functions on an older version, or without it
```

`attach-layer shared-layer-<repo>` works with any repo key that uses the layer. It swaps the shared layer in place. On a function still using the old `smsUtils` / `ticketPdfLib` / `squareApiLib` layers, it takes the first one's slot and drops the others. A function that had none gets it first in the list. Every other layer (the function's own, Lambda Insights) stays where it is.

The package names didn't change, so current code works with the combined layer. Production can switch one function at a time, ahead of any code release. **Revert:** attach the old layer versions back (save `aws lambda get-function-configuration --query Layers` first).

`bootstrap.sh` publishes the layer once per test environment and passes it to every stack.
