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
-- The order the user arranged goals in (0 first). NULL until arranged: those follow, by target date.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS position INTEGER;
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
-- A line's plan over time: the month it starts, the month it ends, and its amount from a month onwards.
-- Changing next month's plan leaves earlier months as they were.
ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS from_month TEXT CHECK (from_month ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS until_month TEXT CHECK (until_month ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS plan_changes JSONB NOT NULL DEFAULT '[]';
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
-- Saving goals can count reward programs (miles, hotel points) at your own ₹ estimate of them.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS reward_ids INTEGER[] NOT NULL DEFAULT '{}';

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

-- Any currency: an ISO code (the app checks it against domain/currencies.ts).
ALTER TABLE budget_transactions DROP CONSTRAINT IF EXISTS budget_transactions_currency_check;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_currency_check CHECK (currency ~ '^[A-Z]{3}$');
ALTER TABLE budget_accounts DROP CONSTRAINT IF EXISTS budget_accounts_currency_check;
ALTER TABLE budget_accounts ADD CONSTRAINT budget_accounts_currency_check CHECK (currency ~ '^[A-Z]{3}$');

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

-- =====================================================================================================
-- Accounts. Everything a person enters belongs to one user (user_id); user 1 is the owner, the only
-- account that can connect INDmoney and Upstox. This whole file runs as one transaction at startup.
-- =====================================================================================================
CREATE TABLE IF NOT EXISTS users (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  -- Lower-case. NULL only for the owner's login made before accounts had emails, until one is set.
  email          TEXT UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  -- scrypt hash and salt (base64). The password itself is never stored.
  password_hash  TEXT NOT NULL,
  password_salt  TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Google account id (the token's "sub") for people who sign in with Google. NULL when not linked.
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT UNIQUE;

-- Signed-in browsers: a hash of each session token (never the token), whose it is and when it expires.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

-- Each user's own settings: assistant provider, model, API keys (encrypted), notes, hidden holdings,
-- asset type names, loan statuses and the dashboard brief. oauth_secrets keeps only the INDmoney connection.
CREATE TABLE IF NOT EXISTS user_settings (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- One-time move from the single login to accounts. Safe to run again: each step only acts on what is left.
DO $$
DECLARE
  acct json;
  legacy boolean;
  t text;
  data_tables text[] := ARRAY['sync_runs', 'portfolio_snapshots', 'holdings', 'raw_payloads', 'upstox_snapshots', 'goals',
    'manual_investments', 'manual_liabilities', 'budget_categories', 'budget_items', 'budget_transactions',
    'budget_accounts', 'reward_programs', 'reward_entries'];
BEGIN
  -- 1. The existing login becomes user 1 (the owner) with the same password hash, and stays signed in.
  IF NOT EXISTS (SELECT 1 FROM users) THEN
    SELECT value::json INTO acct FROM oauth_secrets WHERE key = 'auth:account';
    IF acct IS NOT NULL THEN
      INSERT INTO users (id, name, email, password_hash, password_salt)
        VALUES (1, left(acct->>'name', 40), NULL, acct->>'hash', acct->>'salt');
      PERFORM setval(pg_get_serial_sequence('users', 'id'), 1, true);
      INSERT INTO sessions (token_hash, user_id, expires_at)
        SELECT e->>'h', 1, to_timestamp((e->>'exp')::double precision / 1000)
        FROM oauth_secrets s, json_array_elements(s.value::json) e
        WHERE s.key = 'auth:sessions'
        ON CONFLICT DO NOTHING;
    ELSE
      -- Data with nobody to give it to: stop (nothing is changed) rather than guess.
      legacy := false;
      FOREACH t IN ARRAY data_tables LOOP
        IF NOT legacy THEN EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO legacy; END IF;
      END LOOP;
      IF legacy THEN
        RAISE EXCEPTION 'This database has data but no login. Create a login with the previous version of PaisaTrack first, then start this version again.';
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM users WHERE id = 1) THEN
    DELETE FROM oauth_secrets WHERE key IN ('auth:account', 'auth:sessions');
    -- 2. Personal settings move from the app-wide table to the owner.
    INSERT INTO user_settings (user_id, key, value, updated_at)
      SELECT 1, key, value, updated_at FROM oauth_secrets
      WHERE key LIKE 'assistant:%' OR key LIKE 'holdings:%' OR key = 'liabilities:status'
      ON CONFLICT DO NOTHING;
    DELETE FROM oauth_secrets WHERE key LIKE 'assistant:%' OR key LIKE 'holdings:%' OR key = 'liabilities:status';
  END IF;

  -- 3. Every data table gets its owner; rows from before accounts belong to user 1.
  FOREACH t IN ARRAY data_tables LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = t AND column_name = 'user_id' AND is_nullable = 'NO') THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id)', t);
      EXECUTE format('UPDATE %I SET user_id = 1 WHERE user_id IS NULL', t);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN user_id SET NOT NULL', t);
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (user_id)', t || '_user_idx', t);
  END LOOP;
END $$;

-- Names are unique per user, not across everyone.
ALTER TABLE budget_categories DROP CONSTRAINT IF EXISTS budget_categories_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS budget_categories_user_name_key ON budget_categories (user_id, name);
ALTER TABLE budget_accounts DROP CONSTRAINT IF EXISTS budget_accounts_kind_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS budget_accounts_user_kind_name_key ON budget_accounts (user_id, kind, name);
ALTER TABLE reward_programs DROP CONSTRAINT IF EXISTS reward_programs_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS reward_programs_user_name_key ON reward_programs (user_id, name);

-- A row can only point at its own user's rows: a transaction at that user's category and line, a line at
-- that user's category, a points entry at that user's program. The database refuses anything else.
CREATE UNIQUE INDEX IF NOT EXISTS budget_categories_id_user_key ON budget_categories (id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS budget_items_id_user_key ON budget_items (id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS reward_programs_id_user_key ON reward_programs (id, user_id);
ALTER TABLE budget_items DROP CONSTRAINT IF EXISTS budget_items_category_user_fkey;
ALTER TABLE budget_items ADD CONSTRAINT budget_items_category_user_fkey
  FOREIGN KEY (category_id, user_id) REFERENCES budget_categories (id, user_id) ON DELETE CASCADE;
ALTER TABLE budget_transactions DROP CONSTRAINT IF EXISTS budget_transactions_category_user_fkey;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_category_user_fkey
  FOREIGN KEY (category_id, user_id) REFERENCES budget_categories (id, user_id) ON DELETE CASCADE;
ALTER TABLE budget_transactions DROP CONSTRAINT IF EXISTS budget_transactions_item_user_fkey;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_item_user_fkey
  FOREIGN KEY (item_id, user_id) REFERENCES budget_items (id, user_id) ON DELETE SET NULL (item_id);
ALTER TABLE reward_entries DROP CONSTRAINT IF EXISTS reward_entries_program_user_fkey;
ALTER TABLE reward_entries ADD CONSTRAINT reward_entries_program_user_fkey
  FOREIGN KEY (program_id, user_id) REFERENCES reward_programs (id, user_id) ON DELETE CASCADE;

-- Optional market price link for a hand-added investment: a Yahoo symbol ('stock', e.g. RELIANCE.NS) or an AMFI
-- scheme code ('mf'), with the last price fetched for it. Unlinked rows keep all four NULL and work as before.
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS price_kind TEXT CHECK (price_kind IN ('stock', 'mf'));
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS price_ref TEXT CHECK (price_ref IS NULL OR length(price_ref) BETWEEN 1 AND 40);
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS last_price NUMERIC;
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS prev_close NUMERIC;
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS price_at TIMESTAMPTZ;

-- Money moved between two of your own accounts (a card bill paid from savings, cash to a wallet). Both balances
-- move; it is not income or an expense, so budget totals leave it out. Accounts are named, like on transactions.
CREATE TABLE IF NOT EXISTS budget_transfers (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  txn_date   DATE NOT NULL,
  amount     NUMERIC NOT NULL CHECK (amount > 0),
  from_kind  TEXT NOT NULL CHECK (from_kind IN ('bank', 'credit_card', 'cash', 'wallet', 'other')),
  from_name  TEXT NOT NULL CHECK (length(from_name) BETWEEN 1 AND 120),
  to_kind    TEXT NOT NULL CHECK (to_kind IN ('bank', 'credit_card', 'cash', 'wallet', 'other')),
  to_name    TEXT NOT NULL CHECK (length(to_name) BETWEEN 1 AND 120),
  note       TEXT CHECK (length(note) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT (from_kind = to_kind AND from_name = to_name))
);
CREATE INDEX IF NOT EXISTS budget_transfers_user_date ON budget_transfers (user_id, txn_date);

-- Each person's own INDmoney sign-in (tokens, PKCE verifier, sign-in state), encrypted with TOKEN_ENCRYPTION_KEY.
-- The app's registration with INDmoney (indmoney.client) is shared and stays in oauth_secrets.
CREATE TABLE IF NOT EXISTS user_secrets (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
-- The INDmoney sign-in from when only the owner could connect becomes the owner's. Safe to run again.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = 1) THEN
    INSERT INTO user_secrets (user_id, key, value, updated_at)
      SELECT 1, key, value, updated_at FROM oauth_secrets
      WHERE key IN ('indmoney.tokens', 'indmoney.code_verifier', 'indmoney.state', 'indmoney.discovery')
      ON CONFLICT DO NOTHING;
    DELETE FROM oauth_secrets WHERE key IN ('indmoney.tokens', 'indmoney.code_verifier', 'indmoney.state', 'indmoney.discovery');
  END IF;
END $$;

-- Every request that failed with a 500 (an error the API didn't expect), for finding out what went wrong on a server
-- whose logs are hard to reach. The path is stored without its query string (an INDmoney sign-in code travels there),
-- bearer tokens and API keys are blanked out of the text, and rows older than 90 days are removed as new ones arrive.
CREATE TABLE IF NOT EXISTS application_error_log (
  id           BIGSERIAL PRIMARY KEY,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  method       TEXT NOT NULL,
  path         TEXT NOT NULL,
  status       INTEGER NOT NULL,
  error_code   TEXT,
  error_name   TEXT,
  message      TEXT NOT NULL,
  stack        TEXT,
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS application_error_log_occurred_at ON application_error_log (occurred_at);

-- Fixed deposit terms for a hand-added investment: when it was opened, when it matures and its interest rate (% a
-- year). All optional; the app works out the term, time left and the amount at maturity from them.
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS deposit_start DATE;
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS maturity_date DATE;
ALTER TABLE manual_investments ADD COLUMN IF NOT EXISTS interest_rate NUMERIC CHECK (interest_rate IS NULL OR (interest_rate > 0 AND interest_rate <= 30));

-- When each signed-in browser or phone last used the app. A session unused for an hour (SESSION_IDLE_MINUTES)
-- is signed out. Existing sessions count from when this column was added.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();
