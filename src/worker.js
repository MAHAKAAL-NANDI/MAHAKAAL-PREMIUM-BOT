const DAY = 86400;
const TRIAL_SECONDS = 3 * DAY;
const PAID_SECONDS = DAY;
const WEBAPP_MAX_AGE_SECONDS = 86400;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
function required(env, key) {
  const value = env[key];
  if (!value) throw new Error(`Missing required Worker secret/binding: ${key}`);
  return value;
}
async function telegram(env, method, payload = {}) {
  const token = required(env, "TELEGRAM_BOT_TOKEN");
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    // Keep the provider's actionable error (e.g. not enough rights or
    // user_not_participant) in logs without ever logging the bot token.
    const description = String(result.description || "unknown Telegram API error").slice(0, 240);
    const code = Number(result.error_code || response.status || 0);
    throw new Error(`Telegram API ${method} failed (HTTP ${code}): ${description}`);
  }
  return result.result;
}
async function sendMessage(env, chatId, text) {
  return telegram(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true });
}
async function isAdmin(env, userId) {
  return String(userId) === String(required(env, "ADMIN_ID"));
}
async function subscriber(env, userId) {
  return env.MAHAKAAL_DB.prepare(
    "SELECT user_id, username, trial_used, access_until, access_type FROM subscribers WHERE user_id = ?"
  ).bind(String(userId)).first();
}
async function createInviteLink(env, userId) {
  const invite = await telegram(env, "createChatInviteLink", {
    chat_id: required(env, "CHANNEL_ID"),
    member_limit: 1,
    expire_date: Math.floor(Date.now() / 1000) + 900,
    name: `user-${String(userId).slice(0, 24)}`
  });
  return invite.invite_link;
}
async function issueInvite(env, userId) {
  const row = await subscriber(env, userId);
  if (!row || Number(row.access_until || 0) <= Math.floor(Date.now() / 1000) ||
      !["trial", "paid"].includes(String(row.access_type))) {
    throw new Error("No active subscription");
  }
  return createInviteLink(env, userId);
}

// Validate Telegram Mini App initData on the server. Never trust initDataUnsafe.
async function verifyTelegramInitData(initData, env) {
  if (typeof initData !== "string" || !initData || initData.length > 8192) {
    throw new Error("Telegram session is missing. Open this page inside the Telegram bot.");
  }
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) throw new Error("Invalid Telegram signature.");
  params.delete("hash");
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const secret = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(required(env, "TELEGRAM_BOT_TOKEN")));
  const signingKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(dataCheckString)));
  const expectedHash = [...signature].map(byte => byte.toString(16).padStart(2, "0")).join("");
  let mismatch = expectedHash.length ^ receivedHash.length;
  for (let i = 0; i < Math.min(expectedHash.length, receivedHash.length); i++) {
    mismatch |= expectedHash.charCodeAt(i) ^ receivedHash.toLowerCase().charCodeAt(i);
  }
  if (mismatch !== 0) throw new Error("Telegram identity verification failed.");
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > WEBAPP_MAX_AGE_SECONDS) {
    throw new Error("Telegram session expired. Reopen the page from the bot.");
  }
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { user = null; }
  if (!user || !/^\d+$/.test(String(user.id || ""))) throw new Error("Telegram user identity is unavailable.");
  return user;
}

