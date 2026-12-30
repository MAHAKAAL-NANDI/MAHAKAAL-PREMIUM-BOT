# MAHAKAAL Premium Bot

Private repository for the MAHAKAAL Premium Telegram subscription bot.

## Project boundaries

- This repository is separate from `CRICKET-RESEARCH`, `CRICKET-SYSTEM`, and `TENNIS-SYSTEM`.
- Bot development must not change those repositories or their existing alert workflows.
- Never commit bot tokens, payment credentials, API keys, signing secrets, or customer secrets.

## Confirmed Cloudflare resources

The existing Cloudflare Worker is named `mahakaal-premium-bot`.

Its production environment has these configured binding/secret names (values must remain secret):

- D1 binding: `MAHAKAAL_DB`
- Telegram secrets: `TELEGRAM_BOT_TOKEN`, `ADMIN_ID`, `CHANNEL_ID`

The bound D1 database is `mahakaal-subscriptions`.

### Existing D1 tables

- `subscribers`: `user_id`, `username`, `trial_used`, `access_until`, `access_type`
- `payments`: `id`, `user_id`, `amount`, `status`, `created_at`
- `live_matches`: `match_id`, `team_1`, `team_2`, `match_date`, `start_time`, `venue`, `status`, `public_summary`, `betfair_volume`, `created_at`, `updated_at`, `completed_at`

The `live_matches` table was created and its columns were checked. Existing `subscribers` and `payments` tables must be preserved. Do not create a parallel `users` table or silently change the existing schema.

## Product rules

- Each customer receives one 3-day free trial, only once.
- A trial must never be re-issued to an account that has already used it.
- Paid access lasts 24 hours per approved payment.
- Access expires automatically when the entitlement expires. The scheduled job processes up to 25 expired accounts per five-minute run; failed removals remain eligible for retry and are reported in one aggregated admin alert.
- Match details and countdown are public; Betfair volume is subscriber-only.
- When a match completes, delete its match record and all match-specific data. Do not archive it or retain copies in logs/backups. The public match page must become inaccessible.
- Keep only subscription/account records required to operate the service.

## Member dashboard implementation

The repository now includes a premium static member dashboard at `public/index.html`, served by the Worker through the `ASSETS` binding. The Worker exposes:

- `POST /api/dashboard`: validates Telegram Mini App `initData` server-side, then returns the authenticated member's subscription state and public match fields.
- `POST /api/trial`: validates the same signed Telegram identity and atomically applies the existing one-time, three-day trial rule. It returns a short-lived, single-use private-channel invite.
- Betfair volume is queried and returned only when the subscriber has unexpired `trial` or `paid` access.
- `/start` shows an `OPEN MEMBER DASHBOARD` Telegram WebApp button only when the HTTPS `WEBAPP_URL` variable is configured.

The dashboard must be opened inside Telegram to supply signed Mini App identity data. It does not trust `initDataUnsafe`.

## Implementation status

The dashboard and API code are committed to GitHub, but they have **not** been deployed to the live Cloudflare Worker. The existing Worker was not changed remotely by these commits.

Before deployment, the operator must:
1. Verify that the D1 `database_id` in `wrangler.toml` still matches the existing `mahakaal-subscriptions` database before deployment (do not create a new database).
2. Configure the non-secret Worker variable `WEBAPP_URL` to the final HTTPS Worker dashboard URL and register its domain with the Telegram bot using BotFather's Web App domain setup.
3. Confirm the existing secrets `TELEGRAM_BOT_TOKEN`, `ADMIN_ID`, `CHANNEL_ID`, and `TELEGRAM_WEBHOOK_SECRET` are set in Cloudflare.
4. Verify the Worker has permission to manage members and create invite links in the configured private channel.
5. Run tests, deploy, and verify the real dashboard from Telegram before announcing it to subscribers.

Cashfree hosted checkout and a signed payment webhook are implemented in the Worker source. They are not live until the additive D1 migration is applied, Cashfree credentials and the plan price are configured, the webhook endpoint is registered, the dashboard is deployed, and sandbox payment tests pass. Live Betfair feed ingestion and match-completion automation are separate work.

Cashfree is the first automated payment provider. UPI is intentionally deferred. The dashboard creates INR Cashfree orders server-side; it never accepts a browser-supplied price or payment result. Only a valid `PAYMENT_SUCCESS_WEBHOOK` signature and matching order/payment amounts can grant access. Fulfilment is idempotent through the `cashfree_orders.fulfilled_at` marker, and each successful payment adds 24 hours after any still-active entitlement. The existing `/approve TELEGRAM_USER_ID` admin command remains available as a manual fallback.

## Cashfree setup (sandbox first)

1. Apply `migrations/0001_cashfree_orders.sql` to the existing `mahakaal-subscriptions` D1 database. This is additive and does not alter or replace existing tables.
2. Set Worker secrets `CASHFREE_CLIENT_ID` and `CASHFREE_CLIENT_SECRET` from the Cashfree merchant dashboard. The webhook signature uses the Cashfree PG secret.
3. The Worker configuration sets `CASHFREE_PLAN_AMOUNT=100` (₹100 INR for 24 hours) and `CASHFREE_ENV=sandbox` by default. Keep sandbox mode until end-to-end tests pass. Do not enable production checkout until sandbox tests pass.
4. Deploy the Worker and configure a Cashfree payment webhook at `https://<worker-domain>/api/cashfree/webhook`, subscribing to the Payment Success event.
5. Complete a real sandbox checkout and verify the signed webhook, D1 order row, 24-hour entitlement, duplicate webhook handling, and scheduled expiry.
6. Only after these checks, change `CASHFREE_ENV=production`, install production credentials, and configure the production webhook.

Cashfree API credentials and the plan amount must be set in Cloudflare, never committed to GitHub. UPI integration is deferred.

## Safe development and deployment sequence

1. Audit the existing Worker and D1 schema.
2. Add reviewed source code and tests to this repository.
3. Verify trial uniqueness, 24-hour paid access, admin approval, invite creation, expiry removal, and access control.
4. Verify match completion permanently deletes match data and makes its page unavailable.
5. Configure secrets in Cloudflare Worker settings only; never store secret values in GitHub.
6. Deploy only after tests and schema checks pass. Do not send test Telegram alerts or alter existing cricket alert steps.

## Required Cloudflare secrets

Configure values in Cloudflare Worker secrets, not in this repository:

- `TELEGRAM_BOT_TOKEN`
- `ADMIN_ID`
- `CHANNEL_ID`
- `TELEGRAM_WEBHOOK_SECRET`
- `WEBAPP_URL` (HTTPS public dashboard URL; Worker variable, not a secret)
- `SUPPORT_URL` (optional HTTPS Telegram support destination used by the dashboard)
- `CASHFREE_CLIENT_ID` (required for Cashfree checkout)
- `CASHFREE_CLIENT_SECRET` (required for Cashfree checkout and webhook signature verification)

Required non-secret Worker variables: `WEBAPP_URL`, `CASHFREE_PLAN_AMOUNT` (INR), and `CASHFREE_ENV` (`sandbox` or `production`).

- `MATCH_INGEST_SECRET` (only when the private match-ingestion endpoint is implemented)

