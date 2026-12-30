import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.js", import.meta.url), "utf8");
const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");

test("uses existing subscribers table, not a parallel users table", () => {
  assert.ok(worker.includes("FROM subscribers"));
  assert.ok(worker.includes("INTO subscribers"));
  assert.doesNotMatch(worker, /\b(?:FROM|INTO|UPDATE) users\b/i);
});

test("trial is one-time and lasts three days", () => {
  assert.ok(worker.includes("TRIAL_SECONDS = 3 * DAY"));
  assert.ok(worker.includes("COALESCE(subscribers.trial_used, 0) = 0"));
});

test("manual paid approval grants 24 hours", () => {
  assert.ok(worker.includes("PAID_SECONDS = DAY"));
  assert.ok(worker.includes("access_type = 'paid'"));
});

test("private webhook requires its configured secret", () => {
  assert.ok(worker.includes("Webhook secret is not configured"));
  assert.ok(worker.includes("X-Telegram-Bot-Api-Secret-Token"));
});

test("dashboard verifies Telegram initData server-side and checks auth_date", () => {
  assert.ok(worker.includes("verifyTelegramInitData"));
  assert.ok(worker.includes("WebAppData"));
  assert.ok(worker.includes("WEBAPP_MAX_AGE_SECONDS = 86400"));
  assert.ok(worker.includes('params.get("auth_date")'));
});

test("premium volume is selected only inside the active-member branch", () => {
  assert.ok(worker.includes("if (active && match)"));
  assert.ok(worker.includes("SELECT betfair_volume FROM live_matches"));
  assert.ok(worker.includes('["trial", "paid"].includes(String(row.access_type))'));
});

test("dashboard reads the established live_matches and subscribers tables", () => {
  assert.ok(worker.includes("FROM live_matches"));
  assert.ok(worker.includes("public_summary"));
  assert.ok(worker.includes("FROM subscribers"));
  assert.ok(!worker.includes("CREATE TABLE users"));
});

test("same-origin assets and API endpoints are configured", () => {
  assert.ok(config.includes('directory = "./public"'));
  assert.ok(config.includes('binding = "ASSETS"'));
  assert.ok(worker.includes("env.ASSETS.fetch(request)"));
  assert.ok(page.includes("post('/api/dashboard')"));
  assert.ok(page.includes("post('/api/trial')"));
});

test("bot can show a WebApp launch button when WEBAPP_URL is configured", () => {
  assert.ok(worker.includes("web_app: { url: appUrl.toString() }"));
});

test("deployment config retains the existing D1 binding and scheduled expiry", () => {
  assert.ok(config.includes('binding = "MAHAKAAL_DB"'));
  assert.ok(config.includes('crons = ["*/5 * * * *"]'));
  assert.match(config, /database_id = "[0-9a-f-]{36}"/i);
});

test("channel invites require a currently active trial or paid entitlement", () => {
  assert.ok(worker.includes('!["trial", "paid"].includes(String(row.access_type))'));
});

test("expiry failures alert the administrator without exposing match data", () => {
  assert.ok(worker.includes("automatic channel removal failed for"));
  assert.ok(worker.includes("Expiry failure admin notification failed"));
});

test("bot command parsing ignores bot username suffix and rejects command prefix spoofing", () => {
  assert.ok(worker.includes('text.split(/\\s+/)[0].split("@")[0]'));
  assert.ok(worker.includes('command === "/start" || command === "/help"'));
});

test("support button requires a configured destination", () => {
  assert.ok(worker.includes("support_url: env.SUPPORT_URL || null"));
  assert.ok(page.includes("supportLink&&tg&&tg.openTelegramLink"));
  assert.ok(page.includes("Support link is not configured yet"));
});

test("trial invite creation failure cannot consume the one-time trial", () => {
  const trial = worker.slice(worker.indexOf("async function startTrialForWebApp"), worker.indexOf("async function handleDashboard"));
  assert.ok(trial.indexOf("const link = await createInviteLink") < trial.indexOf("INSERT INTO subscribers"));
  assert.ok(worker.includes("async function createInviteLink"));
});

test("active subscribers can request their own short-lived channel invite", () => {
  assert.ok(worker.includes('command === "/join" && text.split(/\\s+/).length === 1'));
  assert.ok(worker.includes('const link = await issueInvite(env, user.id)'));
  assert.ok(worker.includes("Your private-channel invite link (valid for 15 minutes and one use)"));
});