async function dashboardData(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const row = await subscriber(env, user.id);
  const active = Boolean(row && Number(row.access_until || 0) > now &&
    ["trial", "paid"].includes(String(row.access_type)));
  const match = await env.MAHAKAAL_DB.prepare(
    "SELECT match_id, team_1, team_2, match_date, start_time, venue, status, public_summary FROM live_matches WHERE lower(status) NOT IN ('completed', 'complete', 'finished') ORDER BY match_date DESC, start_time DESC LIMIT 1"
  ).first();
  const accessUntil = row ? Number(row.access_until || 0) : 0;
  const response = {
    member: { id: String(user.id), username: user.username || null, name: [user.first_name, user.last_name].filter(Boolean).join(" ") },
    membership: {
      active,
      status: active ? "active" : "inactive",
      plan: active ? row.access_type : null,
      trial_used: Boolean(row && Number(row.trial_used)),
      access_until: accessUntil > 0 ? accessUntil : null,
      trial_available: !row || (!Number(row.trial_used) && accessUntil <= now)
    },
    match: match ? {
      match_id: match.match_id, team_1: match.team_1, team_2: match.team_2,
      match_date: match.match_date, start_time: match.start_time,
      venue: match.venue, status: match.status, public_summary: match.public_summary
    } : null,
    support_url: env.SUPPORT_URL || null,
    payment: { amount: Number(env.CASHFREE_PLAN_AMOUNT) > 0 ? Number(env.CASHFREE_PLAN_AMOUNT) : null, currency: "INR" }
  };
  if (active && match) {
    const premium = await env.MAHAKAAL_DB.prepare(
      "SELECT betfair_volume FROM live_matches WHERE match_id = ?"
    ).bind(match.match_id).first();
    response.premium = { betfair_volume: premium ? premium.betfair_volume : null };
  }
  return response;
}

async function startTrialForWebApp(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const until = now + TRIAL_SECONDS;
  const name = user.username || [user.first_name, user.last_name].filter(Boolean).join(" ") || "";
  const existing = await subscriber(env, user.id);
  if (existing && (Number(existing.trial_used) || Number(existing.access_until || 0) > now)) {
    return { ok: false, message: "Your one-time trial has already been used or you already have active access." };
  }
  // Create the short-lived invite before consuming the one-time trial. If Telegram
  // cannot create the link, the subscriber's trial remains available for retry.
  const link = await createInviteLink(env, user.id);
  const result = await env.MAHAKAAL_DB.prepare(
    "INSERT INTO subscribers (user_id, username, trial_used, access_until, access_type) VALUES (?, ?, 1, ?, 'trial') ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, trial_used = 1, access_until = excluded.access_until, access_type = 'trial' WHERE COALESCE(subscribers.trial_used, 0) = 0 AND COALESCE(subscribers.access_until, 0) <= ?"
  ).bind(String(user.id), name, until, now).run();
  if (!result.meta || result.meta.changes !== 1) {
    return { ok: false, message: "Your one-time trial has already been used or you already have active access." };
  }
  return { ok: true, message: "Your 3-day trial is active.", invite_link: link };
}


