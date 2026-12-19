# square-api-lib

**Last Edited:** 2026-11-18

Shared Square REST API access for IndieTix, packaged as a Lambda layer.

## Why this exists

Every Lambda that talked to Square built its own URLs and auth headers: about 50 hand-rolled `fetch` calls across `getSquareOrders`, `QRScanner`, `expireQRCodeSquareModifiers`, `marketingEngine` and `squareTokenRefresher`, five separate copies of the `SQUARE_API_BASE` sandbox switch, two copies of the poster image upload and two of the catalog retrieve helper. All of them now go through this package, so there's one place that knows Square's address, the sandbox switch, and how the token is sent.

## What's in it

- `squareFetch(accessToken, path, init, { fetch })`: the base for every call. Builds the URL from `SQUARE_API_BASE` + `path` (query string included), adds `Authorization: Bearer <token>`, adds `Content-Type: application/json` when there's a string body, and returns Square's **raw Response**. Callers keep their own `response.ok` handling, which legitimately differs by call site (throw, return `"Unknown"`, send a 400/500 to the browser).
  - Pass `null` as the token for the OAuth token endpoint (`/oauth2/token`), which authenticates with the app's client secret in the body.
  - The optional 4th argument injects a fetch implementation (squareTokenRefresher's tests do).
- Catalog helpers: `retrieveCatalogObject`, `deleteCatalogObject`, `upsertCatalogObject`, `archiveItem`, `unarchiveItem` (sends the whole item back; all throw on non-OK), and `uploadCatalogImage` (multipart `POST /v2/catalog/images`, "file" then "request" part; returns the raw Response).
- `squareApiBase()`: `SQUARE_API_BASE` (sandbox) or Square's production address, read on every call.
- `isSquareSandbox()`: whether that base is Square's sandbox (QRScanner uses it for dashboard links and the OAuth page).
- `squareOnlineItemUrl(storeUrl, name, itemId)`: the Square Online page that sells an item (`<store>/product/<slug>/<itemId>`; a store address ending in `/product` still gives one). null without a store address or item id. Used for calendar events, marketing posts and public event pages.

Every call takes the venue's Square access token as its first argument. Nothing is read from module state, so one venue's token can't end up on another venue's call. No missing-token check and no `Square-Version` header, matching the code it replaced.

No runtime dependencies: Node 22's global `fetch`/`FormData`/`Blob`, looked up at call time, so consumers' tests keep stubbing `globalThis.fetch`.

## What goes through it

| Lambda | Square APIs |
|---|---|
| QRScanner | catalog (search, list, object create/read, batch-retrieve, image upload), payments, refunds, inventory, locations, OAuth token |
| getSquareOrders | orders, payments, customers, catalog |
| expireQRCodeSquareModifiers | catalog (search, retrieve, delete, archive, update) |
| marketingEngine | catalog (search, retrieve) |
| squareTokenRefresher | OAuth token refresh |

Not in it, on purpose: `infrastructure/lib/square-webhook.py` (a Python deploy-time script with its own single `square()` helper; it can't import a JS package), and getSquareOrders' `WebhooksHelper` from Square's SDK (verifies incoming webhook signatures; not an outgoing call).

## Differences from the code it replaced

- **Poster upload transport.** QRScanner used `form-data`'s `.submit()` over raw `https`; this uses `fetch` with a native `FormData`. Same parts, same order, same auth. It also made the upload testable for the first time (QRScanner's `squareItemCreation` tests). **Verify a poster upload against the Square sandbox before the first production deploy.**
- **`Content-Type` on bodyless GETs.** Some call sites sent `Content-Type: application/json` on GETs with no body; `squareFetch` sends it only with a body. Square ignores it either way.
- **`archiveItem` sends the whole item back (2026-11-20).** It used to send only `type`, `id`, `version` and `item_data`. Checked against the Square sandbox that day: Square then **drops the item's custom attributes (UseQRCode, Distributor, EventType) and its location list**. So every item the nightly expiry job archived in production lost its ticket flag; unarchived in Square's dashboard and sold again, it would make no tickets. `unarchiveItem` (new) sends the whole item too; both keep everything (sandbox-verified).
- **A null/undefined token** leaves the `Authorization` header off instead of sending `Bearer undefined`. Square answers 401 to both.

## Tests

```
npm install
npm test
```

## Using it

Consumers declare it as `"square-api-lib": "file:../square-api-lib"` (for tests) and get it at runtime from the shared `indietixShared` Lambda layer (see `shared-layer/README.md`):

```js
import * as squareApi from 'square-api-lib';
const response = await squareApi.squareFetch(token, `/v2/orders/${orderId}`, { method: 'GET' });
if (!response.ok) { /* this call site's own handling */ }
```

Consumers: expireQRCodeSquareModifiers, marketingEngine, QRScanner, getSquareOrders, and squareTokenRefresher (test environments only).
