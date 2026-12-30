import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

function mockDb(initialRows = []) {
  const rows = new Map(initialRows.map(row => [String(row.user_id), { ...row }]));
  const statements = [];
  return {
    rows,
    statements,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT user_id, username, trial_used")) return rows.get(String(values[0])) || null;
          throw new Error("Unexpected SELECT: " + sql);
        },
        async all() {
          if (sql.includes("SELECT user_id FROM subscribers")) {
            return { results: [...rows.values()].filter(row =>
              row.access_until != null && Number(row.access_until) <= Number(values[0]) &&
              ["trial", "paid", "revoked"].includes(String(row.access_type))
            ).sort((a, b) => Number(a.access_until) - Number(b.access_until)).slice(0, 25).map(row => ({ user_id: row.user_id })) };
          }
          throw new Error("Unexpected query: " + sql);
        },
        async run() {
          statements.push({ sql, values });
          if (sql.startsWith("INSERT INTO subscribers")) {
            const [id, username, until] = sql.includes("VALUES (?, '', 1, ?, 'paid')")
              ? [values[0], "", values[1]]
              : values;
            rows.set(String(id), { user_id: String(id), username, trial_used: 1, access_until: until, access_type: "paid" });
          } else if (sql.startsWith("UPDATE subscribers SET access_until = ?, access_type = 'paid'")) {
            const [until, id] = values;
            const row = rows.get(String(id));
            if (row) { row.access_until = until; row.access_type = "paid"; }
          } else if (sql.startsWith("UPDATE subscribers SET access_until = ?, access_type = 'revoked'")) {
            const [until, id] = values;
            const row = rows.get(String(id));
            if (row) { row.access_until = until; row.access_type = "revoked"; }
          } else if (sql.startsWith("UPDATE subscribers SET access_type = 'expired'")) {
            const [id, now] = values;
            const row = rows.get(String(id));
            if (row && Number(row.access_until) <= Number(now) && ["trial", "paid", "revoked"].includes(row.access_type)) {
              row.access_type = "expired";
            }
          } else {
            throw new Error("Unexpected mutation: " + sql);
          }
          return { meta: { changes: 1 } };
        }
      };
      return statement;
    }
  };
}

async function sendCommand({ command, db, userId = "9001" }) {
  const originalFetch = globalThis.fetch;
  const telegramCalls = [];
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    telegramCalls.push({ method, payload: JSON.parse(init.body) });
    const result = method === "createChatInviteLink" ? { invite_link: "https://t.me/+test-invite" } : { message_id: 1 };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const response = await worker.fetch(new Request("https://bot.example/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "hook-secret", "content-type": "application/json" },
      body: JSON.stringify({ message: {
        text: command, from: { id: 100, username: "admin" },
        chat: { id: 100, type: "private" }
      } })
    }), {
      TELEGRAM_WEBHOOK_SECRET: "hook-secret",
      TELEGRAM_BOT_TOKEN: "test-token",
      ADMIN_ID: "100",
      CHANNEL_ID: "-100123",
      MAHAKAAL_DB: db
    });
    assert.equal(response.status, 200);
    return telegramCalls;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("admin approval creates a paid entitlement for exactly 24 hours and issues an invite", async () => {
  const originalNow = Date.now;
  const now = 1_800_000_000_000;
  Date.now = () => now;
  const db = mockDb();
  try {
    const calls = await sendCommand({ command: "/approve 9001", db });
    const row = db.rows.get("9001");
    assert.equal(row.access_type, "paid");
    assert.equal(row.trial_used, 1, "a paid-first account must not claim a trial later");
    assert.equal(row.access_until, Math.floor(now / 1000) + 86400);
    assert.deepEqual(calls.map(call => call.method), ["createChatInviteLink", "sendMessage"]);
    assert.match(calls[1].payload.text, /Approved user 9001 for 24 hours/);
  } finally {
    Date.now = originalNow;
  }
});

test("admin revocation immediately changes entitlement to revoked and expires it now", async () => {
  const originalNow = Date.now;
  const now = 1_800_000_000_000;
  Date.now = () => now;
  const db = mockDb([{ user_id: "9001", username: "member", trial_used: 1, access_until: 1_900_000_000, access_type: "paid" }]);
  try {
    const calls = await sendCommand({ command: "/revoke 9001", db });
    const row = db.rows.get("9001");
    assert.equal(row.access_type, "revoked");
    assert.equal(row.access_until, Math.floor(now / 1000));
    assert.equal(calls.length, 1);
    assert.match(calls[0].payload.text, /Access revoked for 9001/);
  } finally {
    Date.now = originalNow;
  }
});
test("revoked and expired subscribers cannot obtain a fresh channel invite", async () => {
  const cases = [
    { user_id: "100", trial_used: 1, access_until: 1_900_000_000, access_type: "revoked" },
    { user_id: "100", trial_used: 1, access_until: 1, access_type: "paid" }
  ];
  for (const row of cases) {
    const db = mockDb([row]);
    const calls = await sendCommand({ command: "/join", db });
    assert.deepEqual(calls.map(call => call.method), ["sendMessage"]);
    assert.match(calls[0].payload.text, /No active subscription/);
  }
});


async function runExpiry(db, fetchImpl) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    let scheduledWork;
    await worker.scheduled({}, {
      MAHAKAAL_DB: db,
      TELEGRAM_BOT_TOKEN: "test-token",
      CHANNEL_ID: "-100123",
      ADMIN_ID: "999"
    }, { waitUntil(promise) { scheduledWork = promise; } });
    await scheduledWork;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("scheduled expiry removes channel access before marking subscribers expired", async () => {
  const originalNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  const db = mockDb([
    { user_id: "2001", access_until: 1_799_999_000, access_type: "trial" },
    { user_id: "2002", access_until: 1_799_999_100, access_type: "paid" }
  ]);
  const calls = [];
  try {
    await runExpiry(db, async (url, init) => {
      const method = String(url).split("/").pop();
      calls.push({ method, payload: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });
    assert.equal(db.rows.get("2001").access_type, "expired");
    assert.equal(db.rows.get("2002").access_type, "expired");
    assert.deepEqual(calls.map(call => call.method), [
      "banChatMember", "unbanChatMember", "banChatMember", "unbanChatMember"
    ]);
  } finally {
    Date.now = originalNow;
  }
});

test("failed scheduled expiry remains eligible and succeeds on the next run", async () => {
  const originalNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  const db = mockDb([
    { user_id: "3001", access_until: 1_799_999_000, access_type: "paid" }
  ]);
  let failFirstBan = true;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = String(url).split("/").pop();
    const payload = JSON.parse(init.body);
    calls.push({ method, payload });
    if (method === "banChatMember" && failFirstBan) {
      failFirstBan = false;
      return new Response(JSON.stringify({ ok: false, description: "temporary Telegram failure" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  try {
    await runExpiry(db, fetchImpl);
    assert.equal(db.rows.get("3001").access_type, "paid", "failed removal must not mark the row expired");
    assert.ok(calls.some(call => call.method === "sendMessage" && /will be retried/.test(call.payload.text)));

    await runExpiry(db, fetchImpl);
    assert.equal(db.rows.get("3001").access_type, "expired", "successful retry should mark the row expired");
    assert.deepEqual(calls.filter(call => ["banChatMember", "unbanChatMember"].includes(call.method)).map(call => call.method),
      ["banChatMember", "banChatMember", "unbanChatMember"]);
  } finally {
    Date.now = originalNow;
  }
});
