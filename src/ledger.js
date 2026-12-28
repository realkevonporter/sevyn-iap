"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * Entitlement ledger. Append-only event log (JSONL, fsynced) + atomic
 * state snapshot. Webhook delivery is at-least-once at every provider,
 * so event ids are deduped here — a replayed webhook can never grant
 * an entitlement twice, and a refund can never be un-applied by a
 * late-arriving paid event (terminal states win).
 */
const TERMINAL = new Set(["refunded", "revoked", "failed", "cancelled"]);

class Ledger {
  constructor(dir) {
    this.dir = dir || null; // null = in-memory (tests)
    this.purchases = new Map();
    this.seenEvents = new Set();
    this.byIdempotency = new Map();
    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const statePath = path.join(this.dir, "state.json");
      if (fs.existsSync(statePath)) {
        const s = JSON.parse(fs.readFileSync(statePath, "utf8"));
        for (const p of s.purchases) this.purchases.set(p.id, p);
        this.seenEvents = new Set(s.seenEvents);
        for (const p of s.purchases) if (p.idempotencyKey) this.byIdempotency.set(p.idempotencyKey, p.id);
      }
    }
  }
  _persist(event) {
    if (!this.dir) return;
    const logFd = fs.openSync(path.join(this.dir, "events.jsonl"), "a", 0o600);
    try {
      fs.writeSync(logFd, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
      fs.fsyncSync(logFd);
    } finally { fs.closeSync(logFd); }
    const tmp = path.join(this.dir, "state.json.tmp");
    fs.writeFileSync(tmp, JSON.stringify({
      purchases: [...this.purchases.values()],
      seenEvents: [...this.seenEvents],
    }), { mode: 0o600 });
    fs.renameSync(tmp, path.join(this.dir, "state.json"));
  }
  createPurchase(fields) {
    if (fields.idempotencyKey && this.byIdempotency.has(fields.idempotencyKey)) {
      return { purchase: this.purchases.get(this.byIdempotency.get(fields.idempotencyKey)), created: false };
    }
    const now = new Date().toISOString();
    const purchase = {
      id: crypto.randomUUID(),
      status: "pending",
      providerRef: null,
      checkoutUrl: null,
      currentPeriodEnd: null,
      finishedAt: null,
      createdAt: now,
      updatedAt: now,
      ...fields,
    };
    this.purchases.set(purchase.id, purchase);
    if (purchase.idempotencyKey) this.byIdempotency.set(purchase.idempotencyKey, purchase.id);
    this._persist({ type: "purchase.created", purchaseId: purchase.id });
    return { purchase, created: true };
  }
  get(id) { return this.purchases.get(id) || null; }
  byProviderRef(provider, ref) {
    for (const p of this.purchases.values())
      if (p.provider === provider && p.providerRef === ref) return p;
    return null;
  }
  update(id, patch, eventType) {
    const p = this.purchases.get(id);
    if (!p) return null;
    // Terminal states are sticky: a late "paid" must not resurrect a refund.
    if (TERMINAL.has(p.status) && patch.status && patch.status !== p.status) return p;
    Object.assign(p, patch, { updatedAt: new Date().toISOString() });
    this._persist({ type: eventType || "purchase.updated", purchaseId: id, status: p.status });
    return p;
  }
  /** Returns true the first time an event id is seen, false on replay. */
  claimEvent(eventId) {
    if (this.seenEvents.has(eventId)) return false;
    this.seenEvents.add(eventId);
    this._persist({ type: "webhook.claimed", eventId });
    return true;
  }
  purchasesFor(appId, accountId) {
    return [...this.purchases.values()].filter((p) => p.appId === appId && p.accountId === accountId);
  }
  /** Entitlements = paid, not refunded/revoked, subscription not expired. */
  entitlementsFor(appId, accountId, now = Date.now()) {
    return this.purchasesFor(appId, accountId).filter((p) => {
      if (p.status !== "paid") return false;
      if (p.kind === "subscription" && p.currentPeriodEnd && Date.parse(p.currentPeriodEnd) < now) return false;
      if (p.kind === "consumable" && p.finishedAt) return false; // consumed
      return true;
    });
  }
}
function publicPurchase(p) {
  if (!p) return null;
  const { idempotencyKey, ...rest } = p;
  return { ...rest, transactionId: p.id, productId: p.productId, purchaseToken: p.id };
}
module.exports = { Ledger, publicPurchase, TERMINAL };
