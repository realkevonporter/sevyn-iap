"use strict";
const crypto = require("node:crypto");
const { bad, unavailable, IapError } = require("../errors.js");

/**
 * Stripe provider — hosted Checkout Sessions only. Card data goes to
 * Stripe's page, never through SevynOS, this server, or the app.
 * Secrets come from env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.
 */
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out;
}

function createStripeProvider(env = process.env, opts = {}) {
  const secretKey = opts.secretKey || env.STRIPE_SECRET_KEY;
  const webhookSecret = opts.webhookSecret || env.STRIPE_WEBHOOK_SECRET;
  const base = opts.baseUrl || "https://api.stripe.com";
  const fetchImpl = opts.fetchImpl || fetch;

  async function api(method, pathName, params, idempotencyKey) {
    if (!secretKey) throw unavailable("stripe: STRIPE_SECRET_KEY is not configured");
    const res = await fetchImpl(`${base}${pathName}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: params ? formEncode(params).join("&") : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new IapError("ERR_SEVYN_IAP_PROVIDER_ERROR",
      `stripe ${method} ${pathName}: ${(data.error && data.error.message) || res.status}`, 502);
    return data;
  }

  return {
    name: "stripe",
    capabilities: { oneTime: true, subscription: true, hostedCheckout: true },
    configured: () => Boolean(secretKey),
    missing: () => (secretKey ? [] : ["STRIPE_SECRET_KEY"]),

    async createCheckout({ purchase, product, successUrl, cancelUrl }) {
      const isSub = product.kind === "subscription";
      const lineItem = product.stripe && product.stripe.priceId
        ? { price: product.stripe.priceId, quantity: 1 }
        : {
            quantity: 1,
            price_data: {
              currency: product.currency.toLowerCase(),
              unit_amount: product.amountMinor,
              product_data: { name: product.title, description: product.description || undefined },
              ...(isSub ? { recurring: { interval: (product.stripe && product.stripe.interval) || "month" } } : {}),
            },
          };
      const session = await api("POST", "/v1/checkout/sessions", {
        mode: isSub ? "subscription" : "payment",
        line_items: { 0: lineItem },
        client_reference_id: purchase.id,
        metadata: { sevyn_purchase_id: purchase.id, sevyn_app_id: purchase.appId, sevyn_product_id: product.id, sevyn_account_id: purchase.accountId },
        success_url: successUrl,
        cancel_url: cancelUrl,
      }, `sevyn-iap-${purchase.id}`);
      if (!session.url) throw unavailable("stripe: checkout session returned no url");
      return { providerRef: session.id, checkoutUrl: session.url };
    },

    /** Pull provider truth (return-from-browser path; webhook is primary). */
    async verify({ purchase }) {
      const session = await api("GET", `/v1/checkout/sessions/${encodeURIComponent(purchase.providerRef)}`);
      if (session.payment_status === "paid" || session.status === "complete") {
        const patch = { status: "paid" };
        if (session.subscription) {
          const sub = await api("GET", `/v1/subscriptions/${encodeURIComponent(session.subscription)}`);
          if (sub.current_period_end) patch.currentPeriodEnd = new Date(sub.current_period_end * 1000).toISOString();
          patch.providerSubscriptionRef = session.subscription;
        }
        return patch;
      }
      if (session.status === "expired") return { status: "cancelled" };
      return { status: "pending" };
    },

    /**
     * Verify signature (t=...,v1=HMAC_SHA256(secret, "t.body")), 5-min
     * tolerance, timing-safe compare. Returns normalized events.
     * Throws on any verification failure — unverified webhooks grant nothing.
     */
    async handleWebhook({ headers, rawBody }) {
      if (!webhookSecret) throw unavailable("stripe: STRIPE_WEBHOOK_SECRET is not configured; refusing unverified webhook");
      const sig = headers["stripe-signature"] || "";
      const parts = Object.fromEntries(sig.split(",").map((s) => s.split("=").map((x) => x.trim())));
      if (!parts.t || !parts.v1) throw bad("stripe webhook: missing signature");
      if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) throw bad("stripe webhook: timestamp outside tolerance");
      const expected = crypto.createHmac("sha256", webhookSecret).update(`${parts.t}.${rawBody}`).digest("hex");
      const a = Buffer.from(expected), b = Buffer.from(parts.v1);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw bad("stripe webhook: signature mismatch");
      const event = JSON.parse(rawBody);
      const obj = (event.data && event.data.object) || {};
      const purchaseId = obj.client_reference_id || (obj.metadata && obj.metadata.sevyn_purchase_id) || null;
      const map = {
        "checkout.session.completed": "paid",
        "checkout.session.async_payment_succeeded": "paid",
        "checkout.session.async_payment_failed": "failed",
        "checkout.session.expired": "cancelled",
        "charge.refunded": "refunded",
        "customer.subscription.deleted": "revoked",
        "invoice.payment_failed": "revoked",
      };
      const status = map[event.type];
      if (!status) return [{ eventId: event.id, type: event.type, ignored: true }];
      return [{
        eventId: event.id, type: event.type, status, purchaseId,
        providerRef: obj.id,
        currentPeriodEnd: obj.current_period_end ? new Date(obj.current_period_end * 1000).toISOString() : undefined,
      }];
    },
  };
}
module.exports = { createStripeProvider, formEncode };
