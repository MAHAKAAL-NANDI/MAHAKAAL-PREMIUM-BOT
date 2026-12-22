import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.js", import.meta.url), "utf8");
const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");

test("worker uses the existing subscribers table, not a parallel users table", () => {
  assert.match(worker, /FROM subscribers/);
  assert.match(worker, /INTO subscribers/);
  assert.doesNotMatch(worker, /\b(?:FROM|INTO|UPDATE) users\b/i);
});

test("trial is one-time and lasts three days", () => {
  assert.match(worker, /TRIAL_SECONDS = 3 \* DAY/);
  assert.match(worker, /WHERE COALESCE\(subscribers\.trial_used, 0\) = 0/);
});

test("manual paid approval grants 24 hours", () => {
  assert.match(worker, /PAID_SECONDS = DAY/);
  assert.match(worker, /access_type = 'paid'/);
});

test("private webhook refuses requests until webhook secret is configured", () => {
  assert.match(worker, /Webhook secret is not configured/);
  assert.match(worker, /X-Telegram-Bot-Api-Secret-Token/);
});

test("deployment config uses the existing D1 binding and scheduled expiry", () => {
  assert.match(config, /binding = "MAHAKAAL_DB"/);
  assert.match(config, /\*\/5 \* \* \* \*/);
  assert.match(config, /REPLACE_WITH_CLOUDFLARE_D1_DATABASE_ID/);
});
