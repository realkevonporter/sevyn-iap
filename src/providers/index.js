"use strict";
const { createStripeProvider } = require("./stripe.js");
const { createPayPalProvider } = require("./paypal.js");
const { unavailable } = require("../errors.js");

/**
 * Provider registry — the extension point. Adding a payment service
 * (Square, Adyen, a regional rail, …) means writing one adapter that
 * implements the interface in docs/ADDING-A-PROVIDER.md and registering
 * it here. Nothing else in the server or client changes: catalog,
 * ledger, entitlements, and the expo-iap surface are provider-blind.
 */
function createRegistry(env = process.env, opts = {}) {
  const providers = new Map();
  const registry = {
    register(provider) {
      if (!provider || !provider.name || typeof provider.createCheckout !== "function" ||
          typeof provider.verify !== "function" || typeof provider.handleWebhook !== "function")
        throw new Error("provider must implement name, createCheckout, verify, handleWebhook");
      providers.set(provider.name, provider);
      return registry;
    },
    get(name) { return providers.get(name) || null; },
    names() { return [...providers.keys()]; },
    /** Pick requested provider, else first configured one. Loud if none. */
    resolve(requested) {
      if (requested) {
        const p = providers.get(requested);
        if (!p) throw unavailable(`unknown payment provider: ${requested} (available: ${registry.names().join(", ")})`);
        if (!p.configured()) throw unavailable(`provider ${requested} is not configured (missing: ${p.missing().join(", ")})`);
        return p;
      }
      for (const p of providers.values()) if (p.configured()) return p;
      throw unavailable(`no payment provider configured (registered: ${registry.names().join(", ")})`);
    },
    status() {
      return registry.names().map((name) => {
        const p = providers.get(name);
        return { name, configured: p.configured(), missing: p.missing(), capabilities: p.capabilities || {} };
      });
    },
  };
  registry.register(createStripeProvider(env, opts.stripe));
  registry.register(createPayPalProvider(env, opts.paypal));
  for (const extra of opts.extraProviders || []) registry.register(extra);
  return registry;
}
module.exports = { createRegistry };
