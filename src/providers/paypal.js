"use strict";
const { bad, unavailable, IapError } = require("../errors.js");
const { minorToDecimal } = require("../catalog.js");

/**
 * PayPal provider — Orders v2 (one-time, capture after approval) and
 * Billing Subscriptions (plan-based). Buyer approves on paypal.com;
 * no credentials or card data touch SevynOS.
 * Env: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID,
 * PAYPAL_ENV=sandbox|live (default sandbox — going live is explicit).
 */
function createPayPalProvider(env = process.env, opts = {}) {
  const clientId = opts.clientId || env.PAYPAL_CLIENT_ID;
  const clientSecret = opts.clientSecret || env.PAYPAL_CLIENT_SECRET;
  const webhookId = opts.webhookId || env.PAYPAL_WEBHOOK_ID;
  const live = (opts.env || env.PAYPAL_ENV) === "live";
  const base = opts.baseUrl || (live ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com");
  const fetchImpl = opts.fetchImpl || fetch;
  let tokenCache = null;

  async function accessToken() {
    if (!clientId || !clientSecret) throw unavailable("paypal: PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET not configured");
    if (tokenCache && tokenCache.expiresAt > Date.now() + 30000) return tokenCache.value;
    const res = await fetchImpl(`${base}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token)
      throw new IapError("ERR_SEVYN_IAP_PROVIDER_ERROR", `paypal oauth: ${data.error_description || res.status}`, 502);
    tokenCache = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
    return tokenCache.value;
  }
  async function api(method, pathName, body, requestId) {
    const res = await fetchImpl(`${base}${pathName}`, {
      method,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        "Content-Type": "application/json",
        ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new IapError("ERR_SEVYN_IAP_PROVIDER_ERROR",
      `paypal ${method} ${pathName}: ${data.message || data.name || res.status}`, 502);
    return data;
  }
  const approveLink = (data) => ((data.links || []).find((l) => l.rel === "approve") || {}).href;

  return {
    name: "paypal",
    capabilities: { oneTime: true, subscription: true, hostedCheckout: true },
    configured: () => Boolean(clientId && clientSecret),
    missing: () => [
      ...(clientId ? [] : ["PAYPAL_CLIENT_ID"]),
      ...(clientSecret ? [] : ["PAYPAL_CLIENT_SECRET"]),
    ],

    async createCheckout({ purchase, product, successUrl, cancelUrl }) {
      if (product.kind === "subscription") {
        const planId = product.paypal && product.paypal.planId;
        if (!planId) throw unavailable(`paypal: product ${product.id} has no paypal.planId (subscriptions are plan-based)`);
        const sub = await api("POST", "/v1/billing/subscriptions", {
          plan_id: planId,
          custom_id: purchase.id,
          application_context: { return_url: successUrl, cancel_url: cancelUrl, user_action: "SUBSCRIBE_NOW" },
        }, `sevyn-iap-${purchase.id}`);
        const url = approveLink(sub);
        if (!url) throw unavailable("paypal: subscription returned no approve link");
        return { providerRef: sub.id, checkoutUrl: url };
      }
      const order = await api("POST", "/v2/checkout/orders", {
        intent: "CAPTURE",
        purchase_units: [{
          custom_id: purchase.id,
          description: product.title,
          amount: { currency_code: product.currency, value: minorToDecimal(product.amountMinor, product.currency) },
        }],
        application_context: { return_url: successUrl, cancel_url: cancelUrl, user_action: "PAY_NOW" },
      }, `sevyn-iap-${purchase.id}`);
      const url = approveLink(order);
      if (!url) throw unavailable("paypal: order returned no approve link");
      return { providerRef: order.id, checkoutUrl: url };
    },

    /**
     * Pull provider truth. One-time: if buyer approved, capture now —
     * approval alone is not payment. Subscription: ACTIVE is paid.
     */
    async verify({ purchase, product }) {
      if (product && product.kind === "subscription") {
        const sub = await api("GET", `/v1/billing/subscriptions/${encodeURIComponent(purchase.providerRef)}`);
        if (sub.status === "ACTIVE") {
          const next = sub.billing_info && sub.billing_info.next_billing_time;
          return { status: "paid", ...(next ? { currentPeriodEnd: next } : {}) };
        }
        if (["CANCELLED", "EXPIRED", "SUSPENDED"].includes(sub.status)) return { status: "revoked" };
        return { status: "pending" };
      }
      const order = await api("GET", `/v2/checkout/orders/${encodeURIComponent(purchase.providerRef)}`);
      if (order.status === "COMPLETED") return { status: "paid" };
      if (order.status === "APPROVED") {
        const captured = await api("POST", `/v2/checkout/orders/${encodeURIComponent(purchase.providerRef)}/capture`, {},
          `sevyn-iap-capture-${purchase.id}`);
        return { status: captured.status === "COMPLETED" ? "paid" : "pending" };
      }
      if (order.status === "VOIDED") return { status: "cancelled" };
      return { status: "pending" };
    },

    /**
     * PayPal verification is an API call (no local HMAC): post the
     * transmission headers + event to verify-webhook-signature.
     * Without PAYPAL_WEBHOOK_ID we refuse — unverified grants nothing.
     */
    async handleWebhook({ headers, rawBody }) {
      if (!webhookId) throw unavailable("paypal: PAYPAL_WEBHOOK_ID is not configured; refusing unverified webhook");
      const event = JSON.parse(rawBody);
      const verdict = await api("POST", "/v1/notifications/verify-webhook-signature", {
        auth_algo: headers["paypal-auth-algo"],
        cert_url: headers["paypal-cert-url"],
        transmission_id: headers["paypal-transmission-id"],
        transmission_sig: headers["paypal-transmission-sig"],
        transmission_time: headers["paypal-transmission-time"],
        webhook_id: webhookId,
        webhook_event: event,
      });
      if (verdict.verification_status !== "SUCCESS") throw bad("paypal webhook: signature verification failed");
      const r = event.resource || {};
      const map = {
        "PAYMENT.CAPTURE.COMPLETED": "paid",
        "PAYMENT.CAPTURE.DENIED": "failed",
        "PAYMENT.CAPTURE.REFUNDED": "refunded",
        "PAYMENT.CAPTURE.REVERSED": "refunded",
        "BILLING.SUBSCRIPTION.ACTIVATED": "paid",
        "BILLING.SUBSCRIPTION.CANCELLED": "revoked",
        "BILLING.SUBSCRIPTION.SUSPENDED": "revoked",
        "BILLING.SUBSCRIPTION.EXPIRED": "revoked",
        "PAYMENT.SALE.COMPLETED": "paid",
      };
      const status = map[event.event_type];
      if (!status) return [{ eventId: event.id, type: event.event_type, ignored: true }];
      return [{
        eventId: event.id, type: event.event_type, status,
        purchaseId: r.custom_id || null,
        providerRef: r.id,
        currentPeriodEnd: r.billing_info && r.billing_info.next_billing_time,
      }];
    },
  };
}
module.exports = { createPayPalProvider };