function cashfreeBase(env) {
  return env.CASHFREE_ENV === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";
}
function cashfreeHeaders(env) {
  return {
    "content-type": "application/json",
    "x-api-version": "2025-01-01",
    "x-client-id": required(env, "CASHFREE_CLIENT_ID"),
    "x-client-secret": required(env, "CASHFREE_CLIENT_SECRET")
  };
}
async function handleCreatePayment(request, env, url) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (request.headers.get("Origin") && request.headers.get("Origin") !== url.origin) return json({ error: "Origin not allowed" }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request body" }, 400); }
  try {
    const user = await verifyTelegramInitData(body.initData, env);
    const amount = Number(env.CASHFREE_PLAN_AMOUNT);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      return json({ error: "Premium price is not configured. Please contact the administrator." }, 503);
    }
    const customerPhone = String(body.customerPhone || "").replace(/[^0-9]/g, "");
    const customerEmail = String(body.customerEmail || "").trim().toLowerCase();
    if (!/^\d{10,15}$/.test(customerPhone) || customerEmail.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return json({ error: "Enter a valid mobile number and email address for the payment receipt." }, 400);
    }
    const orderId = "mk_" + crypto.randomUUID().replace(/-/g, "");
    // Persist the local order before contacting Cashfree. A webhook can arrive
    // immediately after Cashfree accepts the order, and must never race ahead of
    // the D1 ledger row (otherwise a genuine payment could be rejected as unknown).
    await env.MAHAKAAL_DB.prepare(
      "INSERT INTO cashfree_orders (order_id, user_id, amount, currency, status, created_at) VALUES (?, ?, ?, 'INR', 'PENDING', ?)"
    ).bind(orderId, String(user.id), Number(amount.toFixed(2)), Math.floor(Date.now() / 1000)).run();

    let cashfreeResponse;
    let order;
    try {
      cashfreeResponse = await fetch(cashfreeBase(env) + "/orders", {
        method: "POST",
        headers: cashfreeHeaders(env),
        body: JSON.stringify({
          order_id: orderId,
          order_amount: Number(amount.toFixed(2)),
          order_currency: "INR",
          customer_details: {
            customer_id: String(user.id),
            customer_phone: customerPhone,
            customer_email: customerEmail
          },
          order_note: "MAHAKAAL premium access - 24 hours",
          order_meta: {
            return_url: url.origin + "/?payment=return",
            notify_url: url.origin + "/api/cashfree/webhook"
          }
        })
      });
      order = await cashfreeResponse.json();
    } catch (error) {
      await env.MAHAKAAL_DB.prepare(
        "UPDATE cashfree_orders SET status = 'FAILED' WHERE order_id = ? AND status = 'PENDING'"
      ).bind(orderId).run();
      throw error;
    }
    if (!cashfreeResponse.ok || !order.payment_session_id || order.order_id !== orderId) {
      await env.MAHAKAAL_DB.prepare(
        "UPDATE cashfree_orders SET status = 'FAILED' WHERE order_id = ? AND status = 'PENDING'"
      ).bind(orderId).run();
      console.error("Cashfree order creation failed:", cashfreeResponse.status);
      return json({ error: "Payment checkout is temporarily unavailable." }, 502);
    }
    return json({
      order_id: orderId,
      payment_session_id: order.payment_session_id,
      amount: Number(amount.toFixed(2)),
      currency: "INR",
      mode: env.CASHFREE_ENV === "production" ? "production" : "sandbox"
    });
  } catch (error) {
    const status = /missing|expired|signature|identity|session/i.test(error.message) ? 401 : 503;
    if (status !== 401) console.error("Cashfree checkout setup failed:", error.message);
    return json({ error: status === 401 ? error.message : "Payment checkout is temporarily unavailable." }, status);
  }
}
async function verifyCashfreeSignature(rawBody, request, secret) {
  const timestamp = request.headers.get("x-webhook-timestamp");
  const supplied = request.headers.get("x-webhook-signature");
  if (!timestamp || !supplied) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(timestamp + rawBody)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  const expected = btoa(binary);
  if (expected.length !== supplied.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return mismatch === 0;
}
async function handleCashfreeWebhook(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = env.CASHFREE_CLIENT_SECRET;
  if (!secret) return new Response("Payment webhook is not configured", { status: 503 });
  const rawBody = await request.text();
  if (!await verifyCashfreeSignature(rawBody, request, secret)) return new Response("Invalid signature", { status: 401 });
  let event;
  try { event = JSON.parse(rawBody); } catch { return new Response("Invalid payload", { status: 400 }); }
  const data = event.data || {};
  const order = data.order || {};
  const payment = data.payment || {};
  if (event.type !== "PAYMENT_SUCCESS_WEBHOOK" || payment.payment_status !== "SUCCESS") return json({ ok: true, ignored: true });
  const orderId = String(order.order_id || "");
  if (!/^mk_[a-f0-9]{32}$/i.test(orderId)) return new Response("Unknown order", { status: 400 });
  const stored = await env.MAHAKAAL_DB.prepare(
    "SELECT order_id, user_id, amount, currency, status FROM cashfree_orders WHERE order_id = ?"
  ).bind(orderId).first();
  if (!stored || stored.currency !== "INR" ||
      Math.round(Number(order.order_amount) * 100) !== Math.round(Number(stored.amount) * 100) ||
      Math.round(Number(payment.payment_amount) * 100) !== Math.round(Number(stored.amount) * 100)) {
    return new Response("Order validation failed", { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  await env.MAHAKAAL_DB.batch([
    env.MAHAKAAL_DB.prepare(
      "UPDATE cashfree_orders SET status = 'SUCCESS', cf_payment_id = ?, paid_at = COALESCE(paid_at, ?) WHERE order_id = ? AND status IN ('PENDING', 'FAILED', 'SUCCESS')"
    ).bind(String(payment.cf_payment_id || ""), now, orderId),
    env.MAHAKAAL_DB.prepare(
      "INSERT INTO subscribers (user_id, username, trial_used, access_until, access_type) SELECT user_id, '', 1, ?, 'paid' FROM cashfree_orders WHERE order_id = ? AND status = 'SUCCESS' AND fulfilled_at IS NULL AND 1=1 ON CONFLICT(user_id) DO UPDATE SET trial_used = 1, access_until = MAX(COALESCE(subscribers.access_until, 0), ?) + ?, access_type = 'paid'"
    ).bind(now + PAID_SECONDS, orderId, now, PAID_SECONDS),
    env.MAHAKAAL_DB.prepare(
      "UPDATE cashfree_orders SET fulfilled_at = ? WHERE order_id = ? AND status = 'SUCCESS' AND fulfilled_at IS NULL"
    ).bind(now, orderId)
  ]);
  return json({ ok: true });
}

async function handleDashboard(request, env, url) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (request.headers.get("Origin") && request.headers.get("Origin") !== url.origin) return json({ error: "Origin not allowed" }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request body" }, 400); }
  try {
    const user = await verifyTelegramInitData(body.initData, env);
    return json(await dashboardData(env, user));
  } catch (error) {
    const status = /missing|expired|signature|identity|session/i.test(error.message) ? 401 : 503;
    return json({ error: status === 401 ? error.message : "Dashboard is temporarily unavailable." }, status);
  }
}
async function handleWebTrial(request, env, url) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (request.headers.get("Origin") && request.headers.get("Origin") !== url.origin) return json({ error: "Origin not allowed" }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request body" }, 400); }
  try {
    const user = await verifyTelegramInitData(body.initData, env);
    const result = await startTrialForWebApp(env, user);
    return json(result, result.ok ? 200 : 409);
  } catch (error) {
    const status = /missing|expired|signature|identity|session/i.test(error.message) ? 401 : 503;
    return json({ error: status === 401 ? error.message : "Trial activation is temporarily unavailable." }, status);
  }
}

async function startTrial(env, user, chatId) {
  const result = await startTrialForWebApp(env, user);
  if (!result.ok) {
    await sendMessage(env, chatId, result.message);
    return;
  }
  await sendMessage(env, chatId, `Your 3-day free trial is active. Join the private channel using this one-time link (valid for 15 minutes):\n${result.invite_link}`);
}
async function approve(env, chatId, targetId) {
  const now = Math.floor(Date.now() / 1000);
  const until = now + PAID_SECONDS;
  const existing = await subscriber(env, targetId);
  if (!existing) {
    await env.MAHAKAAL_DB.prepare(
      "INSERT INTO subscribers (user_id, username, trial_used, access_until, access_type) VALUES (?, '', 1, ?, 'paid')"
    ).bind(String(targetId), until).run();
  } else {
    await env.MAHAKAAL_DB.prepare(
      "UPDATE subscribers SET trial_used = 1, access_until = MAX(COALESCE(access_until, 0), ?) + ?, access_type = 'paid' WHERE user_id = ?"
    ).bind(now, PAID_SECONDS, String(targetId)).run();
  }
  const link = await issueInvite(env, targetId);
  await sendMessage(env, chatId, `Approved user ${targetId} for 24 hours. Invite link:\n${link}`);
}
async function handleUpdate(request, env) {
  const expected = env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) return new Response("Webhook secret is not configured", { status: 503 });
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (supplied !== expected) return new Response("Unauthorized", { status: 401 });
  const update = await request.json();
  const message = update.message;
  if (!message || !message.from || !message.chat) return json({ ok: true });
  const text = String(message.text || "").trim();
  const chatId = message.chat.id;
  const user = message.from;
  // Ignore ordinary chat text; only process slash commands.
  if (!text.startsWith("/")) return json({ ok: true });
  try {
    const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();
    const privateOnlyCommands = ["/trial", "/status", "/join", "/approve", "/revoke"];
    if (privateOnlyCommands.includes(command) && message.chat.type !== "private") {
      await sendMessage(env, chatId, "For privacy and account security, use this command in a private chat with the bot.");
      return json({ ok: true });
    }
    if (command === "/start" || command === "/help") {
      const welcome = "Welcome to MAHAKAAL Premium. Match details and countdown are public. Use /trial once for your 3-day trial. Use /status to check access and /join to get your private-channel invite when access is active. Paid access is activated by an administrator after payment review.";
      if (env.WEBAPP_URL) {
        const appUrl = new URL(env.WEBAPP_URL);
        if (appUrl.protocol !== "https:") throw new Error("WEBAPP_URL must use HTTPS");
        await telegram(env, "sendMessage", {
          chat_id: chatId, text: welcome,
          reply_markup: { inline_keyboard: [[{ text: "OPEN MEMBER DASHBOARD", web_app: { url: appUrl.toString() } }]] }
        });
      } else {
        await sendMessage(env, chatId, welcome);
      }
    } else if (command === "/trial" && text.split(/\s+/).length === 1) {
      await startTrial(env, user, chatId);
    } else if (command === "/status" && text.split(/\s+/).length === 1) {
      const row = await subscriber(env, user.id);
      const now = Math.floor(Date.now() / 1000);
      if (row && Number(row.access_until || 0) > now && ["trial", "paid"].includes(row.access_type)) {
        await sendMessage(env, chatId, `Access active until ${new Date(Number(row.access_until) * 1000).toISOString()} (${row.access_type}).`);
      } else {
        await sendMessage(env, chatId, "No active access. Use /trial if you have not used your one-time trial.");
      }
    } else if (command === "/join" && text.split(/\s+/).length === 1) {
      const row = await subscriber(env, user.id);
      const now = Math.floor(Date.now() / 1000);
      if (!row || Number(row.access_until || 0) <= now || !["trial", "paid"].includes(String(row.access_type))) {
        await sendMessage(env, chatId, "No active subscription. Use /status to check your access or contact the administrator after payment.");
      } else {
        const link = await issueInvite(env, user.id);
        await sendMessage(env, chatId, `Your private-channel invite link (valid for 15 minutes and one use):\n${link}`);
      }
    } else if (command === "/approve") {
      if (!(await isAdmin(env, user.id))) return sendMessage(env, chatId, "Not authorized.");
      const parts = text.split(/\s+/);
      const targetId = parts[1];
      if (parts.length !== 2 || !/^\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /approve TELEGRAM_USER_ID");
      await approve(env, chatId, targetId);
    } else if (command === "/revoke") {
      if (!(await isAdmin(env, user.id))) return sendMessage(env, chatId, "Not authorized.");
      const parts = text.split(/\s+/);
      const targetId = parts[1];
      if (parts.length !== 2 || !/^\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /revoke TELEGRAM_USER_ID");
      await env.MAHAKAAL_DB.prepare("UPDATE subscribers SET access_until = ?, access_type = 'revoked' WHERE user_id = ?")
        .bind(Math.floor(Date.now() / 1000), targetId).run();
      await sendMessage(env, chatId, `Access revoked for ${targetId}.`);
    } else {
      await sendMessage(env, chatId, "Unknown command. Send /help.");
    }
  } catch (error) {
    console.error("Telegram update failed:", error.message);
    await sendMessage(env, chatId, "Sorry, the request could not be completed. Please contact the administrator.");
  }
  return json({ ok: true });
}
async function ensureTelegramWebhook(env) {
  const webhookUrl = "https://mahakaal-premium-bot.das-personal2027.workers.dev/telegram/webhook";
  // Re-apply the URL and secret on every scheduled run. getWebhookInfo does not
  // reveal whether Telegram has the expected secret_token configured.
  await telegram(env, "setWebhook", {
    url: webhookUrl,
    secret_token: required(env, "TELEGRAM_WEBHOOK_SECRET"),
    allowed_updates: ["message"],
    drop_pending_updates: false
  });
  const info = await telegram(env, "getWebhookInfo");
  if (info.url !== webhookUrl) {
    throw new Error("Telegram webhook URL verification failed");
  }
  console.log("Telegram webhook verified:", info.url, "pending updates:", info.pending_update_count || 0);
  if (info.last_error_message) {
    console.error("Telegram webhook reports delivery issue:", info.last_error_message);
  }
}

async function expireSubscribers(env) {
  const now = Math.floor(Date.now() / 1000);
  // Process a bounded batch so a large expiry backlog cannot monopolize one
  // scheduled invocation. Failed rows remain eligible for the next five-minute run.
  const expired = await env.MAHAKAAL_DB.prepare(
    "SELECT user_id FROM subscribers WHERE access_until IS NOT NULL AND access_until <= ? AND access_type IN ('trial', 'paid', 'revoked') ORDER BY access_until ASC LIMIT 25"
  ).bind(now).all();
  const failures = [];
  const ownerSkips = [];
  for (const row of expired.results || []) {
    try {
      await telegram(env, "banChatMember", { chat_id: required(env, "CHANNEL_ID"), user_id: Number(row.user_id), revoke_messages: false });
      await telegram(env, "unbanChatMember", { chat_id: required(env, "CHANNEL_ID"), user_id: Number(row.user_id), only_if_banned: true });
      await env.MAHAKAAL_DB.prepare(
        "UPDATE subscribers SET access_type = 'expired' WHERE user_id = ? AND access_until <= ? AND access_type IN ('trial', 'paid', 'revoked')"
      ).bind(String(row.user_id), now).run();
    } catch (error) {
      if (/can't remove chat owner/i.test(String(error.message || error))) {
        // Telegram channel owners cannot be removed. End the bot entitlement and
        // persist this terminal state so the five-minute expiry job won't retry it.
        try {
          await env.MAHAKAAL_DB.prepare(
            "UPDATE subscribers SET access_type = 'expired_owner' WHERE user_id = ? AND access_until <= ? AND access_type IN ('trial', 'paid', 'revoked')"
          ).bind(String(row.user_id), now).run();
          ownerSkips.push(String(row.user_id));
          console.warn("Expiry removal skipped for channel owner; entitlement expired:", String(row.user_id));
        } catch (recordError) {
          failures.push(String(row.user_id));
          console.error("Could not record unremovable channel owner expiry:", recordError.message);
        }
      } else {
        failures.push(String(row.user_id));
        console.error("Expiry removal failed for subscriber:", error.message);
      }
    }
  }
  if (ownerSkips.length) {
    const sample = ownerSkips.slice(0, 5).join(", ");
    const suffix = ownerSkips.length > 5 ? ", ..." : "";
    try {
      await sendMessage(env, required(env, "ADMIN_ID"),
        `NOTICE: ${ownerSkips.length} expired subscriber account(s) belong to the channel owner and cannot be removed by Telegram. Their bot access entitlement has been marked expired. Affected user IDs (first 5): ${sample}${suffix}. No further removal retries will be made for these accounts.`);
    } catch (notifyError) {
      console.error("Channel-owner expiry notice failed:", notifyError.message);
    }
  }
  if (failures.length) {
    const sample = failures.slice(0, 5).join(", ");
    const suffix = failures.length > 5 ? ", ..." : "";
    try {
      await sendMessage(env, required(env, "ADMIN_ID"),
        `ALERT: automatic channel removal failed for ${failures.length} expired subscriber(s) in this run. Affected user IDs (first 5): ${sample}${suffix}. Failed accounts will be retried on the next scheduled run. Check channel bot permissions and configuration.`);
    } catch (notifyError) {
      console.error("Expiry failure admin notification failed:", notifyError.message);
    }
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true, service: "mahakaal-premium-bot" });
    if (url.pathname === "/api/dashboard") return handleDashboard(request, env, url);
    if (url.pathname === "/api/trial") return handleWebTrial(request, env, url);
    if (url.pathname === "/api/create-payment") return handleCreatePayment(request, env, url);
    if (url.pathname === "/api/cashfree/webhook") return handleCashfreeWebhook(request, env);
    if (request.method === "POST" && url.pathname === "/telegram/webhook") return handleUpdate(request, env);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await ensureTelegramWebhook(env);
      } catch (error) {
        console.error("Telegram webhook registration failed:", error.message);
      }
      await expireSubscribers(env);
    })());
  }
};
