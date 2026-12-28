# Adding a payment provider

One adapter file + one registry line. Everything else — catalog,
ledger, entitlements, routes, client — is provider-blind.

## The interface

Create `src/providers/<name>.js` exporting `create<Name>Provider(env, opts)`
returning:

```js
{
  name: "square",                       // lowercase, used in API + webhooks path
  capabilities: { oneTime: true, subscription: false, hostedCheckout: true },
  configured() { /* secrets present? */ },
  missing() { /* env var names still needed, for loud errors */ },

  // Create a hosted checkout at the CATALOG price. Never accept an
  // amount from the client; `product.amountMinor/currency` is truth.
  // Use purchase.id as the provider idempotency key + metadata/custom id
  // so webhooks can find the purchase again.
  async createCheckout({ purchase, product, successUrl, cancelUrl }) {
    return { providerRef, checkoutUrl };
  },

  // Pull provider truth for a pending purchase (return-from-browser).
  // Return a ledger patch: { status: "paid"|"pending"|"failed"|"cancelled"|"revoked",
  // currentPeriodEnd? }. Approval ≠ payment: capture/settle here if
  // the provider separates the two (PayPal does).
  async verify({ purchase, product }) { return { status: "pending" }; },

  // Verify the webhook signature FIRST; throw on any failure —
  // unverified events must grant nothing. Return normalized events:
  // [{ eventId, type, status, purchaseId, providerRef, currentPeriodEnd? }]
  // or [{ eventId, type, ignored: true }] for events we don't act on.
  // eventId must be stable per delivery for ledger dedupe.
  async handleWebhook({ headers, rawBody }) { return []; },
}
```

Register it in `src/providers/index.js`:

```js
registry.register(createSquareProvider(env, opts.square));
```

That is all. `POST /v1/checkout {provider:"square"}` and
`POST /webhooks/square` work immediately; `/health` reports its
configuration state.

## Rules (money — no exceptions)

1. **Hosted checkout only.** Card/bank credentials go to the
   provider's page, never through SevynOS, the app, or this server.
   An adapter that collects payment instruments will not be merged.
2. **Catalog price is truth.** Charge `product.amountMinor`; ignore
   any amount a client sends (the server already strips it — keep it
   that way).
3. **Verify before granting.** Webhook signature or provider-truth
   pull; a browser return URL alone proves nothing.
4. **Idempotent.** Provider idempotency key derived from
   `purchase.id`; webhook `eventId` stable for dedupe.
5. **Secrets from env only**, named `<PROVIDER>_…`, listed in
   `.env.example`, never logged, never in the catalog or client.
6. **Loud when unconfigured.** `configured()` false → checkout
   refuses naming the missing env vars. No silent fallback to
   another provider when the app asked for a specific one.
7. **Tests with mocked fetch** covering: checkout request shape
   (catalog amount, purchase id linkage), verify transitions,
   webhook accept + forged-reject. See `test/iap.test.js`.
