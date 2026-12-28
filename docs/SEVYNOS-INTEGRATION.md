# SevynOS integration

## Client wiring (app-build)

SevynOS maps `expo-iap` in `v2/app-build/metro.config.js` (and the
Tokrah copy) to a stub today. The integration PR replaces that stub
with this repo's `src/client.js` (vendored byte-identical into both
shim copies, like the other real Expo implementations, with the
parity gate updated) and deletes the honest-reject stub. Per Kevon's
shim rule this is a replacement, not a patch.

Apps then configure once, e.g. in Tokrah startup:

```js
const iap = require("expo-iap");
iap.configure({
  serverUrl: "https://iap.sevynos.org",
  appId: "tokrah",
  accountId: currentUserId,       // who receives entitlements
  provider: "stripe",             // app's choice; "paypal" equally valid
  // openUrl defaults to the SevynOS host linker → Sevyn Browser
});
```

Existing expo-iap call sites (`useIAP`, `fetchProducts`,
`requestPurchase`, `finishTransaction`, listeners, legacy `*Async`)
run unchanged. On iOS/Android the same app keeps using real
StoreKit/Play Billing via upstream expo-iap — SevynOS is the third
store, with no platform cut.

## Server placement

Runs on the KVM box beside the Store backend and push relay:
`127.0.0.1:8792`, systemd unit in `deploy/`, Caddy terminates TLS
for `iap.sevynos.org` (DNS A record, DNS-only). See DEPLOY.md.

## Trust model

- Provider secrets and the price catalog exist only on the server.
- `accountId` is asserted by the app. Someone paying grants the
  named account — they cannot take anything from anyone. Reading
  purchases/entitlements for an account is low-sensitivity.
- The optional per-app key (`SEVYN_IAP_APP_KEYS`) identifies the app,
  not the user; it ships in the bundle and is not a user credential.
- Apps that need hard guarantees (e.g. crediting a server-side coin
  balance) must confirm the purchase from their own backend:
  `GET /v1/purchases/:id` server-to-server before crediting, and
  treat the client callback as a hint. Tokrah coin crediting should
  follow this path — client-reported purchases never mint coins.
- Refunds/revocations arrive by webhook and remove entitlements;
  app backends should reconcile on entitlement read, not cache
  forever.

## Tokrah specifics

Catalog example carries Tokrah coin packs + Premium. Before live:
confirm pack prices against the App Store tiers, create the PayPal
billing plan for Premium (Stripe needs no pre-created price — the
server builds `price_data` from the catalog; a `stripe.priceId` may
be pinned instead), register both webhook endpoints, sandbox-test
one purchase per provider, then flip `PAYPAL_ENV=live` + live Stripe
keys. Coins→TD economy rules are unchanged; this replaces only the
payment rail on SevynOS.
