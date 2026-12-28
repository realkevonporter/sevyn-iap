"use strict";
/**
 * Sevyn IAP client — the expo-iap-compatible surface SevynOS apps call.
 * On SevynOS, app-build maps `expo-iap` to this module (see
 * docs/SEVYNOS-INTEGRATION.md), so an Expo app's purchase code runs
 * unchanged; checkout happens on Stripe's / PayPal's hosted page in
 * Sevyn Browser, and entitlement truth lives on the sevyn-iap server.
 *
 * configure() once at startup:
 *   const iap = require("expo-iap");
 *   iap.configure({ serverUrl, appId, accountId, provider: "stripe"|"paypal", openUrl });
 * openUrl defaults to the SevynOS host linker when present.
 */
let config = null;
let connected = false;
const purchaseListeners = new Set();
const errorListeners = new Set();

function configure(opts) {
  if (!opts || !opts.serverUrl || !opts.appId) throw new Error("sevyn-iap configure: serverUrl and appId required");
  config = {
    pollIntervalMs: 2000,
    pollTimeoutMs: 10 * 60 * 1000,
    ...opts,
    serverUrl: String(opts.serverUrl).replace(/\/$/, ""),
  };
  return config;
}
function requireConfig() {
  if (!config) {
    const err = new Error("sevyn-iap: configure({ serverUrl, appId, accountId }) must be called before use");
    err.code = "ERR_SEVYN_IAP_NOT_CONFIGURED";
    throw err;
  }
  return config;
}
async function api(pathName, opts = {}) {
  const c = requireConfig();
  const fetchImpl = c.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
  if (!fetchImpl) throw new Error("sevyn-iap: no fetch available in this runtime");
  const res = await fetchImpl(`${c.serverUrl}${pathName}`, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(c.appKey ? { "x-sevyn-app-key": c.appKey } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || `sevyn-iap server ${res.status}`);
    err.code = (data.error && data.error.code) || "ERR_SEVYN_IAP_SERVER";
    throw err;
  }
  return data;
}
function emitPurchase(p) { for (const fn of purchaseListeners) try { fn(p); } catch {} }
function emitError(e) { for (const fn of errorListeners) try { fn(e); } catch {} }

async function initConnection() { requireConfig(); connected = true; return true; }
async function endConnection() { connected = false; return true; }

async function fetchProducts(params = {}) {
  const c = requireConfig();
  const { products } = await api(`/v1/apps/${encodeURIComponent(c.appId)}/products`);
  let out = products;
  if (params.skus && params.skus.length) out = out.filter((p) => params.skus.includes(p.id));
  if (params.type) out = out.filter((p) => p.type === params.type);
  return out;
}
function skuFromRequest(params) {
  if (!params) return null;
  if (params.sku) return params.sku;
  const r = params.request || {};
  return (r.sevyn && r.sevyn.sku) || (r.apple && r.apple.sku) || (r.ios && r.ios.sku) ||
    (r.google && r.google.skus && r.google.skus[0]) || (r.android && r.android.skus && r.android.skus[0]) || null;
}
function providerFromRequest(params) {
  const c = requireConfig();
  return (params && params.request && params.request.sevyn && params.request.sevyn.provider) ||
    (params && params.provider) || c.provider || undefined;
}
async function openCheckout(url) {
  const c = requireConfig();
  if (c.openUrl) return c.openUrl(url);
  // SevynOS host surfaces, in order of preference.
  const Sevyn = typeof globalThis !== "undefined" && globalThis.Sevyn;
  if (Sevyn && typeof Sevyn.openUrl === "function") return Sevyn.openUrl(url);
  if (Sevyn && typeof Sevyn.open === "function") return Sevyn.open(url);
  throw new Error("sevyn-iap: no openUrl configured and no SevynOS host linker present");
}

/**
 * Start a purchase. Opens hosted checkout, then polls the server
 * (which asks the provider / receives its webhook) until paid,
 * failed, cancelled, or timeout. Resolves with the purchase and
 * also emits purchaseUpdatedListener, matching expo-iap semantics.
 */
