-- Encrypted OAuth state for the INDmoney MCP connection (client registration, tokens, PKCE verifier).
CREATE TABLE IF NOT EXISTS oauth_secrets (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per refresh attempt.
CREATE TABLE IF NOT EXISTS sync_runs (
  id           SERIAL PRIMARY KEY,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  status       TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed')),
  data_source  TEXT NOT NULL,
  error        TEXT,
  warnings     JSONB NOT NULL DEFAULT '[]',
  tools        JSONB NOT NULL DEFAULT '[]',
  report       JSONB
);

-- Portfolio totals captured by each successful sync. These rows are the only source for the
-- performance chart: INDmoney's MCP has no portfolio history tool.
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  id            SERIAL PRIMARY KEY,
  sync_run_id   INTEGER NOT NULL UNIQUE REFERENCES sync_runs(id) ON DELETE CASCADE,
  captured_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  data_source   TEXT NOT NULL,
  summary       JSONB NOT NULL,
  allocation    JSONB NOT NULL
);

-- Liabilities as reported in networth_snapshot (loans, credit cards). Added after the first release.
ALTER TABLE portfolio_snapshots ADD COLUMN IF NOT EXISTS liabilities JSONB;

CREATE TABLE IF NOT EXISTS holdings (
  id               SERIAL PRIMARY KEY,
  snapshot_id      INTEGER NOT NULL REFERENCES portfolio_snapshots(id) ON DELETE CASCADE,
  holding_key      TEXT NOT NULL,
  asset_name       TEXT NOT NULL,
  asset_type       TEXT NOT NULL,
  symbol           TEXT,
  broker           TEXT,
  currency         TEXT NOT NULL,
  currency_assumed BOOLEAN NOT NULL DEFAULT false,
  quantity         NUMERIC,
  invested_amount  NUMERIC,
  current_value    NUMERIC,
  profit_loss      NUMERIC,
  return_pct       NUMERIC
);
CREATE INDEX IF NOT EXISTS holdings_snapshot_idx ON holdings(snapshot_id);

