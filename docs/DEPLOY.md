# Deploy (KVM box)

Same pattern as the Store backend and push relay: `/opt/sevyn-iap`,
dedicated user, env file 0600, systemd, Caddy TLS. Nothing here is
deployed until Kevon says go and provider keys exist.

```sh
useradd --system --home /opt/sevyn-iap sevyn-iap
mkdir -p /opt/sevyn-iap/data
cp -r src package.json catalog.json /opt/sevyn-iap/
cp .env.example /opt/sevyn-iap/.env && chmod 600 /opt/sevyn-iap/.env  # fill secrets
chown -R sevyn-iap:sevyn-iap /opt/sevyn-iap
cp deploy/sevyn-iap.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now sevyn-iap
curl -s http://127.0.0.1:8792/health   # provider configured states
```

DNS: `A iap.sevynos.org → <KVM IP>`, DNS-only (grey cloud), then add
`deploy/Caddyfile.snippet` to the Caddyfile and reload.

Provider dashboards:
- Stripe: webhook `https://iap.sevynos.org/webhooks/stripe`, events
  listed in `.env.example`; copy signing secret to `STRIPE_WEBHOOK_SECRET`.
- PayPal: webhook `https://iap.sevynos.org/webhooks/paypal`, events
  listed in `.env.example`; copy webhook id to `PAYPAL_WEBHOOK_ID`.
  Sandbox first (`PAYPAL_ENV=sandbox`, Stripe test keys), one real
  sandbox purchase per provider end-to-end (checkout → webhook →
  entitlement → refund → revoked), then live keys.

Backups: `data/` holds the ledger (events.jsonl + state.json).
Back it up with the Store backend; it is the entitlement record.
