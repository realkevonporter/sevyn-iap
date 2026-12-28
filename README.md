# Sevyn IAP

Open in-app purchases for [SevynOS](https://github.com/realkevonporter/sevynos) —
**Stripe and PayPal today, more payment services later**, behind one
expo-iap-compatible API. Its own repo, like the push relay, so payment
providers can be added without touching the OS.

> "IAP should be able to use stripe or PayPal (this should be its own
> repo too, because we'll add support for more services later)"
> — Kevon Porter, 2026-12-28

## Why

Apple and Google take 15–30% and gate what may be sold. SevynOS has no
such gate: an app sells through the payment service it chooses, keeps
what that service leaves (Stripe/PayPal ≈ 97% before their fees), and
the same purchase code an Expo app already ships (`expo-iap`) runs
unchanged on SevynOS.

## How it works

```
app (expo-iap API) ──► sevyn-iap server ──► Stripe Checkout / PayPal approve page
                              ▲                        │
                              └── signed webhook ◄─────┘  (buyer pays there)
                              └── entitlement ledger ──► app getAvailablePurchases()
```

- **No card data ever touches SevynOS, the app, or this server.**
  Checkout is hosted by Stripe / PayPal; the buyer pays on their page
  in Sevyn Browser.
- **Prices are server-side truth.** The catalog lives on the server;
  a checkout request names only `appId + productId + accountId`.
  A tampered client cannot name its own price.
- **Entitlements grant only on verified payment**: signed Stripe
  webhook (HMAC, timing-safe, 5-minute tolerance), PayPal
  `verify-webhook-signature` API check, or server-side pull of
  provider truth on return (PayPal orders are captured, not assumed).
  Unverified webhooks grant nothing and are refused loud.
- **Replay-safe ledger**: webhook event ids deduped, terminal states
  (refunded/revoked) sticky against late "paid" events, idempotency
  keys on checkout, append-only fsynced event log.
- **Consumables, non-consumables, subscriptions** on both providers
  (Stripe subscription-mode Checkout; PayPal Billing plans).
  Refunds/cancellations revoke entitlements via webhook.
- **Zero dependencies.** Node ≥ 20 stdlib only — nothing to audit but
  this repo, nothing to break on install.

## Providers

| Provider | One-time | Subscription | Checkout | Webhook verification |
|---|---|---|---|---|
| Stripe | ✅ Checkout Sessions | ✅ subscription mode | hosted | HMAC signature |
| PayPal | ✅ Orders v2 + capture | ✅ Billing plans | hosted approve | verify API |
| *yours* | see [docs/ADDING-A-PROVIDER.md](docs/ADDING-A-PROVIDER.md) | | | |

Adding a service = one adapter file + one registry line. Catalog,
ledger, entitlements, server routes, and the client API are
provider-blind by design.

## Quick start

```sh
cp catalog.example.json catalog.json   # edit: your apps + products + prices
cp .env.example .env                   # edit: provider secrets (never commit)
set -a; . ./.env; set +a
npm start                              # 127.0.0.1:8792, put Caddy in front
npm test                               # 11 tests, no network, no secrets
```

App side (SevynOS maps `expo-iap` to `src/client.js`):

```js
const iap = require("expo-iap");
iap.configure({ serverUrl: "https://iap.sevynos.org", appId: "tokrah",
                accountId: sevynId, provider: "stripe" }); // or "paypal"
const products = await iap.fetchProducts({ skus: ["coins_100"], type: "in-app" });
const purchase = await iap.requestPurchase({
  request: { apple: { sku: "coins_100" }, google: { skus: ["coins_100"] } },
  type: "in-app",
});
await iap.finishTransaction({ purchase, isConsumable: true });
```

`useIAP`, listeners, `getAvailablePurchases`, `restorePurchases`, and
the legacy `*Async` names are all implemented. Full wiring:
[docs/SEVYNOS-INTEGRATION.md](docs/SEVYNOS-INTEGRATION.md). Deploy:
[docs/DEPLOY.md](docs/DEPLOY.md).

## Honest limits

- **Not yet deployed / no live keys.** This repo is built and tested
  against mocked provider APIs; going live needs Stripe/PayPal
  accounts' keys in the server env, webhook endpoints registered with
  each provider, a DNS name + TLS, and a real test purchase per
  provider (sandbox first — PayPal defaults to sandbox explicitly).
- **Trust model:** `accountId` is asserted by the app; the optional
  per-app key identifies the app, not the user. Paying grants the
  named account (harmless to others); reading an account's purchases
  is low-sensitivity. Apps needing stronger guarantees proxy through
  their own backend and verify the purchase server-to-server.
- **Taxes, payouts, chargebacks** are the provider's domain (Stripe
  Tax / PayPal seller protection) — this service records entitlements,
  it is not a merchant of record.
- Subscription renewal periods update on provider webhooks; a missed
  webhook self-heals on the next `verify`.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