-- Raw MCP tool responses, kept locally to verify field mapping. Optional (STORE_RAW_PAYLOADS).
CREATE TABLE IF NOT EXISTS raw_payloads (
  id           SERIAL PRIMARY KEY,
  sync_run_id  INTEGER NOT NULL REFERENCES sync_runs(id) ON DELETE CASCADE,
  tool_name    TEXT NOT NULL,
  arguments    JSONB NOT NULL DEFAULT '{}',
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Savings goals the user defines in this app. INDmoney has no goals tool; progress is computed
-- from the latest synced holdings of the chosen asset types.
CREATE TABLE IF NOT EXISTS goals (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  target_amount  NUMERIC NOT NULL CHECK (target_amount > 0),
  target_date    DATE NOT NULL,
  asset_types    TEXT[] NOT NULL CHECK (cardinality(asset_types) > 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Baseline for "on track": how much already counted toward the goal when it was set.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS start_amount NUMERIC;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS start_date DATE NOT NULL DEFAULT CURRENT_DATE;

-- Closing an achieved goal freezes its final amount and removes it from the dashboard.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS closed_amount NUMERIC;

-- Goals can be switched off (paused): kept, but not tracked on the dashboard.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;

-- Goals can also count specific holdings ({ key, name, assetType }), so asset types are optional.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS holdings JSONB NOT NULL DEFAULT '[]';
ALTER TABLE goals DROP CONSTRAINT IF EXISTS goals_asset_types_check;

-- Investments the user adds by hand (not tracked by INDmoney). Merged into holdings at read time.
CREATE TABLE IF NOT EXISTS manual_investments (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  asset_type       TEXT NOT NULL CHECK (length(asset_type) BETWEEN 1 AND 60),
  quantity         NUMERIC CHECK (quantity IS NULL OR quantity >= 0),
  invested_amount  NUMERIC CHECK (invested_amount IS NULL OR invested_amount >= 0),
  current_value    NUMERIC NOT NULL CHECK (current_value >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One-day change in value per holding, as INDmoney reports it (one_day_change, INR).
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS day_change NUMERIC;

-- Where a holding came from ('indmoney' or 'upstox'); NULL for older rows (= INDmoney).
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS source TEXT;

-- Loans, card dues and other debts the user adds by hand (not tracked by INDmoney).
CREATE TABLE IF NOT EXISTS manual_liabilities (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind        TEXT NOT NULL CHECK (kind IN ('loan', 'credit_card', 'other')),
  lender      TEXT CHECK (lender IS NULL OR length(lender) <= 120),
  amount      NUMERIC NOT NULL CHECK (amount >= 0),
  due_date    DATE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Monthly budget: a plan (categories and line items) plus what actually happened each month.
CREATE TABLE IF NOT EXISTS budget_categories (
  id        SERIAL PRIMARY KEY,
  name      TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 120),
  kind      TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS budget_items (
  id           SERIAL PRIMARY KEY,
  category_id  INTEGER NOT NULL REFERENCES budget_categories(id) ON DELETE CASCADE,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  planned      NUMERIC NOT NULL DEFAULT 0 CHECK (planned >= 0),
  note         TEXT,
  position     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (category_id, name)
);
-- Per-line monthly totals were replaced by transactions.
DROP TABLE IF EXISTS budget_actuals;
-- Money in or out against a budget category. The account is copied in by name so a transaction
-- still reads correctly after INDmoney renames or drops the account.
CREATE TABLE IF NOT EXISTS budget_transactions (
  id            SERIAL PRIMARY KEY,
  txn_date      DATE NOT NULL,
  amount        NUMERIC NOT NULL CHECK (amount > 0),
  category_id   INTEGER NOT NULL REFERENCES budget_categories(id) ON DELETE CASCADE,
  item_id       INTEGER REFERENCES budget_items(id) ON DELETE SET NULL,
  account_kind  TEXT CHECK (account_kind IN ('bank', 'credit_card', 'cash', 'other')),
  account_name  TEXT CHECK (length(account_name) BETWEEN 1 AND 120),
  description   TEXT CHECK (length(description) <= 200),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((account_kind IS NULL) = (account_name IS NULL))
);
CREATE INDEX IF NOT EXISTS budget_transactions_date ON budget_transactions (txn_date);

-- Pay-off goals clear linked debts instead of building up assets. A liability is { key, name, kind }:
-- key is 'indmoney:<kind>:<name>' or 'manual:<id>'. Budget lines that pay the debts are linked by id.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'save' CHECK (kind IN ('save', 'payoff'));
-- 'receive' goals collect money owed to you, counted from linked Budget income lines.
ALTER TABLE goals DROP CONSTRAINT IF EXISTS goals_kind_check;
ALTER TABLE goals ADD CONSTRAINT goals_kind_check CHECK (kind IN ('save', 'payoff', 'receive'));
ALTER TABLE goals ADD COLUMN IF NOT EXISTS liabilities JSONB NOT NULL DEFAULT '[]';
ALTER TABLE goals ADD COLUMN IF NOT EXISTS budget_item_ids INTEGER[] NOT NULL DEFAULT '{}';

-- Accounts for the Budget: your own list, with balances you type. INDmoney only supplies the
-- first list and a reference figure (reference_key); it never changes the balance.
CREATE TABLE IF NOT EXISTS budget_accounts (
  id                  SERIAL PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('bank', 'credit_card', 'cash', 'other')),
  name                TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  balance             NUMERIC,
  balance_updated_at  TIMESTAMPTZ,
  reference_key       TEXT,
  position            INTEGER NOT NULL DEFAULT 0,
  UNIQUE (kind, name)
);

-- Wallets: money held on a platform (e.g. stock-photo earnings) before it reaches a bank.
ALTER TABLE budget_accounts DROP CONSTRAINT IF EXISTS budget_accounts_kind_check;
ALTER TABLE budget_accounts ADD CONSTRAINT budget_accounts_kind_check CHECK (kind IN ('bank', 'credit_card', 'cash', 'wallet', 'other'));
ALTER TABLE budget_transactions DROP CONSTRAINT IF EXISTS budget_transactions_account_kind_check;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_account_kind_check
  CHECK (account_kind IN ('bank', 'credit_card', 'cash', 'wallet', 'other'));

-- Dollar transactions and wallets. Amounts and totals stay in INR; a USD transaction also keeps the
-- dollar amount and the rate it was converted at. An account's balance is in its own currency.
ALTER TABLE budget_transactions ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD'));
ALTER TABLE budget_transactions ADD COLUMN IF NOT EXISTS foreign_amount NUMERIC;
ALTER TABLE budget_transactions ADD COLUMN IF NOT EXISTS fx_rate NUMERIC;
ALTER TABLE budget_transactions DROP CONSTRAINT IF EXISTS budget_transactions_fx_check;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_fx_check CHECK (
  (currency = 'INR' AND foreign_amount IS NULL AND fx_rate IS NULL)
  OR (currency <> 'INR' AND foreign_amount > 0 AND fx_rate > 0)
);
ALTER TABLE budget_accounts ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD'));

-- Loyalty and reward points (hotel, airline, card). Not money: kept out of every total.
CREATE TABLE IF NOT EXISTS reward_programs (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 120),
  points      NUMERIC NOT NULL CHECK (points >= 0),
  value_inr   NUMERIC CHECK (value_inr IS NULL OR value_inr >= 0),
  expires_on  DATE,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every change to a program's points: the starting balance, points earned (+) and used (-).
CREATE TABLE IF NOT EXISTS reward_entries (
  id          SERIAL PRIMARY KEY,
  program_id  INTEGER NOT NULL REFERENCES reward_programs(id) ON DELETE CASCADE,
  entry_date  DATE NOT NULL,
  points      NUMERIC NOT NULL,
  note        TEXT CHECK (length(note) <= 200),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upstox holdings fetched once on request (Connections → Sync once). Later syncs take purchase cost from the
-- latest copy here instead of calling Upstox, which only answers from a whitelisted static IP.
CREATE TABLE IF NOT EXISTS upstox_snapshots (
  id          SERIAL PRIMARY KEY,
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  rows        JSONB NOT NULL
);
