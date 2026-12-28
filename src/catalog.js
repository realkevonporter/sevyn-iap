"use strict";
const fs = require("node:fs");
const { bad, notFound } = require("./errors.js");

const KINDS = new Set(["consumable", "non-consumable", "subscription"]);

/**
 * The catalog is server-side truth. Prices NEVER come from the client:
 * a checkout request names appId + productId only, and the amount charged
 * is read from here. That is the whole anti-tamper story.
 */
function validateCatalog(raw) {
  if (!raw || typeof raw !== "object" || !raw.apps || typeof raw.apps !== "object")
    throw bad("catalog must be { apps: { <appId>: { products: [...] } } }");
  for (const [appId, app] of Object.entries(raw.apps)) {
    if (!Array.isArray(app.products)) throw bad(`catalog app ${appId}: products must be an array`);
    const seen = new Set();
    for (const p of app.products) {
      if (!p.id || typeof p.id !== "string") throw bad(`catalog app ${appId}: product missing id`);
      if (seen.has(p.id)) throw bad(`catalog app ${appId}: duplicate product ${p.id}`);
      seen.add(p.id);
      if (!KINDS.has(p.kind)) throw bad(`product ${p.id}: kind must be consumable|non-consumable|subscription`);
      if (!Number.isInteger(p.amountMinor) || p.amountMinor < 0)
        throw bad(`product ${p.id}: amountMinor must be a non-negative integer (minor units, e.g. cents)`);
      if (!/^[A-Z]{3}$/.test(p.currency || "")) throw bad(`product ${p.id}: currency must be ISO 4217 uppercase`);
      if (!p.title) throw bad(`product ${p.id}: title required`);
    }
  }
  return raw;
}

function loadCatalog(path) {
  return validateCatalog(JSON.parse(fs.readFileSync(path, "utf8")));
}

function getApp(catalog, appId) {
  const app = catalog.apps[appId];
  if (!app) throw notFound(`unknown app: ${appId}`);
  return app;
}
function getProduct(catalog, appId, productId) {
  const product = getApp(catalog, appId).products.find((p) => p.id === productId);
  if (!product) throw notFound(`unknown product: ${appId}/${productId}`);
  return product;
}
/** Public shape — provider ids (Stripe price, PayPal plan) stay server-side. */
function publicProduct(appId, p) {
  return {
    id: p.id,
    productId: p.id,
    appId,
    title: p.title,
    description: p.description || "",
    kind: p.kind,
    type: p.kind === "subscription" ? "subs" : "in-app",
    amountMinor: p.amountMinor,
    price: p.amountMinor / 100,
    currency: p.currency,
    localizedPrice: formatPrice(p.amountMinor, p.currency),
  };
}
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "HUF", "TWD", "UGX"]);
function minorToDecimal(amountMinor, currency) {
  if (ZERO_DECIMAL.has(currency)) return String(amountMinor);
  return (amountMinor / 100).toFixed(2);
}
function formatPrice(amountMinor, currency) {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
      ZERO_DECIMAL.has(currency) ? amountMinor : amountMinor / 100
    );
  } catch {
    return `${minorToDecimal(amountMinor, currency)} ${currency}`;
  }
}
module.exports = { validateCatalog, loadCatalog, getApp, getProduct, publicProduct, minorToDecimal, formatPrice, ZERO_DECIMAL };
