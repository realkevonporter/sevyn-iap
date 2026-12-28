"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createServer } = require("../src/server.js");
const { Ledger } = require("../src/ledger.js");
const { createRegistry } = require("../src/providers/index.js");
const { createStripeProvider } = require("../src/providers/stripe.js");
const { createPayPalProvider } = require("../src/providers/paypal.js");
const client = require("../src/client.js");

const catalog = { apps: { tokrah: { products: [
  { id: "coins_100", title: "100 Coins", kind: "consumable", amountMinor: 99, currency: "USD" },
  { id: "premium_monthly", title: "Premium", kind: "subscription", amountMinor: 499, currency: "USD",
    stripe: { interval: "month" }, paypal: { planId: "P-TESTPLAN" } },
] } } };

function fakeProvider() {
  return {
    name: "fake", capabilities: { oneTime: true, subscription: true },
    configured: () => true, missing: () => [],
    async createCheckout({ purchase, successUrl }) {
      return { providerRef: `fake_${purchase.id}`, checkoutUrl: successUrl };
    },
    async verify() { return { status: "paid" }; },
    async handleWebhook({ rawBody }) {
      const e = JSON.parse(rawBody);
      return [{ eventId: e.id, type: e.type, status: e.status, purchaseId: e.purchaseId }];
    },
  };
}
async function withServer(opts, fn) {
  const registry = createRegistry({}, { extraProviders: [fakeProvider()] });
  const server = createServer({ catalog, ledger: new Ledger(null), registry, ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base, server); } finally { server.close(); }
}
const post = async (base, path, body) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  return { status: res.status, data: await res.json() };
};

test("catalog price is truth; client cannot name a price", async () => {
  await withServer({}, async (base) => {
    const { status, data } = await post(base, "/v1/checkout",
      { appId: "tokrah", productId: "coins_100", accountId: "kevon", provider: "fake", amountMinor: 1 });
    assert.equal(status, 201);
    assert.equal(data.purchase.amountMinor, 99);
    assert.equal(data.purchase.status, "pending");
  });
});

test("checkout → verify → entitlement → finish consumes consumable", async () => {
  await withServer({}, async (base) => {
    const { data } = await post(base, "/v1/checkout",
      { appId: "tokrah", productId: "coins_100", accountId: "kevon", provider: "fake" });
    const id = data.purchase.id;
    const v = await post(base, `/v1/purchases/${id}/verify`);
    assert.equal(v.data.purchase.status, "paid");
    let list = await (await fetch(`${base}/v1/accounts/kevon/purchases?appId=tokrah`)).json();
    assert.equal(list.entitlements.length, 1);
    await post(base, `/v1/purchases/${id}/finish`, { isConsumable: true });
    list = await (await fetch(`${base}/v1/accounts/kevon/purchases?appId=tokrah`)).json();
    assert.equal(list.entitlements.length, 0, "consumed consumable leaves entitlements");
    assert.equal(list.purchases.length, 1, "history remains");
  });
});

test("idempotency key replays same purchase, no double checkout", async () => {
  await withServer({}, async (base) => {
    const body = { appId: "tokrah", productId: "coins_100", accountId: "kevon", provider: "fake", idempotencyKey: "k1" };
    const a = await post(base, "/v1/checkout", body);
    const b = await post(base, "/v1/checkout", body);
    assert.equal(a.data.purchase.id, b.data.purchase.id);
  });
});

test("webhook replay deduped; refund is terminal vs late paid", async () => {
  await withServer({}, async (base) => {
    const { data } = await post(base, "/v1/checkout",
      { appId: "tokrah", productId: "premium_monthly", accountId: "kevon", provider: "fake" });
    const id = data.purchase.id;
    await post(base, "/webhooks/fake", { id: "evt1", type: "paid", status: "paid", purchaseId: id });
    await post(base, "/webhooks/fake", { id: "evt1", type: "paid", status: "paid", purchaseId: id });
    await post(base, "/webhooks/fake", { id: "evt2", type: "refund", status: "refunded", purchaseId: id });
    await post(base, "/webhooks/fake", { id: "evt3", type: "paid", status: "paid", purchaseId: id });
    const got = await (await fetch(`${base}/v1/purchases/${id}`)).json();
    assert.equal(got.purchase.status, "refunded");
  });
});

test("unconfigured provider and unknown product fail loud", async () => {
  await withServer({}, async (base) => {
    let r = await post(base, "/v1/checkout", { appId: "tokrah", productId: "coins_100", accountId: "k", provider: "stripe" });
    assert.equal(r.status, 503);
    assert.match(r.data.error.message, /STRIPE_SECRET_KEY/);
    r = await post(base, "/v1/checkout", { appId: "tokrah", productId: "nope", accountId: "k", provider: "fake" });
    assert.equal(r.status, 404);
  });
});

