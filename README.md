# PaisaTrack backend

The API behind PaisaTrack: a read-only INDmoney portfolio dashboard.

- Node.js 22, Express, TypeScript, the official MCP TypeScript SDK
- PostgreSQL for encrypted OAuth tokens, sync history, holdings snapshots, goals and manual investments
- Data source: INDmoney's official MCP server, `https://mcp.indmoney.com/mcp`

Access to INDmoney is read-only. There is no trade, order or transfer code, and only an allowlist of read-only portfolio tools is called. The only data the API writes is to its own tables (goals and manual investments).

## What the INDmoney MCP server provides

The integration is based on probes of the live server and on INDmoney's page (https://www.indmoney.com/mcp):

| Item | Finding |
|---|---|
| Transport | Streamable HTTP at `https://mcp.indmoney.com/mcp` (unauthenticated calls return 401) |
| Auth | OAuth 2.1 with PKCE (S256), dynamic client registration (`/register`), refresh tokens. You sign in with mobile, OTP and MPIN on INDmoney's page. |
| Scopes | `portfolio:read`, `market:read`. This app requests only `portfolio:read`. |
| Portfolio tools used | `networth_holdings` (rows with units, invested, current value, P&L, broker, asset class) and `networth_snapshot` (totals, allocation, liabilities) |
| Other tools | Market data (`get_indian_stocks_*`, `get_mf_*`, `get_us_stocks_details`), `user_watchlist`, SIP tools. The app lists them but does not call them. |
| Not provided | Portfolio history, tax reports, dedicated bank balances, external US brokerages. Invested amount can be "unknown" for some linked brokers. |

INDmoney does not publish response schemas. The facts below come from a live sync and are built into the adapter:

- **Holdings are per asset type.** `networth_holdings` requires `asset_type` (one of 16 codes such as `IND_STOCK`, `MF`, `US_STOCK`, `RE`). The backend calls it once for each asset type listed in `networth_snapshot.investments`.
- **Codes differ between tools.** The snapshot calls Indian stocks `STOCK`, while the holdings tool expects `IND_STOCK`. `GOLD`, `OTHERS`, `CASH_INVESTMENTS` and `STRUCTURED_BONDS` have no holdings code at all. Each of these is shown as one row named "… (total, no position detail)", taken from the snapshot's totals, so the dashboard's totals still match INDmoney's.
- **JSON comes inside a string**, e.g. `{"result": "{...}"}`. The adapter unwraps it.
- **Rows are read only from `holdings`.** Open orders and F&O legs in the `IND_STOCK` response are not counted. F&O legs are flagged in the sync warnings.
- **`invested_amount: 0` means unknown cost** for linked brokers. With a positive value, it is shown as *Unavailable* instead of counting the whole value as profit.
- **Invested equal to today's value at a linked broker also means unknown cost.** For holdings at external brokers (Upstox, HDFC Securities, …) INDmoney fills `invested_amount` with the current market value when the broker doesn't share cost data. An exact match is treated as *Unavailable* rather than ₹0 profit; holdings at INDmoney itself and non-broker assets (EPF, savings, …) are left as reported.
- **Rate limit:** 30 cost units per minute per tool, and each `networth_holdings` call costs 2. Calls run one at a time and retry after the server's `retry_after_seconds`. If an asset type still fails, its snapshot total is shown instead and a warning asks you to refresh again.
- **Cross-check:** after each sync, the summed current value is compared with INDmoney's `total_current_value`, and a warning appears if they differ by more than 1%.

The Data Connections page lists every discovered tool with its required arguments, plus a field-mapping report. Raw responses are stored in `raw_payloads`. To print a tool's response shape (keys and types only, no amounts):

```bash
cd backend && npx tsx scripts/probe.ts networth_holdings asset_type=MF
```

## Upstox (optional)

INDmoney gets no purchase cost for stocks held at Upstox. With an Upstox **analytics token**, the backend reads Upstox directly:

