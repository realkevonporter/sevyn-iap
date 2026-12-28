#!/usr/bin/env node
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const { loadCatalog, validateCatalog, getApp, getProduct, publicProduct } = require("./catalog.js");
const { Ledger, publicPurchase } = require("./ledger.js");
const { createRegistry } = require("./providers/index.js");
const { IapError, bad, notFound, unauthorized } = require("./errors.js");

/**
 * Sevyn IAP server. Holds provider secrets and the catalog; apps hold
 * neither. Flow: app asks for checkout (appId+productId+accountId) →
 * server creates a hosted Stripe/PayPal checkout at the catalog price →
 * buyer pays on the provider's page → signed webhook (primary) or
 * verify-on-return (secondary) marks the ledger paid → entitlement.
 */
function createServer(opts = {}) {
  const env = opts.env || process.env;
  const catalog = opts.catalog ? validateCatalog(opts.catalog)
    : loadCatalog(opts.catalogPath || env.SEVYN_IAP_CATALOG || "./catalog.json");
  const ledger = opts.ledger || new Ledger(opts.dataDir || env.SEVYN_IAP_DATA_DIR || "./data");
  const registry = opts.registry || createRegistry(env, opts.providerOpts);
  const publicBase = (opts.publicBase || env.SEVYN_IAP_PUBLIC_BASE || "").replace(/\/$/, "");
  // Optional per-app keys: SEVYN_IAP_APP_KEYS='{"tokrah":"..."}'. A key
  // identifies the app, not the user (it ships in the bundle) — see
  // docs/SEVYNOS-INTEGRATION.md for the trust model.
  const appKeys = opts.appKeys || (env.SEVYN_IAP_APP_KEYS ? JSON.parse(env.SEVYN_IAP_APP_KEYS) : {});

  function requireAppKey(req, appId) {
    const expected = appKeys[appId];
    if (!expected) return;
    const given = req.headers["x-sevyn-app-key"] || "";
    const a = Buffer.from(String(given)), b = Buffer.from(String(expected));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw unauthorized("bad app key");
  }
  function send(res, status, body) {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json" });
    res.end(data);
  }
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 1024 * 1024) throw bad("body too large"); chunks.push(c); }
    return Buffer.concat(chunks).toString("utf8");
  }
  async function readJson(req) {
    const raw = await readBody(req);
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { throw bad("invalid JSON body"); }
  }

  async function applyProviderEvent(providerName, ev) {
    if (ev.ignored || !ev.status) return;
    if (!ledger.claimEvent(`${providerName}:${ev.eventId}`)) return; // replay
    let purchase = ev.purchaseId ? ledger.get(ev.purchaseId) : null;
    if (!purchase && ev.providerRef) purchase = ledger.byProviderRef(providerName, ev.providerRef);
    if (!purchase) return; // event for a purchase we don't know; claimed, not granted
    ledger.update(purchase.id, {
      status: ev.status,
      ...(ev.currentPeriodEnd ? { currentPeriodEnd: ev.currentPeriodEnd } : {}),
    }, `webhook.${providerName}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);
      const base = publicBase || `http://${req.headers.host}`;

      if (req.method === "GET" && url.pathname === "/health")
        return send(res, 200, { ok: true, service: "sevyn-iap", providers: registry.status() });

      if (req.method === "GET" && (url.pathname === "/return/success" || url.pathname === "/return/cancel"))
        return send(res, 200, `<!doctype html><meta charset="utf-8"><title>Sevyn IAP</title>` +
          `<body style="font-family:system-ui;text-align:center;padding:3rem">` +
          (url.pathname.endsWith("success")
            ? "<h1>Payment received</h1><p>You can return to the app.</p>"
            : "<h1>Checkout cancelled</h1><p>No charge was made. You can return to the app.</p>") + "</body>");

      // Signed provider webhooks — raw body, verified inside the adapter.
      if (req.method === "POST" && parts[0] === "webhooks" && parts[1]) {
        const provider = registry.get(parts[1]);
        if (!provider) throw notFound(`unknown provider: ${parts[1]}`);
        const rawBody = await readBody(req);
        const events = await provider.handleWebhook({ headers: req.headers, rawBody });
        for (const ev of events) await applyProviderEvent(provider.name, ev);
        return send(res, 200, { received: true });
      }

      if (req.method === "GET" && parts[0] === "v1" && parts[1] === "apps" && parts[3] === "products") {
        const appId = decodeURIComponent(parts[2]);
        requireAppKey(req, appId);
        return send(res, 200, { appId, products: getApp(catalog, appId).products.map((p) => publicProduct(appId, p)) });
      }

      if (req.method === "POST" && url.pathname === "/v1/checkout") {
        const body = await readJson(req);
        const { appId, productId, accountId, provider: requested } = body;
        if (!appId || !productId || !accountId) throw bad("appId, productId, accountId are required");
        requireAppKey(req, appId);
        const product = getProduct(catalog, appId, productId); // price truth
        const provider = registry.resolve(requested);
        const { purchase, created } = ledger.createPurchase({
          appId, productId, accountId, provider: provider.name, kind: product.kind,
          amountMinor: product.amountMinor, currency: product.currency,
          idempotencyKey: body.idempotencyKey || null,
        });
        if (!created && purchase.checkoutUrl)
          return send(res, 200, { purchase: publicPurchase(purchase), checkoutUrl: purchase.checkoutUrl, provider: purchase.provider });
        const { providerRef, checkoutUrl } = await provider.createCheckout({
          purchase, product,
          successUrl: `${base}/return/success?purchase=${purchase.id}`,
          cancelUrl: `${base}/return/cancel?purchase=${purchase.id}`,
        });
        ledger.update(purchase.id, { providerRef, checkoutUrl });
        return send(res, 201, { purchase: publicPurchase(ledger.get(purchase.id)), checkoutUrl, provider: provider.name });
      }

      if (parts[0] === "v1" && parts[1] === "purchases" && parts[2]) {
        const purchase = ledger.get(decodeURIComponent(parts[2]));
        if (!purchase) throw notFound("unknown purchase");
        requireAppKey(req, purchase.appId);
        if (req.method === "GET" && parts.length === 3)
          return send(res, 200, { purchase: publicPurchase(purchase) });
        if (req.method === "POST" && parts[3] === "verify") {
          if (purchase.status === "pending" && purchase.providerRef) {
            const provider = registry.resolve(purchase.provider);
            const product = getProduct(catalog, purchase.appId, purchase.productId);
            const patch = await provider.verify({ purchase, product });
            ledger.update(purchase.id, patch, "verify");
          }
          return send(res, 200, { purchase: publicPurchase(ledger.get(purchase.id)) });
        }
        if (req.method === "POST" && parts[3] === "finish") {
          const body = await readJson(req);
          if (purchase.status !== "paid") throw bad(`cannot finish a ${purchase.status} purchase`);
          ledger.update(purchase.id, { finishedAt: new Date().toISOString() }, "finish");
          return send(res, 200, { purchase: publicPurchase(ledger.get(purchase.id)), isConsumable: Boolean(body.isConsumable) });
        }
      }

      if (req.method === "GET" && parts[0] === "v1" && parts[1] === "accounts" && parts[3] === "purchases") {
        const accountId = decodeURIComponent(parts[2]);
        const appId = url.searchParams.get("appId");
        if (!appId) throw bad("appId query param required");
        requireAppKey(req, appId);
        getApp(catalog, appId);
        return send(res, 200, {
          purchases: ledger.purchasesFor(appId, accountId).map(publicPurchase),
          entitlements: ledger.entitlementsFor(appId, accountId).map(publicPurchase),
        });
      }

      throw notFound(`no route: ${req.method} ${url.pathname}`);
    } catch (err) {
      const status = err instanceof IapError ? err.status : 500;
      if (status === 500) console.error(err);
      send(res, status, { error: { code: err.code || "ERR_SEVYN_IAP_INTERNAL", message: err.message } });
    }
  });
  server.sevynIap = { catalog, ledger, registry };
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8792);
  const host = process.env.HOST || "127.0.0.1";
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`sevyn-iap listening on http://${host}:${port}`);
    for (const p of server.sevynIap.registry.status())
      console.log(`  provider ${p.name}: ${p.configured ? "configured" : `NOT configured (missing ${p.missing.join(", ")})`}`);
  });
}
module.exports = { createServer };
