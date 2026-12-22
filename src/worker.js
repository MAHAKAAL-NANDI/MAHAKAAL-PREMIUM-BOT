const DAY = 86400;
const TRIAL_SECONDS = 3 * DAY;
const PAID_SECONDS = DAY;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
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
  if (!response.ok || !result.ok) throw new Error(`Telegram API ${method} failed`);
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
async function issueInvite(env, userId) {
  const row = await subscriber(env, userId);
  if (!row || Number(row.access_until || 0) <= Math.floor(Date.now() / 1000)) {
    throw new Error("No active subscription");
  }
  const invite = await telegram(env, "createChatInviteLink", {
    chat_id: required(env, "CHANNEL_ID"),
    member_limit: 1,
    expire_date: Math.floor(Date.now() / 1000) + 900,
    name: `user-${String(userId).slice(0, 24)}`
  });
  return invite.invite_link;
}
async function startTrial(env, user, chatId) {
  const now = Math.floor(Date.now() / 1000);
  const until = now + TRIAL_SECONDS;
  const name = user.username || [user.first_name, user.last_name].filter(Boolean).join(" ") || "";
  const result = await env.MAHAKAAL_DB.prepare(
    "INSERT INTO subscribers (user_id, username, trial_used, access_until, access_type) VALUES (?, ?, 1, ?, 'trial') ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, trial_used = 1, access_until = excluded.access_until, access_type = 'trial' WHERE COALESCE(subscribers.trial_used, 0) = 0 AND COALESCE(subscribers.access_until, 0) <= ?"
  ).bind(String(user.id), name, until, now).run();
  if (!result.meta || result.meta.changes !== 1) {
    await sendMessage(env, chatId, "Your free trial is unavailable because it was already used or you already have active access. Contact the administrator for help.");
    return;
  }
  const link = await issueInvite(env, user.id);
  await sendMessage(env, chatId, `Your 3-day free trial is active. Join the private channel using this one-time link (valid for 15 minutes):\n${link}`);
}
async function approve(env, chatId, targetId) {
  const now = Math.floor(Date.now() / 1000);
  const until = now + PAID_SECONDS;
  const existing = await subscriber(env, targetId);
  if (!existing) {
    await env.MAHAKAAL_DB.prepare(
      "INSERT INTO subscribers (user_id, username, trial_used, access_until, access_type) VALUES (?, '', 0, ?, 'paid')"
    ).bind(String(targetId), until).run();
  } else {
    await env.MAHAKAAL_DB.prepare(
      "UPDATE subscribers SET access_until = ?, access_type = 'paid' WHERE user_id = ?"
    ).bind(until, String(targetId)).run();
  }
  const link = await issueInvite(env, targetId);
  await sendMessage(env, chatId, `Approved user ${targetId} for 24 hours. Invite link:\n${link}`);
}
async function handleUpdate(request, env) {
  const expected = required(env, "TELEGRAM_WEBHOOK_SECRET");
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (supplied !== expected) return new Response("Unauthorized", { status: 401 });
  const update = await request.json();
  const message = update.message;
  if (!message || !message.from || !message.chat) return json({ ok: true });
  const text = String(message.text || "").trim();
  const chatId = message.chat.id;
  const user = message.from;
  try {
    if (text.startsWith("/start") || text.startsWith("/help")) {
      await sendMessage(env, chatId, "Welcome to MAHAKAAL Premium. Match details and countdown are public. Use /trial once for your 3-day trial. Use /status to check access. Paid access is activated by an administrator after payment review.");
    } else if (text === "/trial") {
      await startTrial(env, user, chatId);
    } else if (text === "/status") {
      const row = await subscriber(env, user.id);
      const now = Math.floor(Date.now() / 1000);
      if (row && Number(row.access_until || 0) > now) {
        await sendMessage(env, chatId, `Access active until ${new Date(Number(row.access_until) * 1000).toISOString()} (${row.access_type}).`);
      } else {
        await sendMessage(env, chatId, "No active access. Use /trial if you have not used your one-time trial.");
      }
    } else if (text.startsWith("/approve ")) {
      if (!(await isAdmin(env, user.id))) return sendMessage(env, chatId, "Not authorized.");
      const targetId = text.split(/\s+/)[1];
      if (!/^\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /approve TELEGRAM_USER_ID");
      await approve(env, chatId, targetId);
    } else if (text.startsWith("/revoke ")) {
      if (!(await isAdmin(env, user.id))) return sendMessage(env, chatId, "Not authorized.");
      const targetId = text.split(/\s+/)[1];
      if (!/^\d+$/.test(targetId || "")) return sendMessage(env, chatId, "Usage: /revoke TELEGRAM_USER_ID");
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
async function expireSubscribers(env) {
  const now = Math.floor(Date.now() / 1000);
  const expired = await env.MAHAKAAL_DB.prepare(
    "SELECT user_id FROM subscribers WHERE access_until IS NOT NULL AND access_until <= ? AND access_type IN ('trial', 'paid', 'revoked')"
  ).bind(now).all();
  for (const row of expired.results || []) {
    try {
      await telegram(env, "banChatMember", { chat_id: required(env, "CHANNEL_ID"), user_id: Number(row.user_id), revoke_messages: false });
      await telegram(env, "unbanChatMember", { chat_id: required(env, "CHANNEL_ID"), user_id: Number(row.user_id), only_if_banned: true });
      await env.MAHAKAAL_DB.prepare(
        "UPDATE subscribers SET access_type = 'expired' WHERE user_id = ? AND access_until <= ? AND access_type IN ('trial', 'paid', 'revoked')"
      ).bind(String(row.user_id), now).run();
    } catch (error) {
      console.error("Expiry removal failed for subscriber:", error.message);
    }
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true, service: "mahakaal-premium-bot" });
    if (request.method === "POST" && url.pathname === "/telegram/webhook") return handleUpdate(request, env);
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(expireSubscribers(env));
  }
};
