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
- Access expires automatically when the entitlement expires.
- Match details and countdown are public; Betfair volume is subscriber-only.
- When a match completes, delete its match record and all match-specific data. Do not archive it or retain copies in logs/backups. The public match page must become inaccessible.
- Keep only subscription/account records required to operate the service.

## Implementation status

This repository has just been created. The Worker has **not** been replaced or redeployed from this repository.

Before deployment, the implementation must be checked against the real D1 schema and Telegram permissions. Payment verification, a WebApp interface, a live Betfair feed, match ingestion, and match-completion automation are not considered operational until each is implemented, configured, and verified.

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
- `MATCH_INGEST_SECRET` (only when the private match-ingestion endpoint is implemented)