async function requestPurchase(params = {}) {
  const c = requireConfig();
  const sku = skuFromRequest(params);
  if (!sku) throw new Error("sevyn-iap requestPurchase: no sku in request");
  if (!c.accountId) throw new Error("sevyn-iap: accountId must be configured (who receives the entitlement)");
  try {
    const { purchase, checkoutUrl } = await api("/v1/checkout", {
      method: "POST",
      body: {
        appId: c.appId, productId: sku, accountId: c.accountId,
        provider: providerFromRequest(params),
        idempotencyKey: params.idempotencyKey,
      },
    });
    await openCheckout(checkoutUrl);
    const deadline = Date.now() + c.pollTimeoutMs;
    for (;;) {
      const { purchase: current } = await api(`/v1/purchases/${purchase.id}/verify`, { method: "POST", body: {} });
      if (current.status === "paid") { emitPurchase(current); return current; }
      if (["failed", "cancelled", "refunded", "revoked"].includes(current.status)) {
        const err = new Error(`purchase ${current.status}`);
        err.code = current.status === "cancelled" ? "E_USER_CANCELLED" : "ERR_SEVYN_IAP_PURCHASE_FAILED";
        throw err;
      }
      if (Date.now() > deadline) {
        const err = new Error("purchase still pending; it will appear in getAvailablePurchases() once the provider confirms");
        err.code = "ERR_SEVYN_IAP_PENDING";
        err.purchase = current;
        throw err;
      }
      await new Promise((r) => setTimeout(r, c.pollIntervalMs));
    }
  } catch (err) {
    emitError(err);
    throw err;
  }
}
async function finishTransaction(params = {}) {
  const purchase = params.purchase || params;
  const id = purchase && (purchase.id || purchase.transactionId);
  if (!id) throw new Error("sevyn-iap finishTransaction: purchase required");
  const { purchase: done } = await api(`/v1/purchases/${id}/finish`, {
    method: "POST", body: { isConsumable: Boolean(params.isConsumable) },
  });
  return done;
}
async function getAvailablePurchases() {
  const c = requireConfig();
  if (!c.accountId) return [];
  const { entitlements } = await api(`/v1/accounts/${encodeURIComponent(c.accountId)}/purchases?appId=${encodeURIComponent(c.appId)}`);
  return entitlements;
}
async function restorePurchases() { return getAvailablePurchases(); }
function purchaseUpdatedListener(fn) { purchaseListeners.add(fn); return { remove: () => purchaseListeners.delete(fn) }; }
function purchaseErrorListener(fn) { errorListeners.add(fn); return { remove: () => errorListeners.delete(fn) }; }

/** React hook with the useIAP shape (react is an optional peer). */
function useIAP(opts = {}) {
  let React;
  try { React = require("react"); } catch { throw new Error("sevyn-iap useIAP requires react"); }
  const [state, setState] = React.useState({ connected: false, products: [], subscriptions: [], availablePurchases: [] });
  React.useEffect(() => {
    let alive = true;
    const sub = purchaseUpdatedListener((p) => { if (opts.onPurchaseSuccess) opts.onPurchaseSuccess(p); });
    const errSub = purchaseErrorListener((e) => { if (opts.onPurchaseError) opts.onPurchaseError(e); });
    initConnection().then(async () => {
      if (!alive) return;
      const [products, availablePurchases] = await Promise.all([
        fetchProducts({ type: "in-app" }).catch(() => []),
        getAvailablePurchases().catch(() => []),
      ]);
      const subscriptions = await fetchProducts({ type: "subs" }).catch(() => []);
      if (alive) setState({ connected: true, products, subscriptions, availablePurchases });
    }).catch(() => {});
    return () => { alive = false; sub.remove(); errSub.remove(); };
  }, []);
  return {
    ...state,
    fetchProducts: async (params) => {
      const products = await fetchProducts(params);
      setState((s) => params && params.type === "subs" ? { ...s, subscriptions: products } : { ...s, products });
    },
    requestPurchase,
    finishTransaction,
    getAvailablePurchases: async () => {
      const availablePurchases = await getAvailablePurchases();
      setState((s) => ({ ...s, availablePurchases }));
      return availablePurchases;
    },
    restorePurchases,
  };
}

module.exports = {
  configure, initConnection, endConnection, fetchProducts, requestPurchase,
  finishTransaction, getAvailablePurchases, restorePurchases,
  purchaseUpdatedListener, purchaseErrorListener, useIAP,
  // Legacy surface (pre-3.0 expo-iap / current SevynOS stub names)
  connectAsync: initConnection,
  disconnectAsync: endConnection,
  getProductsAsync: (skus) => fetchProducts({ skus }),
  requestPurchaseAsync: (sku) => requestPurchase({ sku }),
  finishTransactionAsync: (purchase, isConsumable) => finishTransaction({ purchase, isConsumable }),
  getPurchaseHistoryAsync: getAvailablePurchases,
  ErrorCode: { UserCancelled: "E_USER_CANCELLED" },
};