test("expiry processes a bounded batch and aggregates failed removals into one alert", () => {
  const expiry = worker.slice(worker.indexOf("async function expireSubscribers"), worker.indexOf("export default"));
  assert.match(expiry, /ORDER BY access_until ASC LIMIT 25/);
  assert.ok(expiry.includes("const failures = []"));
  assert.ok(expiry.includes("failures.push(String(row.user_id))"));
  assert.equal((expiry.match(/await sendMessage\(env, required\(env, "ADMIN_ID"\)/g) || []).length, 2); // owner notice + aggregated removal-failure alert
  assert.ok(expiry.includes("Failed accounts will be retried on the next scheduled run."));
  assert.ok(expiry.includes("SET access_type = 'expired'"));
});

test("subscription and admin commands are restricted to private bot chats", () => {
  assert.ok(worker.includes('const privateOnlyCommands = ["/trial", "/status", "/join", "/approve", "/revoke"]'));
  assert.ok(worker.includes('privateOnlyCommands.includes(command) && message.chat.type !== "private"'));
  assert.ok(worker.includes("use this command in a private chat with the bot"));
});

test("admin approval and revocation reject extra command arguments", () => {
  assert.ok(worker.includes('if (parts.length !== 2 || !/^\\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /approve TELEGRAM_USER_ID")'));
  assert.ok(worker.includes('if (parts.length !== 2 || !/^\\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /revoke TELEGRAM_USER_ID")'));
});

test("Cashfree checkout and webhook require server-side identity and signed event verification", () => {
  assert.ok(worker.includes('url.pathname === "/api/create-payment"'));
  assert.ok(worker.includes('url.pathname === "/api/cashfree/webhook"'));
  assert.ok(worker.includes("verifyTelegramInitData(body.initData, env)"));
  assert.ok(worker.includes('request.headers.get("x-webhook-signature")'));
  assert.ok(worker.includes('request.headers.get("x-webhook-timestamp")'));
  assert.ok(worker.includes('event.type !== "PAYMENT_SUCCESS_WEBHOOK"'));
  assert.ok(worker.includes("payment.payment_status !== \"SUCCESS\""));
  assert.ok(worker.includes("cashfree_orders"));
  assert.ok(worker.includes("fulfilled_at IS NULL"));
  assert.ok(page.includes("sdk.cashfree.com/js/v3/cashfree.js"));
  assert.ok(page.includes("post('/api/create-payment',{customerPhone,customerEmail})"));
});


test("Cashfree customer phone and email validation accepts standard input patterns", () => {
  assert.ok(worker.includes("/^\\d{10,15}$/"));
  assert.ok(worker.includes("/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/"));
  assert.ok(page.includes("/^\\+?[0-9\\s()-]{10,20}$/"));
  assert.ok(page.includes("/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/"));
});

test("Cashfree order is persisted before the provider call so early webhooks can resolve it", () => {
  const checkout = worker.slice(worker.indexOf("async function handleCreatePayment"), worker.indexOf("async function verifyCashfreeSignature"));
  const ledgerWrite = checkout.indexOf("INSERT INTO cashfree_orders");
  const providerCall = checkout.indexOf('fetch(cashfreeBase(env) + "/orders"');
  assert.ok(ledgerWrite >= 0, "checkout must create the local order ledger row");
  assert.ok(providerCall >= 0, "checkout must call Cashfree");
  assert.ok(ledgerWrite < providerCall, "the ledger row must exist before Cashfree can send a webhook");
  assert.ok(checkout.includes("UPDATE cashfree_orders SET status = 'FAILED'"), "failed provider creation must close the pending order");
});

test("expired channel-owner accounts lose bot entitlement and are not retried", () => {
  const expiry = worker.slice(worker.indexOf("async function expireSubscribers"), worker.indexOf("export default"));
  assert.ok(expiry.includes("can't remove chat owner"));
  assert.ok(expiry.includes("SET access_type = 'expired_owner'"));
  assert.ok(expiry.includes("ownerSkips.push(String(row.user_id))"));
  assert.ok(expiry.includes("No further removal retries will be made for these accounts."));
  assert.ok(expiry.includes("Channel-owner expiry notice failed"));
  assert.ok(expiry.includes("Could not record unremovable channel owner expiry"));
  assert.ok(expiry.includes("Failed accounts will be retried on the next scheduled run."));
});