- **Endpoint:** only `GET https://api.upstox.com/v2/portfolio/long-term-holdings`. The token is read-only, and the client has no order, GTT or funds code.
- **Cost** = `average_price` × `quantity`. **Value** = `last_price` × `quantity`. **Day change** = (`last_price` − `close_price`) × `quantity`. Holdings with no quantity are skipped.
- **Merge:** on each refresh, Upstox holdings **replace** INDmoney's Upstox rows, so nothing is counted twice. If Upstox fails (revoked token, IP not whitelisted, network), INDmoney's Upstox rows stay and the sync warning says why.
- **Setup:**
  1. Upstox **Developer Apps → Analytics → Generate Token** (valid 1 year; one per account).
  2. Whitelist this machine's public **static IP** in the Upstox developer console. Portfolio calls with an analytics token are refused from any other IP.
  3. Add `UPSTOX_ANALYTICS_TOKEN=…` to `.env` and restart.
  4. On **Data Connections → Upstox**, click **Test Connection**, then **Refresh Data**.
- **IPv4 only:** `api.upstox.com` also has IPv6 addresses and Node prefers IPv6, which would come from a different, non-whitelisted address. Upstox requests always go over IPv4, so whitelist this machine's public **IPv4** address. Upstox reports an IP block as HTTP 401 with `UDAPI1221`; the app shows it as an IP problem, not a bad token.
- The token stays in `.env`. It is never returned by the API or logged; only its expiry date (read from the token) is shown.

## Assistant (optional)

A floating chat button on every page talks to Claude, which records transactions and answers budget
questions through a fixed set of tools (read the month's budget and transactions, add / edit / delete a
transaction, set an account balance, add a budget line). Every change it makes is listed in the chat with an
Undo button; deletes are confirmed in the chat first.

- Add your own Anthropic API key in **Settings** (stored write-only in this app's `oauth_secrets` table; the API
  only ever returns its last 4 characters). `ANTHROPIC_API_KEY` in `.env` works too; a key saved in Settings wins.
- Pick the model in Settings (Claude Opus 5.5 by default; Sonnet 5.5 and Haiku 5.5 cost less).
- "Notes for the assistant" in Settings (who people are, which payee goes where) is sent with every message.
- Nothing is sent to Anthropic until a key is set and you send a message; then the budget figures the tools read
  are part of the request. Usage is billed to your Anthropic account.

## Financial rules

