import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.js", import.meta.url), "utf8");
const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");

test("worker uses existing subscribers table, not a parallel users table", () => {
  assert.match(worker, /FROM subscribers/);
  assert.match(worker, /INTO subscribers/);
  assert.doesNotMatch(worker, /\\b(?:FROM|INTO|UPDATE) users\\b/i);
});

test("trial is one-time and lasts three days", () => {
  assert.match(worker, /TRIAL_SECONDS = 3 \\* DAY/);
  assert.match(worker, /WHERE COALESCE\\(subscribers\\.trial_used, 0\\) = 0/);
});

test("manual paid approval grants 24 hours", () => {
  assert.match(worker, /PAID_SECONDS = DAY/);
  assert.match(worker, /access_type = 'paid'/);
});

test("private webhook refuses requests until webhook secret is configured", () => {
  assert.match(worker, /Webhook secret is not configured/);
  assert.match(worker, /X-Telegram-Bot-Api-Secret-Token/);
});

test("dashboard verifies Telegram initData server-side and enforces session freshness", () => {
  assert.match(worker, /verifyTelegramInitData/);
  assert.match(worker, /WebAppData/);
  assert.match(worker, /WEBAPP_MAX_AGE_SECONDS = 86400/);
  assert.match(worker, /auth_date/);
});

test("premium market volume is returned only for active subscribers", () => {
  assert.match(worker, /if \\(active && match\\)/);
  assert.match(worker, /betfair_volume/);
  assert.match(worker, /access_type/);
});

test("dashboard uses existing live_matches columns and subscriber schema", () => {
  assert.match(worker, /FROM live_matches/);
  assert.match(worker, /public_summary/);
  assert.match(worker, /FROM subscribers/);
});

test("static member page is served through same Worker origin", () => {
  assert.match(config, /directory = ".\\/public"/);
  assert.match(config, /binding = "ASSETS"/);
  assert.match(worker, /env\\.ASSETS\\.fetch/);
  assert.match(page, /\\/api\\/dashboard/);
  assert.match(page, /\\/api\\/trial/);
});

test("deployment config retains existing D1 binding and scheduled expiry", () => {
  assert.match(config, /binding = "MAHAKAAL_DB"/);
  assert.match(config, /\\*\\/5 \\* \\* \\* \\*/);
  assert.match(config, /REPLACE_WITH_CLOUDFLARE_D1_DATABASE_ID/);
});
