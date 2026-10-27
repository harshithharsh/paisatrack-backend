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
