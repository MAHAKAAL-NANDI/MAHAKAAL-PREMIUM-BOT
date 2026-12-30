import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../src/worker.js";

const ORDER_ID = "mk_0123456789abcdef0123456789abcdef";
const SECRET = "cashfree-test-secret";

function makeDb({ fulfilledAt = null, subscriber = null } = {}) {
  const orders = new Map([[ORDER_ID, {
    order_id: ORDER_ID, user_id: "7001", amount: 100, currency: "INR",
    status: "PENDING", fulfilled_at: fulfilledAt, paid_at: null
  }]]);
  const subscribers = new Map(subscriber ? [["7001", { ...subscriber }]] : []);
  const db = {
    orders,
    subscribers,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM cashfree_orders WHERE order_id = ?")) {
            const row = orders.get(String(values[0]));
            return row ? { ...row } : null;
          }
          throw new Error("Unexpected first(): " + sql);
        }
      };
      statement.sql = sql;
      statement.values = () => values;
      return statement;
    },
    async batch(statements) {
      for (const statement of statements) {
        const sql = statement.sql;
        const values = statement.values();
        if (sql.startsWith("UPDATE cashfree_orders SET status = 'SUCCESS'")) {
          const row = orders.get(String(values[2]));
          if (row && ["PENDING", "FAILED", "SUCCESS"].includes(row.status)) {
            row.status = "SUCCESS";
            row.cf_payment_id = values[0];
            row.paid_at ??= values[1];
          }
        } else if (sql.startsWith("INSERT INTO subscribers")) {
          const [initialUntil, orderId, now, duration] = values;
          const order = orders.get(String(orderId));
          if (order && order.status === "SUCCESS" && order.fulfilled_at == null) {
            const current = subscribers.get(order.user_id);
            if (current) {
              current.trial_used = 1;
              current.access_until = Math.max(Number(current.access_until || 0), Number(now)) + Number(duration);
              current.access_type = "paid";
            } else {
              subscribers.set(order.user_id, {
                user_id: order.user_id, username: "", trial_used: 1,
                access_until: initialUntil, access_type: "paid"
              });
            }
          }
        } else if (sql.startsWith("UPDATE cashfree_orders SET fulfilled_at")) {
          const row = orders.get(String(values[1]));
          if (row && row.status === "SUCCESS" && row.fulfilled_at == null) row.fulfilled_at = values[0];
        } else {
          throw new Error("Unexpected batch statement: " + sql);
        }
      }
      return statements.map(() => ({ success: true }));
    }
  };
  return db;
}

async function signedWebhook(payload, { secret = SECRET, timestamp = String(Math.floor(Date.now() / 1000)) } = {}) {
  const rawBody = JSON.stringify(payload);
  const key = await webcrypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const digest = await webcrypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(timestamp + rawBody)
  );
  const signature = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return new Request("https://bot.example/api/cashfree/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-timestamp": timestamp,
      "x-webhook-signature": signature
    },
    body: rawBody
  });
}

function successEvent(overrides = {}) {
  return {
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: ORDER_ID, order_amount: "100.00", order_currency: "INR", ...(overrides.order || {}) },
      payment: { cf_payment_id: "cf-payment-1", payment_status: "SUCCESS", payment_amount: "100.00", ...(overrides.payment || {}) }
    }
  };
}

async function deliver(request, db) {
  const originalCrypto = globalThis.crypto;
  globalThis.crypto = webcrypto;
  try {
    return await worker.fetch(request, {
      CASHFREE_CLIENT_SECRET: SECRET,
      MAHAKAAL_DB: db
    });
  } finally {
    globalThis.crypto = originalCrypto;
  }
}

test("Cashfree webhook rejects an invalid signature without changing the order or entitlement", async () => {
  const db = makeDb();
  const request = await signedWebhook(successEvent(), { secret: "wrong-secret" });
  const response = await deliver(request, db);
  assert.equal(response.status, 401);
  assert.equal(db.orders.get(ORDER_ID).status, "PENDING");
  assert.equal(db.subscribers.has("7001"), false);
});

test("verified Cashfree payment grants exactly 24 hours and marks the order fulfilled", async () => {
  const originalNow = Date.now;
  const now = 1_800_000_000_000;
  Date.now = () => now;
  const db = makeDb();
  try {
    const response = await deliver(await signedWebhook(successEvent()), db);
    assert.equal(response.status, 200);
    const member = db.subscribers.get("7001");
    assert.equal(member.access_type, "paid");
    assert.equal(member.trial_used, 1);
    assert.equal(member.access_until, Math.floor(now / 1000) + 86400);
    assert.equal(db.orders.get(ORDER_ID).status, "SUCCESS");
    assert.equal(db.orders.get(ORDER_ID).fulfilled_at, Math.floor(now / 1000));
  } finally {
    Date.now = originalNow;
  }
});

test("duplicate Cashfree success webhook does not extend the same order twice", async () => {
  const originalNow = Date.now;
  const now = 1_800_000_000_000;
  Date.now = () => now;
  const db = makeDb();
  try {
    const first = await deliver(await signedWebhook(successEvent()), db);
    const firstExpiry = db.subscribers.get("7001").access_until;
    const duplicate = await deliver(await signedWebhook(successEvent()), db);
    assert.equal(first.status, 200);
    assert.equal(duplicate.status, 200);
    assert.equal(db.subscribers.get("7001").access_until, firstExpiry);
  } finally {
    Date.now = originalNow;
  }
});

test("Cashfree webhook rejects an amount mismatch and grants no access", async () => {
  const db = makeDb();
  const request = await signedWebhook(successEvent({ payment: { payment_amount: "99.00" } }));
  const response = await deliver(request, db);
  assert.equal(response.status, 400);
  assert.equal(db.subscribers.has("7001"), false);
  assert.equal(db.orders.get(ORDER_ID).status, "PENDING");
});