test("app key enforced when configured", async () => {
  await withServer({ appKeys: { tokrah: "sekret" } }, async (base) => {
    const res = await fetch(`${base}/v1/apps/tokrah/products`);
    assert.equal(res.status, 401);
    const ok = await fetch(`${base}/v1/apps/tokrah/products`, { headers: { "x-sevyn-app-key": "sekret" } });
    assert.equal(ok.status, 200);
    const { products } = await ok.json();
    assert.equal(products[0].localizedPrice, "$0.99");
    assert.equal(products[0].stripe, undefined, "provider ids stay server-side");
  });
});

test("stripe checkout session: catalog price, metadata, idempotency", async () => {
  let seen;
  const stripe = createStripeProvider({}, {
    secretKey: "sk_test_x", webhookSecret: "whsec_x",
    fetchImpl: async (url, opts) => {
      seen = { url, opts };
      return { ok: true, json: async () => ({ id: "cs_1", url: "https://checkout.stripe.com/x" }) };
    },
  });
  const out = await stripe.createCheckout({
    purchase: { id: "p1", appId: "tokrah", accountId: "kevon" },
    product: catalog.apps.tokrah.products[0],
    successUrl: "https://iap.example/return/success", cancelUrl: "https://iap.example/return/cancel",
  });
  assert.equal(out.checkoutUrl, "https://checkout.stripe.com/x");
  assert.match(seen.opts.body, /unit_amount%5D=99/);
  assert.match(seen.opts.body, /client_reference_id=p1/);
  assert.equal(seen.opts.headers["Idempotency-Key"], "sevyn-iap-p1");
});

test("stripe webhook: valid signature grants, forged throws", async () => {
  const stripe = createStripeProvider({}, { secretKey: "sk", webhookSecret: "whsec_x" });
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed",
    data: { object: { id: "cs_1", client_reference_id: "p1" } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", "whsec_x").update(`${t}.${body}`).digest("hex");
  const events = await stripe.handleWebhook({ headers: { "stripe-signature": `t=${t},v1=${sig}` }, rawBody: body });
  assert.equal(events[0].status, "paid");
  assert.equal(events[0].purchaseId, "p1");
  await assert.rejects(
    stripe.handleWebhook({ headers: { "stripe-signature": `t=${t},v1=${"0".repeat(64)}` }, rawBody: body }),
    /signature mismatch/);
});

test("paypal order: amount from catalog, approve link, capture on verify", async () => {
  const calls = [];
  const paypal = createPayPalProvider({}, {
    clientId: "cid", clientSecret: "sec", webhookId: "wh1",
    fetchImpl: async (url, opts) => {
      calls.push(url);
      if (url.endsWith("/v1/oauth2/token")) return { ok: true, json: async () => ({ access_token: "tok", expires_in: 3600 }) };
      if (url.endsWith("/v2/checkout/orders")) return { ok: true, json: async () => ({
        id: "ORDER1", links: [{ rel: "approve", href: "https://paypal.example/approve" }] }) };
      if (url.endsWith("/capture")) return { ok: true, json: async () => ({ status: "COMPLETED" }) };
      return { ok: true, json: async () => ({ status: "APPROVED" }) };
    },
  });
  const out = await paypal.createCheckout({
    purchase: { id: "p1", appId: "tokrah", accountId: "kevon" },
    product: catalog.apps.tokrah.products[0],
    successUrl: "https://iap.example/ok", cancelUrl: "https://iap.example/no",
  });
  assert.equal(out.providerRef, "ORDER1");
  assert.match(out.checkoutUrl, /approve/);
  const v = await paypal.verify({ purchase: { id: "p1", providerRef: "ORDER1" }, product: catalog.apps.tokrah.products[0] });
  assert.equal(v.status, "paid", "approved order is captured, not assumed paid");
  assert.ok(calls.some((u) => u.endsWith("/capture")));
});

test("paypal webhook without webhook id refuses unverified", async () => {
  const paypal = createPayPalProvider({}, { clientId: "c", clientSecret: "s" });
  await assert.rejects(paypal.handleWebhook({ headers: {}, rawBody: "{}" }), /PAYPAL_WEBHOOK_ID/);
});

test("client: expo-iap flow end to end against server", async () => {
  await withServer({}, async (base) => {
    let opened = null;
    client.configure({ serverUrl: base, appId: "tokrah", accountId: "kevon", provider: "fake",
      pollIntervalMs: 5, pollTimeoutMs: 5000, openUrl: async (url) => { opened = url; } });
    await client.initConnection();
    const products = await client.fetchProducts({ skus: ["coins_100"], type: "in-app" });
    assert.equal(products.length, 1);
    let heard = null;
    const sub = client.purchaseUpdatedListener((p) => { heard = p; });
    const purchase = await client.requestPurchase({ request: { apple: { sku: "coins_100" }, google: { skus: ["coins_100"] } }, type: "in-app" });
    assert.equal(purchase.status, "paid");
    assert.equal(heard.id, purchase.id);
    assert.ok(opened.includes("/return/success"));
    await client.finishTransaction({ purchase, isConsumable: true });
    assert.equal((await client.getAvailablePurchases()).length, 0);
    sub.remove();
    await client.endConnection();
  });
});