- **Profit/Loss** = Current value − Invested, only when both are present.
- **Return %** = P/L ÷ Invested × 100, only when Invested > 0.
- **Portfolio totals:** Invested and P/L cover only holdings that have both values. The cards show coverage, for example "6 of 7 holdings report an invested amount".
- **Allocation** = asset-class current value ÷ total current value of INR holdings × 100.
- **Missing values** show as *Unavailable*, never as ₹0.
- **Currency:** Holdings in other currencies are listed but excluded from INR totals, because no exchange rate is available. Rows with no currency field are treated as `DEFAULT_CURRENCY` (INR), and this is flagged as a warning.
- **Duplicates:** Identical rows are dropped. Rows for the same instrument, broker and currency are merged as lots; if any lot is missing a value, the merged value is unknown.
- **Liabilities** (loans and credit card dues) are shown exactly as INDmoney reports them in `networth_snapshot.liabilities`, with a warning if the listed accounts don't add up to the reported total. A missing due date or loan type shows as unavailable.
- **Manual investments** (Investments page → *Add investment*) are for anything INDmoney doesn't track, such as an FD at another bank or physical gold. They're stored in Postgres and merged into holdings, totals, allocation and goals, and marked *Manual* everywhere. INDmoney's reported net worth doesn't include them, so the Net worth card shows how much it leaves out.
- **Goals** are set in this app and stored in Postgres, because INDmoney's MCP server has no goals tool. A goal's current amount is the summed current value of the INDmoney asset types and/or specific holdings you pick (for example one mutual fund). Each holding counts once, even if it matches both a chosen asset type and a tag. A tagged holding that disappears from a later sync counts as ₹0 and is flagged. The monthly amount needed is the remaining amount ÷ whole calendar months left, assuming no investment returns. If an asset type counts toward more than one goal, a warning says its full value counts in each.
- **Goal status:** each goal records its starting amount and date. *On track* means the current amount is at or above a straight line from that start to the target on the target date (with 0.5% of target as tolerance); otherwise it is *Behind*, with the shortfall shown. *Achieved* and *Past target date* take priority. Changing a goal's asset types restarts its pace from today.
- **Switching goals on/off:** each goal has an on/off switch. A goal switched off is *Paused*: it stays on the Goals page with its saved amount, but it leaves the Dashboard, has no pace or monthly target, and is skipped in overlap warnings.
- **Pay-off goals** clear loans and cards instead of building up assets. Link INDmoney debts (`indmoney:<kind>:<name>`) or manual ones (`manual:<id>`); the target is what they owe when the goal starts, and progress is that minus what they owe now (never below ₹0, and a debt that disappears counts as cleared). Linked Budget lines (usually under Debt Repayment) show the planned monthly payment against the monthly amount needed, and what was recorded this month.
- **Closing goals:** an *Achieved* goal can be closed. That freezes its final amount, takes it off the Dashboard and moves it to "Closed goals", where it can be reopened.
- **Day change** comes from INDmoney's `one_day_change` (INR) per holding. The summary sums it over the holdings that report it and gives the % against yesterday's value of those holdings (today's value − change). Asset-type total rows have no day change.
- **Absolute return** is P/L ÷ invested since purchase, not per year (INDmoney sends no buy dates). The summary also reports `financial` totals that leave out real estate and vehicles; the dashboard leads with that figure because a single property can dominate the all-assets return.
- **Manual liabilities** (Liabilities page → *Add liability*): loans, card dues or other debts INDmoney doesn't track. They're added to the Liabilities totals, the Loans / Credit cards tables (marked *Manual*) and the Dashboard liabilities figure. INDmoney's reported figures are left as they are.
- **Budget:** the plan comes from your budget spreadsheet (sheet *Monthly Budget*: an *INCOME* block whose rows each become an income category of their own, then numbered sections like *1. Savings & Investments* with a *Monthly* column; *Subtotal* rows are skipped and formula results are used). Re-importing matches categories and lines by name. In the categories the file names, lines no longer in it are removed and their transactions stay in the category; categories that aren't in the file (for example ones added in the app) are never removed. Spending is tracked as transactions against a category (and optionally a line); a category is over budget once its transactions pass its planned total. Each transaction can name the account it used. The accounts are your own list: it starts from INDmoney's bank accounts and cards, manual cards and Cash, and after that syncs never change it. Each account has a balance you type yourself (money in a bank or cash account, or what a card owes); INDmoney's figure for the same account is returned beside it as `reference` and never changes your balance. Transactions and accounts can be in dollars: a dollar transaction keeps its dollar amount and the rate used (`currency: 'USD', foreignAmount, fxRate`) and its `amount` is the rupee value, so totals stay in INR; a dollar account keeps its balance in dollars and returns `balanceInr` at today's rate. The rate comes from open.er-api.com (only the currency pair is requested), cached for 6 hours, with the last good rate kept if a refresh fails. INDmoney exposes balances and card dues but no transactions, so transactions are entered by hand; the app never infers spending from balance changes.
- **Rewards** (hotel, airline and card points) are tracked for their points, estimated ₹ value and expiry, with a history of what was earned and used. They are never counted in cash, net available or net worth, because their value depends on how they're redeemed.
- **Net worth** is shown only when INDmoney reports it in `networth_snapshot`. It is never calculated from investments alone.
- **Portfolio value over time:** INDmoney has no history tool, so the chart uses this app's own sync snapshots in Postgres, one point per day (the last sync of the day), for all assets or financial assets only (real estate and vehicles excluded), with 1M–Max ranges. While the server runs it refreshes automatically once the last successful sync is older than `AUTO_REFRESH_HOURS` (default 24; 0 turns it off), so there is a point every day.

## Setup

Requirements: Node.js 20+ (tested on 22.14) and PostgreSQL 14+ (tested on 16).

```bash
brew services start postgresql@16      # or: pg_ctl -D /opt/homebrew/var/postgresql@16 start
createdb finance_dashboard             # or restore paisatrack-data (see that repo)
npm install
cp .env.example .env
openssl rand -base64 32                # paste into TOKEN_ENCRYPTION_KEY in .env
```

If `pg_ctl` fails with "postmaster became multithreaded during startup", prefix it with `LC_ALL=en_US.UTF-8`.

## Run

```bash
npm run dev      # http://localhost:4000 (applies the DB schema on start)
```

Then start [paisatrack-frontend](https://github.com/harshithharsh/paisatrack-frontend), open http://localhost:5173 and go to **Data Connections**:

1. Click **Connect INDmoney**. Sign in on INDmoney's page and approve the consent screen. You are redirected back to the app.
2. Click **Test Connection** to list the server's tools.
3. Click **Refresh Data**. The backend calls the portfolio tools, normalises the results, stores a snapshot in Postgres, and the dashboard reloads.

**Mock mode (UI development only):** set `INDMONEY_MODE=mock` in `.env`. Every response then carries `dataSource: "mock"`, a banner on every page says the data is invented, and mock rows are stored apart from live data.

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | API and database status |
| GET | `/api/dashboard/summary` | Totals, coverage, reported net worth, sync notes |
| GET | `/api/portfolio/holdings` | Normalised holdings |
| GET | `/api/portfolio/allocation` | Allocation by asset class |
| GET | `/api/portfolio/liabilities` | Loans and credit card dues as reported in `networth_snapshot` |
| GET | `/api/portfolio/performance` | Local sync history (`available: false` until 2 syncs) |
| GET/POST | `/api/investments/manual` | List or add a manual investment `{ name, assetType, currentValue, investedAmount?, quantity? }` |
| PUT/DELETE | `/api/investments/manual/:id` | Update or delete a manual investment |
| GET/POST | `/api/liabilities/manual` | List or add a manual liability `{ name, kind: loan\|credit_card\|other, lender?, amount, dueDate? }` |
| PUT/DELETE | `/api/liabilities/manual/:id` | Update or delete a manual liability |
| GET | `/api/budget?month=YYYY-MM` | Budget plan with that month's transactions, totals per line and category, accounts, and savings-account change |
| GET | `/api/budget/fx` | Today's USD → INR rate `{ usdInr, asOf }` (cached for 6 hours) |
| POST | `/api/budget/accounts` | Add an account `{ kind: bank\|credit_card\|cash\|other, name, balance? }` (409 on a duplicate) |
| PUT/DELETE | `/api/budget/accounts/:id` | Update an account's name, type or your balance (a rename carries to its transactions), or remove it |
| POST | `/api/budget/transactions` | Record a transaction `{ date, amount, categoryId, itemId?, account?: { kind: bank\|credit_card\|cash\|other, name }, description? }` |
| PUT/DELETE | `/api/budget/transactions/:id` | Update or delete a transaction |
| POST | `/api/budget/categories` | Add a category `{ name, kind: income\|expense }` (409 on a duplicate name) |
| PUT/DELETE | `/api/budget/categories/:id` | Rename a category, or delete it with its lines and transactions |
| POST | `/api/budget/items` | Add a plan line `{ categoryId, name, planned, note? }` (409 on a duplicate name) |
| PUT/DELETE | `/api/budget/items/:id` | Update or delete a plan line |
| POST | `/api/budget/import` | Replace the plan from an .xlsx `{ file: base64 }` (up to 5 MB) |
| GET/POST | `/api/rewards` | List or add a reward program `{ name, points, value?, expiresOn? }` (409 on a duplicate name) |
| PUT/DELETE | `/api/rewards/:id` | Update a program (a change in points is logged as an adjustment) or remove it |
| POST | `/api/rewards/:id/entries` | Earn (+) or use (−) points `{ date, points, note?, expiresOn? }`; the ₹ value moves at the current value per point |
| GET | `/api/goals` | Your goals with progress from the latest sync, plus available asset types |
| POST | `/api/goals` | Create a saving goal `{ name, kind: 'save', targetAmount, targetDate, assetTypes, holdings: [{ key, name, assetType }] }`, or a pay-off goal `{ name, kind: 'payoff', targetDate, liabilities: [{ key, name, kind }], budgetItemIds? }` |
| PUT | `/api/goals/:id` | Update a goal |
| DELETE | `/api/goals/:id` | Delete a goal |
| POST | `/api/goals/:id/close` | Close an achieved goal (409 if not achieved) |
| POST | `/api/goals/:id/reopen` | Reopen a closed goal |
| PATCH | `/api/goals/:id/enabled` | Switch a goal on or off `{ enabled: boolean }` |
| GET | `/api/connections/indmoney` | Status, auth method, last/last-successful sync, discovered tools |
| POST | `/api/connections/indmoney/test` | Connect and list tools |
| POST | `/api/connections/indmoney/authorize` | Start OAuth; returns the INDmoney sign-in URL |
| GET | `/api/connections/indmoney/callback` | OAuth redirect target |
| POST | `/api/connections/indmoney/disconnect` | Delete the stored tokens |
| GET | `/api/connections/upstox` | Upstox status, token expiry, last fetch result |
| POST | `/api/connections/upstox/test` | Read Upstox holdings once to check the token and IP |
| POST | `/api/sync/refresh` | Run a sync (409 if one is already running) |

When there is no data yet, responses have `available: false` and a `reason`.

## Security

- OAuth tokens, the client registration and the PKCE verifier are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) before they are stored in Postgres.
- No token or secret is returned by any API route. Log metadata is redacted, and bearer tokens are stripped from error messages.
- The OAuth `state` parameter is checked on callback. CORS allows only `FRONTEND_URL`.
- The frontend has no secrets. It only talks to `/api`.
- `INDMONEY_ACCESS_TOKEN` is an optional alternative to OAuth if you already have a token.

## Tests

```bash
npm test
```

Vitest, 76 tests: calculations, zero-denominator and missing-value handling, normalisation (duplicates, lots, currency), encryption, log redaction, and the REST API with an in-memory repository. They also run the real MCP client against a local MCP test server that mimics INDmoney's contract (not INDmoney itself), covering per-asset-type calls, string-wrapped JSON, rate-limit retry, the read-only allowlist and 401 handling.

## Layout

```
src/
  config.ts            env validation
  db/                  schema.sql, pool + migrate
  repositories/        Postgres + in-memory repositories
  mcp/                 INDmoney MCP adapter, OAuth provider, mock source
  domain/              normalisation, financial calculations, goals, manual investments
  services/            sync orchestration, portfolio view (INDmoney + manual)
  routes/              REST endpoints
scripts/probe.ts       print an INDmoney tool's response shape (keys and types only)
test/                  Vitest suites
```

## Related repositories

| Repo | What's in it |
|---|---|
| [paisatrack-frontend](https://github.com/harshithharsh/paisatrack-frontend) | React web app |
| [paisatrack-backend](https://github.com/harshithharsh/paisatrack-backend) | API, INDmoney MCP adapter, PostgreSQL schema |
| [paisatrack-data](https://github.com/harshithharsh/paisatrack-data) | PostgreSQL data snapshot (private, personal financial data) |

To work on everything at once, clone the three side by side:

```bash
mkdir paisatrack && cd paisatrack
gh repo clone harshithharsh/paisatrack-frontend frontend
gh repo clone harshithharsh/paisatrack-backend backend
gh repo clone harshithharsh/paisatrack-data db
```

## Accounts

Each person has their own account and sees only their own data. Every data table has a `user_id`, and routes
reach data only through `repo.forUser(userId)`, which the login guard puts on the request.

- The first account (user 1) is the owner. Only the owner can use the INDmoney and Upstox connection, sync and
  refresh routes; everyone else gets `403 owner_only` there and enters investments and debts by hand.
- `POST /api/auth/signup` `{ name, email, password, inviteCode }` needs the code in `INVITE_CODE`. With
  `INVITE_CODE` unset, sign-up is closed.
- `POST /api/auth/login` `{ email, password }`, `POST /api/auth/logout`, `GET /api/auth/me`
  (`{ configured, authenticated, name, email, isOwner, signupOpen }`).
- An owner account created before accounts had emails logs in with the password alone until it has an email;
  set `OWNER_EMAIL` to give it one.
- The backend's own `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` are used for the owner only. Other users add their
  own key in Settings.
- `TEST_DATABASE_URL=postgres://localhost:5432/<a throwaway db with "test" in its name> npx vitest run` also runs
  the two-user isolation tests against PostgreSQL (the database is wiped first).
