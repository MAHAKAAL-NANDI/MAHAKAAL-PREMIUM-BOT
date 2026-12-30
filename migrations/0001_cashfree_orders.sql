-- Additive Cashfree order ledger. Existing subscribers, payments and live_matches tables are untouched.
CREATE TABLE IF NOT EXISTS cashfree_orders (
  order_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'PENDING',
  cf_payment_id TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  fulfilled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cashfree_orders_user_created
  ON cashfree_orders(user_id, created_at DESC);
