# Strikedesk — Frontend Sync Notes

Product display name for users: **Strikedesk** (options trading desk). User-visible UI chrome
(document title / meta, nav / header / login splash, marketing copy) lives behind
`src/lib/branding.ts`. As of 2026-09-18 the rename also covers internal/technical identifiers
that used to read `schwab-0dte-*` — FE `package.json` name, `.cta.json` projectName, and every
zustand persist / localStorage key (`strikedesk-auth`, `strikedesk-settings`, `strikedesk-chart`,
`strikedesk-paper`, `strikedesk-live-markers`, plus a few UI-state keys). Renaming a persist key
resets that slice of state on next load — expected, one-time, and disclosed rather than silently
absorbed. As of 2026-09-23 the GitHub repo is **`JCWoodworker/strikedesk`** (formerly
`schwab-0dte-spy-trader`); preferred local Mac path is `/Users/jc/strikedesk` (James must `mv`
locally and reopen `strikedesk.code-workspace`).

The earlier working name "Schwab Swift" was dropped deliberately: putting a broker's trademark
in a third-party product name is a legal problem and the sort of thing a commercial API reviewer
rejects on sight.

Netlify host: `strikedesk.netlify.app`. Note there is **no `www.` variant** — Netlify subdomains
do not serve one, so `www.strikedesk.netlify.app` does not resolve and must not go in
`ALLOWED_ORIGINS`.

This file is the shared contract between this backend repo (`nestjs_mega_backend`) and the
separate frontend project — product name **Strikedesk**, GitHub repo **`JCWoodworker/strikedesk`**
(TanStack Start, **web**). There's no shared package/schema between the two repos, so **both
sides keep this file in sync manually** by copy-pasting sections back and forth as the contract
evolves. Check the Changelog at the bottom whenever a new copy comes in.

> ## ⚠️ Multi-tenant (2026-09-17, branch `feat/multi-tenant-schwab`)
>
> This backend now serves **one Schwab connection per app user** rather than one shared
> personal account. The changes that break prior assumptions in this document:
>
> - `schwab_tokens` is one row per user, keyed off the JWT `sub`. `/auth/connect` and
>   `/auth/status` require the bearer token and act on the caller's connection. Only
>   `/auth/callback` is public, and it recovers the user from the encrypted `state`.
> - **Socket payloads are room-scoped, not broadcast.** Every client used to receive
>   every user's `account-snapshot`, `order-update` and `bot-*` frames.
> - **Streamer sessions are per user and lazy** — started on a user's first socket,
>   stopped on their last, capped by `SCHWAB_MAX_STREAMER_SESSIONS` (default 10).
>   Overflow surfaces as `stream-status { connected: false, reason }`.
>   `subscribe-underlying` no longer affects other clients.
> - **`SCHWAB_ACCOUNT_HASH` is no longer read anywhere.** It is one deployment-wide
>   value, so under multi-tenant it would have pointed every user's orders at the
>   owner's brokerage account.
> - Bot state, settings and events are per user; `GET /bot/events` filters by user.
> - `SCHWAB_OWNER_USER_ID` identifies the single account the bot improvement loop trains
>   on. `ADMIN_BOOTSTRAP_EMAIL` promotes the one admin at boot, capped to one row by a
>   partial unique index.
>
> Sections below that still describe shared or broadcast behaviour are historical;
> section 4a in the frontend copy (`nestjs-notes.md`) has the current socket model.

Status: **Fully live end-to-end on preprod and prod as of 2026-09-02, including real-time
streaming.** A real Schwab account is connected on preprod; sign-in, CORS,
orders/accounts/positions endpoints, and the `/options` socket (`option-ticks`,
`underlying-price`, `ladder-recentered`, `account-snapshot`, `stream-status`) have all been
live-verified with real, continuously-updating market data. Four real backend bugs were found and
fixed along the way (see Changelog) — all frontend-reported/flagged, all now fixed and deployed to
preprod + prod, including two serious ones: a token-refresh race condition that was silently
killing the Schwab connection, and a malformed streamer request that was causing a rapid
connect→login→kicked crash loop (this is what caused the `stream-status` flapping / zero
ladder-recentered/option-ticks bug report below).

⚠️ **If you're pasting from an older frontend copy of this file that still shows open item 8
(streamer flapping / no ladder / stale `account-snapshot`) as unresolved: that's stale.** It was
root-caused and fixed the same day it was reported — see the "streaming crash-loop bug fix"
changelog entry below and the Status line above. Nothing outstanding on that front.

**New (2026-09-02): the chart backfill + live candle contract (frontend's section 9) is now
implemented** — `GET .../market-data/price-history`, `subscribe-option-chart`, and `chart-candle`
are all live on preprod + prod as of this update. See section 9 below for the full contract as
implemented, including the answer to the 9d open question.

**New (2026-09-02): the broker stop-loss / working-orders contract (frontend's section 10 ask,
chart drag-to-stop) is now implemented** — `fast-execute` accepts `STOP`/`STOP_LIMIT` +
`stopPrice` and returns `orderId`, `GET .../orders/working` lists resting orders, and
`DELETE .../orders/:orderId` cancels one (trail = cancel + re-place). The optional `order-update`
socket event also shipped. See section 10 below for the full contract as implemented.

🐛 **Bug fix (2026-09-03): blank options chain — two separate bugs, both now fixed.** Frontend
reported the options chain rendering completely empty during RTH right after the section 10 work
landed above. This turned out to be **two independent, unrelated bugs stacked on top of each
other**, both pre-existing and both now fixed and redeployed to preprod + prod:
1. A subscription-churn bug in the option ladder's re-centering logic (fixed first, confirmed zero
   `LEVELONE_OPTIONS` churn afterward) — see the Changelog and section 8b.
2. **The chain was still blank after that fix.** Root cause: `option-ticks` field mislabeling — an
   off-by-one in `LEVELONE_OPTIONS`'s field numbering vs. equities meant `bid`/`ask`/`last` were
   being read from field numbers that are essentially never populated, even though real ticks were
   flowing the entire time (confirmed via a direct socket probe: 769 ticks/25s with genuine bid/ask/
   last movement). **This is what was actually causing the all-`--` chain** — see the Changelog for
   the full root cause and **the breaking `option-ticks` contract change** in section 4 that fixes
   it (raw field numbers are gone; ticks are now pre-normalized to named fields server-side).

🔴 **BLOCKER fixed (2026-09-03): chunked `SUBS` was wiping most of the option ladder subscription
(frontend's open item 12 / section 11).** Frontend reproduced 3/3 that only 6 of 32 ladder symbols
ever received `option-ticks` — every near-the-money strike was permanently silent, so a hard
refresh rendered the *entire* option chain `--` with no REST fallback. Root cause matched the
frontend's own diagnosis: the ladder's `LEVELONE_OPTIONS` subscribe/recenter path issued growing
symbol sets as a single Schwab `SUBS` request, and Schwab's `SUBS` semantics (or an undocumented
size limit on a long `SUBS` request — either is consistent with the evidence) meant most of that
34-symbol batch never actually registered. **Fixed**: subscribe/recenter now sends small `ADD`
batches (never a bare multi-symbol `SUBS`) — see section 11 and the Changelog. Deployed to preprod
+ prod. **No frontend action needed** — same `option-ticks`/`ladder-recentered` contract, just
reliable now.

🐛 **Bug fix (2026-09-03): `chart-candle` OHLCV shifted by one field (frontend's open item 11 /
section 9c).** Same bug family as the option-tick mislabeling above, this time in `CHART_EQUITY`:
a raw frame captured live on preprod confirmed field `1` is `Sequence` (not `Open`), shifting
open/high/low/close/volume down by one and producing structurally impossible bars (`low > high`).
**Fixed** — see section 9c and the Changelog. Deployed to preprod + prod.

✅ **New (2026-09-03): `dayStartEquity` added to `account-snapshot` (frontend's open item 13 /
section 12)** and **✅ new option-chain quote snapshot endpoint,
`GET .../market-data/chain` (frontend's open item 14 / section 11b)** — both implemented per the
frontend's asks, see sections 12 and 11b.

✅ **New (2026-09-03): Daily P&L tracking + trade/transfer history (section 13) — live on
preprod + prod.** REST under `/api/v1/subapps/schwab/pnl/*`. Live-verified: `/pnl/summary`,
`/pnl/daily`, `/pnl/orders`, manual `TRANSFER_IN` create/delete (correctly moves
`netDeposits`/`allTimeTradingPnl`). **Frontend can start the history page now** — full contract +
suggested UI layout in section 13. **13b fixed:** daily `netTransfers` now includes MANUAL
transfers on the intended ET day. Note: Schwab `/transactions` sync still returns empty
(`/pnl/trades` may stay `[]`; prefer `/pnl/orders` FIFO fallback until app permission is confirmed).

---

## ✅ Resolved: this is a web app (TanStack Start), not Expo

No deep links — OAuth success uses `?returnTo=<url>` (section 2), landing on the frontend's own
`/schwab-connected` page. Env vars use Vite's `VITE_*` convention. Dev server port `3000`.
Production: `https://strikedesk.netlify.app`. Both origins are CORS-cleared on
preprod (and the Netlify origin on prod too) — see section 2b.

## 0. Backend's own JWT auth — CONFIRMED, live-tested

Separate from Schwab's OAuth (section 2) — this mega-backend's own auth system, required for
every `/orders/*` REST call and the `/options` socket handshake.

### `POST /api/v1/authentication/sign-in`

```ts
{
  email: string
  password: string    // class-validator IsStrongPassword: min 8 chars, ≥1 lower, ≥1 upper, ≥1 number, ≥1 symbol
  signUpOrIn: 'signin' // literal, required — enum is 'signup' | 'signin'
}
```

Response — **nested**, tokens are at `authData.tokens`, not top-level:

```ts
{
  authData: {
    userInfo: { firstName: string | null; lastName: string | null; imageUrl: string | null; role: string }
    tokens: { accessToken: string; refreshToken: string }
  }
  businesses?: unknown[] // OnlyBizLinks association artifact — ignore
}
```

### `POST /api/v1/authentication/sign-up`

```ts
{ email: string; password: string; signUpOrIn: 'signup' }
// response: { message: string } -- no tokens, sign in separately after
```

Returns `409 { message: "Conflict" }` if the email already exists on this backend (shared across
every subapp, not Schwab-specific — see the bug note below for what that can imply).

### `POST /api/v1/authentication/refresh-tokens`

```ts
{ refreshToken: string }
// response: same nested shape as sign-in
```

Old refresh token is invalidated server-side on use (rotation) — always store the new one.
It lasts 30 days, there is one per signed-in device, and a `401` here is the only reason to
sign the user out. See section 18a.

### Email allowlist + user lock (2026-09-04)

Nest auth is **fail-closed** to an allowlist (all frontends sharing this backend):

- Sign-up / sign-in / Google / refresh require the email on `auth_allowed_emails`.
- `users.is_locked` blocks auth even when allowlisted (generic `401`).
- Env `AUTH_BOOTSTRAP_ALLOWED_EMAILS` seeds the table **only when empty** (comma-separated).

Admin (`role: admin`):

```
GET/POST/DELETE /api/v1/authentication/allowed-emails[/:id]
PATCH /api/v1/users/:id/lock  { "locked": boolean }
GET /api/v1/users/all-users   // includes isLocked
```

### Test credentials (preprod)

```
email:    schwab-frontend-test@example.com
password: SchwabTest123!
```

Verified working end-to-end repeatedly throughout testing. Role `basic`, no elevated role needed
for any Schwab endpoint.

### Attaching the token

- Every `/orders/*` REST call: `Authorization: Bearer <accessToken>`.
- Socket.io handshake: `auth: { token: accessToken }` (query param / `Authorization` header also
  accepted as fallbacks). Sockets with no/invalid/expired token disconnect immediately.
- On REST 401 or socket `disconnect` reason `io server disconnect`: call `refresh-tokens` once,
  retry/reconnect with the new token, only surface an auth error if that fails too.
- `/auth/connect`, `/auth/callback`, `/auth/status` (section 2) remain public — no bearer token.

### ⚠️ Bug fixed 2026-09-02: `sign-in` 500'd instead of 401'ing for Google-only accounts

**Reported by frontend, root-caused and fixed by backend same day.** If a `Users` row was created
via this mega-backend's Google OAuth flow (a different code path than this Schwab-specific auth,
used by other subapps on this backend), it never gets a `password` set — that column is
nullable. `AuthenticationService.signIn` called `bcrypt.compare(password, user.password)`
unconditionally; `bcrypt.compare` throws on a `null` hash, which was uncaught and surfaced as a
raw `500` instead of a normal auth failure.

Confirmed via the preprod DB: the specific account the frontend hit
(`jfc3303@gmail.com`) has `password: NULL` and a `googleId` set. **Fixed**: `signIn` now checks
for a missing password first and throws a clean `401` (`"This account has no password set
(likely signed up via Google) — sign in with Google instead"`). Deployed to both preprod and
prod, live-verified on both, and confirmed no regression on normal sign-in. This was a
pre-existing bug in shared code, not something either side's contract work introduced — no
frontend changes needed.

---

## 1. Base URLs & mounting

- REST API prefix: `/api/v1`, `schwab` subapp mounted at `subapps/schwab`.
- Auth endpoints are NOT under the subapp prefix: `/api/v1/authentication/*`.
- Socket.io gateway, namespace `/options`, same host as the REST API.

```
# Preprod (default)
https://nestjs-mega-backend-preprod-420ae4c0c109.herokuapp.com
# Prod
https://nestjs-mega-backend-prod-893a099fba68.herokuapp.com
```

```
VITE_API_BASE_URL=https://nestjs-mega-backend-preprod-420ae4c0c109.herokuapp.com
VITE_SOCKET_URL=https://nestjs-mega-backend-preprod-420ae4c0c109.herokuapp.com
VITE_SOCKET_NAMESPACE=/options
VITE_UNDERLYING_SYMBOL=SPY
```

## 2. Schwab OAuth connect flow (per-user, server-driven)

> Heading corrected: `/auth/connect` and `/auth/status` are bearer-gated and per user.
> Only `/auth/callback` is public. See the multi-tenant banner at the top.

- `GET /auth/status` → `{ connected: boolean, expiresAt: string | null, accountHash: string | null, reauthBy: string | null, lastRefreshError: { at: string, message: string } | null }`.
  `reauthBy` and `lastRefreshError` were added 2026-12-23; see section 18b.
  `accountHash` now resolves the same way `GET /orders/accounts` does (dynamic lookup, cached) —
  **`GET /orders/accounts` is still the source of truth** if you need more than the first account,
  but `/auth/status.accountHash` is no longer stale/always-`null` (see Changelog, "auth/status
  accountHash + connection-death bug fix").
- ⚠️ **If you were relying on `connected: true` alone to mean "will actually work"**: as of the fix
  below, `connected` now reflects whether the backend still holds a live, refreshable Schwab
  session — it flips to `false` immediately if Schwab has revoked the token (previously it could
  say `true` for up to 7 days after the connection was actually dead server-side). If you ever see
  `connected: false` after previously connecting, the fix is the same as a first-time connect: hit
  `/auth/connect` again.
- **Web flow**: `GET /api/v1/subapps/schwab/auth/connect?returnTo=<url>`. `returnTo` must be an
  origin already in the CORS allowlist (2b) or gets a 401. Flow: open
  `/auth/connect?returnTo=${origin}/schwab-connected` in a new tab, land on the frontend's own
  page, poll `/auth/status` from Settings for the Connected badge.
- **Live-verified end to end**: a real Schwab account is connected on preprod as of 2026-09-02.

### 2b. CORS

Keyed off **this backend's own `ENVIRONMENT` var**, not the calling origin's shape:
`ENVIRONMENT=development` (backend run locally) reads `ALLOWED_ORIGINS_DEVELOPMENT`;
`ENVIRONMENT=preprod`/`prod` (both deployed Heroku apps) reads `ALLOWED_ORIGINS`. Since the
frontend always hits the deployed apps, only `ALLOWED_ORIGINS` matters here.

**Live-verified on both:**
- Preprod `ALLOWED_ORIGINS`: `http://localhost:3000` + `https://strikedesk.netlify.app`.
- Prod `ALLOWED_ORIGINS`: `https://strikedesk.netlify.app`.

## 3. Order execution + account endpoints (REST)

All require `Authorization: Bearer <accessToken>` (section 0).

### `POST /api/v1/subapps/schwab/orders/fast-execute`
```ts
{
  accountHash: string
  symbol: string // 21-char OSI
  instruction: 'BUY_TO_OPEN' | 'SELL_TO_CLOSE' | 'SELL_TO_OPEN' | 'BUY_TO_CLOSE'
  quantity: number
  orderType: 'LIMIT' | 'MARKET' | 'STOP' | 'STOP_LIMIT'
  price?: number       // required for LIMIT (limit price) and STOP_LIMIT (limit leg)
  stopPrice?: number   // required for STOP and STOP_LIMIT (trigger price)
  slippageTolerance?: number // LIMIT only; ignored for STOP/STOP_LIMIT
}
// response
{
  status: 'SUBMITTED'
  statusCode: number
  latencyMs: number
  orderLocation: string | null
  orderId: string | null // parsed from the Location header — see section 10a
}
```
> `STOP`/`STOP_LIMIT` + `stopPrice` are the broker-resting-stop extension asked for in section 10
> (chart drag-to-stop) — **implemented 2026-09-02**, see section 10 for the full contract
> including `GET .../orders/working` and cancel.

### `POST /api/v1/subapps/schwab/orders/flatten`
```ts
{ accountHash: string; symbol: string; quantity: number } // -> fast-execute response shape
```

### `POST /api/v1/subapps/schwab/orders/close`

Sells a long option in one call. Nest cancels the working stop on the contract, then sends the
sell, so the browser makes one request where it used to make two.

```ts
// request
{
  accountHash: string
  symbol: string
  quantity: number
  stopOrderId?: string          // the working stop, when the desk knows it
  orderType?: 'MARKET' | 'LIMIT' // default MARKET
  price?: number                // required for LIMIT
  slippageTolerance?: number
}
// response: fast-execute response plus
{ canceledOrderIds: string[] }
```

With no `stopOrderId`, Nest sends the sell straight away. When Schwab refuses that sell, Nest
looks for resting `SELL_TO_CLOSE` orders on the same contract, cancels them, and sends the sell
once more.

Every order response (`fast-execute`, `flatten`, `close`, each leg of `reverse`) also carries
`receivedAt` and `acceptedAt` (epoch ms on Nest). `latencyMs` stays Schwab's own round trip.

### `POST /api/v1/subapps/schwab/orders/reverse`
```ts
{ accountHash: string; closeSymbol: string; openSymbol: string; quantity: number }
// response: { status: 'REVERSED'; closed: <fast-execute response>; opened: <fast-execute response> }
```

### `GET /api/v1/subapps/schwab/orders/accounts`
```ts
Array<{ accountNumber: string; hashValue: string }>
```
Confirmed live: returns the real connected account's number + hash on preprod.

### `GET /api/v1/subapps/schwab/orders/positions?accountHash=<hash>`
```ts
Array<{ symbol: string; assetType: string; quantity: number; averagePrice: number; marketValue: number; dayProfitLoss: number }>
```
`dayProfitLoss` = unrealized on the lots still open. Prefers Schwab `longOpenProfitLoss` /
`shortOpenProfitLoss`, and `averagePrice` is backed out of `marketValue − that gain` so a
penny-rounded average cannot invent the result. Otherwise
`marketValue - averagePrice*quantity*multiplier` (×100 for options), using the tax-lot average
when Schwab sends it. Still **not** `currentDayProfitLoss`. `equity` and `dayStartEquity`
prefer liquidation value. See Changelog.
Confirmed live (returns `[]` for the connected test account — no open positions).

### Error response shape
```ts
{ statusCode: number; message: string | string[]; error: string }
```
`message` is a string for most errors, a string array for `class-validator` DTO failures.

### Rate limiting
`OrdersController`: 120 req/60s per IP (overrides this backend's global 10/60s default).

## 4. Real-time streaming (Socket.io namespace `/options`)

```ts
io(`${VITE_SOCKET_URL}${VITE_SOCKET_NAMESPACE}`, {
  transports: ['websocket'],
  auth: { token: accessToken },
})
```

### Server → client events
- **`underlying-price`** — `{ symbol: string, price: number, timestamp: number }`.
- **`option-ticks`** — batched array, ~50ms throttle. **⚠️ Breaking change from the previous copy of
  this file (2026-09-03) — see the "option-ticks field mislabeling" changelog entry for why.** The
  raw Schwab field-number object (`OptionTickRaw` below) is gone; the backend now normalizes every
  tick into named fields server-side, so there's no field-number table to cross-reference anymore:
  ```ts
  type OptionTick = {
    symbol: string // matches the OSI-format strings in ladder-recentered's `symbols` array
    bid?: number
    ask?: number
    last?: number
    bidSize?: number
    askSize?: number
    volume?: number
    openInterest?: number
    delta?: number
  }
  ```
  Schwab's delivery type for this stream is "Change" — **only fields that changed since the last
  tick for that symbol are present**, same as before. Merge each tick into per-symbol state by
  `symbol` rather than assuming every field is always populated; a field being `undefined` means
  "unchanged," not "zero." Live-verified against real preprod tick data 2026-09-03 (see changelog):
  769 ticks/25s on the current 0DTE SPY put/call ladder with sane bid/ask/last (e.g. `bid: 1.13,
  ask: 1.14, last: 1.14`) and a monotonically-increasing `volume`.
- **`ladder-recentered`** — `{ centerStrike: number, symbols: string[] }`. **Live-verified** with
  real ticking option symbols (see the streaming bug fix in the Changelog). Also now sent
  immediately on connect if the ladder is already established (see "late-joiner replay" below) —
  previously a client connecting after the ladder had already stabilized got nothing until the
  next actual re-center, which could be a long wait.
- **`stream-status`** — `{ connected: boolean, lastFrameAt: number | null, reason?: string }`. **Live-verified**:
  `connected: true`, stable, no flapping (see Changelog for the bug that used to cause constant
  `true`→`false` flapping). Also now sent immediately on connect (see "late-joiner replay" below).
  When `reason` contains `Reconnect Schwab`, the stored grant is dead: the desk must reconnect.
  Refresh and Resync do not fix it. The Connected badge is refetched from `/auth/status`.
- **`account-snapshot`** — every ~4s:
  ```ts
  {
    equity: number
    settledCash: number
    optionsBuyingPower: number
    dayStartEquity: number // new 2026-09-03 — see section 12
    positions: Array<{ symbol: string; assetType: string; quantity: number; averagePrice: number; marketValue: number; dayProfitLoss: number }> // open-lot unrealized; average backed out of long/short open P&L when present. equity and dayStartEquity are liquidation value.
    asOf: number
  }
  ```
  **Live-verified** — see section 6 for the real observed payload and a bug that was blocking
  this entirely until fixed. `dayStartEquity` is new (2026-09-03, frontend's open item 13) — see
  section 12 for the full writeup and where it's sourced from on Schwab's side.
- **`order-update`** (new, 2026-09-02 — section 10d) — broadcast whenever a resting order's
  status/fill changes, so the chart can flip entry→closed and clear stop lines without polling
  `GET .../orders/working` itself:
  ```ts
  {
    accountHash: string
    orderId: string
    symbol: string
    status: string // WORKING | FILLED | CANCELED | REJECTED | ...
    orderType?: string | null
    stopPrice?: number | null
    price?: number | null
    filledQuantity?: number
    averageFillPrice?: number | null // quantity-weighted across execution legs; null until any fill
    asOf: number // epoch ms
  }
  ```
  Backend polls Schwab's orders endpoint on the same ~3s cadence as `account-snapshot` and only
  emits when something the frontend cares about actually changed (status/fill/price/stopPrice) —
  not on every poll tick. Not yet live-tested against a real order (needs a real STOP placed
  during RTH) — see section 10 for the full writeup and open acceptance checks.
- **Late-joiner replay (new, 2026-09-02)**: `stream-status` and (if already established)
  `ladder-recentered` are now sent directly to a socket immediately on successful connection,
  reflecting current state rather than waiting for the next change. Relevant any time a client
  connects/reconnects after the streamer has already stabilized (page refresh, network blip, tab
  reopen, etc.) — you should now always get both without needing to wait or re-trigger
  `subscribe-underlying`.

### Client → server events
- **`subscribe-underlying`** — `{ symbol: 'SPY' | 'QQQ' | 'IWM' | 'SPX' | 'SPXW' }`. Shared
  backend-wide streamer (last request wins for all clients). Supports acks:
  `emit('subscribe-underlying', { symbol, force?, strikeCount? }, callback)` →
  `{ status: 'ok' | 'error', symbol: string, message?: string }`.
  `force: true` resubscribes even when that symbol is already current (chart Resync).
  While bot `mode` is `BOT`, the session is locked to `SPY`: any other symbol,
  including `force: true` from the desk, returns `status: 'error'` and a message
  that the underlying is for manual trading only. The bot pins SPY itself and
  clears the lock when mode returns to `MANUAL`.
  - **SPX/SPXW caveat (still unverified)**: underlying price feed reuses the equity-quote
    streamer service, unverified for an index. Ack includes a `message` flagging this.

## 5. OSI option symbol format
21 chars: root (6, space-padded) + `YYMMDD` + `C`/`P` + strike×1000 (zero-padded 8 digits).
Backend reference: `src/subapps/schwab/streaming/osi-symbol.util.ts`.

## 6. Pre-flight affordability check
```
tradeCost = q * p * 100
affordable = tradeCost <= B && (E >= 2000 || tradeCost <= C)
```
Sourced from `account-snapshot`.

**Confirmed against a live Schwab account** (connected on preprod 2026-09-02):
```json
{ "equity": 4.99, "settledCash": 4.99, "optionsBuyingPower": 4.99, "positions": [], "asOf": 1788362140783 }
```
Low-balance account, no open positions, so the three identical balance values aren't fully
conclusive proof each maps to a genuinely distinct Schwab field — worth a second look with a
less trivial balance, but the pipeline is confirmed working end-to-end. This required fixing a
real bug first: `AccountSnapshotService` was reading an unset `SCHWAB_ACCOUNT_HASH` config value
instead of resolving the hash dynamically (same lookup `GET /orders/accounts` uses), so
`account-snapshot` was silently never broadcasting (`Invalid account number` in logs, ~every 4s).
Fixed to resolve + cache the real hash; re-verified live afterward.

~~**Still open**: streamer **tick** field-map indices~~ — **resolved 2026-09-03**. There was a
real off-by-one bug (see the "option-ticks field mislabeling" changelog entry); backend now emits
named fields and there's no index table left on either side.

## 9. Chart backfill + live candle streaming — **implemented 2026-09-02**

Implements the frontend's section 9 ask (chart backfill REST + live `chart-candle` streaming) in
full — 9a through 9c below, live on preprod + prod. Section 9's original priority note said this
was P1/parallelizable and OK to build without waiting on item 8 (streamer flapping) — moot now
since item 8 was already fixed same-day it was reported.

### 9a. `GET /api/v1/subapps/schwab/market-data/price-history`

Implemented exactly as specced: thin authenticated proxy to Schwab's
`GET /marketdata/v1/pricehistory`, pass-through query params
(`symbol`, `periodType`, `period`, `frequencyType`, `frequency`, `startDate`, `endDate`), requires
`Authorization: Bearer <accessToken>` (same guard as `/orders/*`), and a normalized response —
**not** Schwab's raw envelope:

```ts
{
  symbol: string
  candles: Array<{ datetime: number; open: number; high: number; low: number; close: number; volume: number }>
}
```

Errors use the same shape as section 3 (`{ statusCode, message, error }`). Rate limit override:
60 req/60s per IP (global default is 10/60s — a trader flipping timeframes can easily exceed
that).

**Live-verified 2026-09-02** with a direct authenticated `curl` against preprod:
`?symbol=SPY&periodType=day&period=1&frequencyType=minute&frequency=1` → `200` with **726**
one-minute SPY candles, correct normalized shape (`datetime`/`open`/`high`/`low`/`close`/`volume`),
first candle `datetime: 1788260400000` (today's session open) through the last available minute.
9a is confirmed fully working end-to-end.

### 9b. `subscribe-option-chart` (client → server) + piggybacked `CHART_EQUITY`

Implemented as specced on the `/options` namespace:

```ts
emit('subscribe-option-chart', { symbol: string | null }, (ack) => ...)
// ack: { status: 'ok' | 'error', symbol: string, message?: string }
```

Shared backend-wide subscription (last request wins, mirrors `subscribe-underlying`). `symbol:
null` unsubscribes without touching the underlying's own chart stream — ack's `symbol` comes back
as `''` in that case. Independent of `subscribe-underlying`/underlying switches: the tracked
option chart symbol is not cleared when the underlying changes.

**`CHART_EQUITY` piggyback**: implemented as specced — whenever the backend starts (or swaps) the
`LEVELONE_EQUITIES` quote subscription for the current underlying (on initial connect and on
every `subscribe-underlying` switch), it now also starts/swaps a Schwab `CHART_EQUITY`
subscription for that same symbol. No separate client event needed, exactly as asked.

One implementation detail worth knowing: if the backend's socket to Schwab has to reconnect (rare
now that item 8 is fixed, but still possible on a network blip or dyno restart), both the
underlying's `CHART_EQUITY` subscription *and* any active tracked-option `CHART_OPTIONS`
subscription are automatically re-armed on the new login — you should not need to re-emit
`subscribe-option-chart` after a transient backend-side reconnect. (This does not cover the
frontend's own socket reconnecting — if your socket itself drops and reconnects, re-emit
`subscribe-option-chart` for whatever symbol you're tracking, same as you'd re-emit
`subscribe-underlying`.)

⚠️ **Live-tested 2026-09-02, after-hours (~7:42pm ET) — one real finding**: `CHART_EQUITY/SUBS`
for `SPY` was accepted by Schwab with no error. But `CHART_OPTIONS/SUBS` for a live 0DTE OSI
symbol came back with **`{"code":11,"msg":"Service not available or temporary down."}`** — logged
cleanly, no socket disconnect/crash-loop (confirmed the connection stayed healthy afterward,
unlike the old "Bad command formatting" bug). Given today's already-confirmed finding that 0DTE
**options** have no after-hours session at all (see the "after-hours behavior" changelog entry),
this is most likely Schwab's `CHART_OPTIONS` service simply refusing subscriptions outside RTH for
options specifically — but that's a guess, not confirmed, since it could also be a capability this
dev account/tier doesn't have. **Needs a retest during regular market hours (9:30am–4pm ET)**
before treating this as either "expected after-hours behavior, ignore" or "real bug, dig further."
Ack still returns `{ status: 'ok' }` on our side regardless (Schwab accepts the SUBS request frame
itself; the error is Schwab declining to actually stream anything back) — so the frontend won't
see an error from the ack, only silence where a `chart-candle` should be. Will update this section
after the next market open.

### 9c. `chart-candle` (server → client) — delivery ✅ confirmed RTH, field-shift bug ✅ fixed

```ts
{
  symbol: string
  assetType: 'EQUITY' | 'OPTION'
  open: number
  high: number
  low: number
  close: number
  volume: number
  chartTime: number // epoch ms
}
```

Emitted directly (not batched/throttled like `option-ticks` — 1-minute candles are low-frequency
enough not to need it) as soon as a `CHART_EQUITY`/`CHART_OPTIONS` frame arrives from Schwab.

🐛 **Bug fixed 2026-09-03: `CHART_EQUITY` was mapped off by one field, matching the frontend's
report** (same bug family as the `option-tick` mislabeling in section 4/Changelog). The field map
this backend had - `0`=key, `1`=open, `2`=high, `3`=low, `4`=close, `5`=volume, `6`=sequence -
turned out to be wrong despite matching a third-party mirror of Schwab's docs. A raw frame
captured live on preprod during RTH settled it:
```json
{"1":311,"2":772.625,"3":772.67,"4":772.41,"5":772.438321,"6":71229,"7":1788451860000,"8":20699,"key":"SPY"}
```
Field `1` (311) is far too small to be a SPY price and matches a monotonic per-session minute
counter (Sequence, not Open); treating `2..5` as open/high/low/close and `6` as volume instead
produces a fully self-consistent bar (`low <= open/close <= high`, volume a plausible 1-minute
share count) - exactly the "map fields 2-6" fix the frontend suggested.

**Fixed field map** (`chart-fields.ts`):
- `CHART_EQUITY`: `0`=key, `1`=sequence, `2`=open, `3`=high, `4`=low, `5`=close, `6`=volume,
  `7`=chartTime, `8`=chartDay.
- `CHART_OPTIONS`: **unchanged**, `0`=key, `1`=chartTime, `2`=open, `3`=high, `4`=low, `5`=close,
  `6`=volume - this one already put `open` at field `2` (not `1`), so it doesn't appear to carry
  the same off-by-one. Structurally consistent, but **not yet independently confirmed against a
  live raw `CHART_OPTIONS` frame** (no option-chart subscriber was active during the investigation
  that caught the `CHART_EQUITY` bug) - flagging as believed-correct rather than verified.

Also added a **runtime `low <= high` sanity guard** (`isSaneCandle` in the new
`chart-candle.mapper.ts`, unit-tested) that drops and logs a warning for any bar that's still
structurally impossible after mapping, rather than emitting it - a safety net against this exact
class of bug shipping silently again, independent of the frontend's own client-side guard.
Deployed to preprod + prod. **No frontend action needed** for the fix itself - same
`ChartCandlePayload` shape, just correct now. The frontend's client-side `isSaneCandle` guard
(`src/lib/candles.ts`) is safe to keep as defense-in-depth; it should simply stop triggering.

### 9d. Open question — answered (partially)

*"Does Schwab's `/pricehistory` reliably return same-day minute candles for a freshly-listed 0DTE
option contract from market open?"* — **not yet answered**, needs a live check during market
hours against a real freshly-listed 0DTE contract, which hasn't happened yet since 9a just landed
after close. Flagging back as still open rather than guessing — will confirm at the next market
open and update this section. If it turns out Schwab doesn't have same-day intraday history for a
same-day-listed contract (plausible — the contract didn't exist yet at Schwab's data-vendor level
until today), the practical workaround is simple: an OSI symbol representing a contract that
didn't exist before today has no "before" to backfill anyway, so the frontend chart for a newly
armed 0DTE contract should just start empty and fill in live via `chart-candle` rather than
expecting backfill to produce anything — worth building for that as the safe default regardless
of how the live check turns out.

### 9e. Acceptance checks — status

Updated 2026-09-03 after an RTH retest (superseding the after-hours-only results from 2026-09-02):
1. `price-history` 200 + non-empty candles during RTH — **✅ live-verified** (see 9a, 726 candles).
2. `chart-candle` (`EQUITY`) arriving within ~2min of a new bar after `subscribe-underlying` —
   **✅ live-verified RTH 2026-09-03** - candles arrive ~1/min. Field values were shifted by one
   (see the bug fix above) but delivery itself was confirmed working; both delivery and field
   correctness are now confirmed.
3. `chart-candle` (`OPTION`) arriving after `subscribe-option-chart` — **still open**. The
   after-hours `code: 11` rejection from 2026-09-02 was not re-observed as an error during the RTH
   session, but no option candle was captured in the investigation window either (no live
   subscriber was actively watching for one at the time) - needs a dedicated RTH retest with a
   liquid 0DTE contract to confirm both delivery and the `CHART_OPTIONS` field map.
4. `subscribe-option-chart({ symbol: null })` stops option candles without killing the equity
   stream — implemented per 9b (independent SUBS/UNSUBS calls per symbol); still unconfirmed end
   to end pending check 3.

**Equity chart-candle (checks 1-2) is now fully closed out. Option chart-candle (checks 3-4)
still needs an RTH retest** - lower priority than the items above since it wasn't part of the
frontend's latest priority list, but flagging so it doesn't get lost.

## 8b. ~~Bug~~ RESOLVED: option ladder thrashing (`LEVELONE_OPTIONS` churn, blank chain) — 2026-09-03

Distinct from the item 8 streamer crash-loop above (that one killed the whole socket; this one
left the socket healthy but the option ladder subscription unstable). Frontend reported the
options chain rendering completely blank during RTH. Root cause: `recenterLadder()` rebuilt the
entire 16-strike `LEVELONE_OPTIONS` window any time the nearest whole-dollar strike changed by
even $1, with zero hysteresis. Spot price hovering right at a strike boundary (e.g. SPY bouncing
$565.99 ↔ $566.01) flips the rounded "nearest strike" back and forth on every tick, so the
backend was issuing a full `UNSUBS`/`SUBS` cycle for the shifting edge strikes every 1–8 seconds —
confirmed live via preprod logs, ~300 churn events across a 13-minute window right after market
open. The at-the-money symbols the frontend cares about most were being torn down and
re-subscribed before Schwab ever got a chance to stream a quote for them, which is what made the
chain render blank (not a frontend rendering bug, and not a connection/auth problem — `stream-
status` stayed `connected: true` the whole time).

**Fixed**: added real hysteresis — the ladder now only rebuilds once the nearest strike has
drifted **3 strike increments** away from the current center (or on an actual day rollover), not
on every single-increment change. Extracted into a small pure/unit-tested helper
(`shouldRecenterLadder` in `ladder-recenter.util.ts`) rather than inline math, specifically so this
class of bug is covered by tests going forward. Deployed to preprod + prod. **Live-verified**:
zero `LEVELONE_OPTIONS` churn events in a 2.5-minute post-deploy log window that previously showed
dozens of events in a comparable span. **No frontend action needed** — this was entirely a
backend streamer bug; the chain should populate normally now. Worth a fresh live sanity check on
your end now that it's redeployed, but nothing to change client-side.

## 10. Broker stop-loss + working orders (chart drag-to-stop) — **implemented 2026-09-02**

Implements the frontend's section 10 ask in full: `fast-execute` extended with `STOP`/
`STOP_LIMIT` (10a), `GET .../orders/working` (10b), cancel via `DELETE .../orders/:orderId`
(10c — cancel+re-place chosen over a separate replace endpoint, per the doc's own "cancel+re-place
is enough for v1"), and the optional `order-update` socket event (10d, see section 4). Paper
trading stays entirely frontend-side, as scoped (10e) — no backend surface for it.

### 10a. `fast-execute` — additive `STOP`/`STOP_LIMIT`

Chosen path: **extended the existing `fast-execute`** rather than a new `/orders/stop` endpoint,
per the doc's stated preference. `LIMIT`/`MARKET` behavior is unchanged (verified via existing
`marketable-limit.util` tests, which only special-case `LIMIT`). See the request/response shape
under section 3 above — `stopPrice` maps straight through to Schwab's own `stopPrice` field,
`price` on a `STOP_LIMIT` maps to Schwab's limit leg untouched (no marketable-limit walk applied —
that's only meaningful for a plain `LIMIT` order chasing a fill right now).

**Validation implemented exactly as asked** (`FastOrderDto`):
- `STOP`/`STOP_LIMIT` without `stopPrice` → `400` (`class-validator`, same error shape as section 3).
- `STOP_LIMIT` without `price` → `400`.
- `LIMIT` still requires `price`; `MARKET` requires neither. `stopPrice` is simply ignored
  (no validation error) if sent on a `LIMIT`/`MARKET` order.
- `orderId` is now returned on every `fast-execute`/`flatten`/`reverse` response, parsed from
  Schwab's `Location` response header (`.../orders/{orderId}`) — `null` if Schwab didn't return one.

Session/duration: same as every other order type — Schwab `session: 'NORMAL'`,
`duration: 'DAY'`. Nothing 0DTE-specific needed there.

### 10b. `GET /api/v1/subapps/schwab/orders/working?accountHash=<hash>`

```ts
Array<{
  orderId: string
  symbol: string
  instruction: string
  quantity: number
  filledQuantity: number
  orderType: string // 'STOP' | 'STOP_LIMIT' | 'LIMIT' | 'MARKET' | ...
  status: string // WORKING | QUEUED | PENDING_ACTIVATION | ACCEPTED (whatever Schwab's still-open statuses are)
  price: number | null
  stopPrice: number | null
  enteredTime: string | null
}>
```

Implemented as a thin proxy to Schwab's `GET .../accounts/{accountHash}/orders`, windowed to
local midnight→now (Schwab requires an explicit `fromEnteredTime`/`toEnteredTime` on this
endpoint — a full day easily covers any 0DTE order), then filtered client-side to just the
still-resting statuses (Schwab's `status` filter only accepts one value at a time, so "working"
is computed here rather than asked of Schwab directly). Same auth/rate-limit guard as the rest of
`/orders/*` (section 3).

### 10c. Cancel — `DELETE /api/v1/subapps/schwab/orders/:orderId?accountHash=<hash>`

```ts
// -> { status: 'CANCELED'; statusCode: number }
```

Thin proxy to Schwab's `DELETE .../accounts/{accountHash}/orders/{orderId}`. **No separate
replace/PUT endpoint** — trailing a stop is cancel this endpoint, then `fast-execute` again with
the new `stopPrice`, exactly the "cancel+re-place is enough for v1" option the doc offered.
`orderId` for the cancel call should come from the `orderId` on the original `fast-execute`
response (10a) when available, falling back to a `GET .../orders/working` lookup otherwise.

### 10d. `order-update` socket event — implemented (optional ask, shipped anyway)

See section 4 for the full payload shape. Backend-wide poll (not per-socket), same pattern as
`account-snapshot`, diffing against the previous poll so it only broadcasts on an actual change
(new order, status change, fill, or stop/limit price change) rather than every poll tick.
`averageFillPrice` is a quantity-weighted average across Schwab's `orderActivityCollection`
execution legs, so it's accurate through partial fills too — `null` until the first fill.
`statusDescription` (added 2026-09-09) carries Schwab's human-readable reason on
`REJECTED`/`CANCELED` — same field on `GET .../orders/working` and `GET /pnl/orders`, see
Changelog.

Since 2026-12-22 a just-placed order is also followed on its own: Nest reads that one order
every 300 ms for three seconds, then once a second up to ten seconds, and emits `order-update`
on each change. On a fill it pushes `account-snapshot` immediately and again 800 ms later.
Resting stops are left to the regular poll.

### 10f. Acceptance checks — status

1. `fast-execute` with `orderType: 'STOP'`, `SELL_TO_CLOSE`, `stopPrice` → 2xx, order appears in
   `GET .../orders/working` as `WORKING` (or equivalent pre-trigger status) — **implemented, not
   yet live-tested against a real Schwab order** (needs RTH + an open option position to place a
   real protective stop against; unit tests cover the DTO validation and payload-building logic,
   see `fast-order.dto.spec.ts` / `working-order.mapper.spec.ts`).
2. Premium trades through `stopPrice` → position flattens, `account-snapshot` reflects flat, and
   `order-update` fires `FILLED` — **not yet live-tested**, same reason as (1).
3. Cancel working stop → gone from `GET .../orders/working`, position still open — **implemented,
   not yet live-tested**.
4. Trail (cancel old + place new) → only one working `STOP` for that symbol — **implemented as
   cancel+re-place per 10c**; frontend is responsible for the cancel-then-place sequencing itself
   (no atomic replace on this side), not yet live-tested end-to-end.
5. Existing `MARKET`/`LIMIT` `fast-execute` + `flatten` unchanged — **✅ verified**: full test
   suite (including pre-existing `marketable-limit.util.spec.ts`) passes unmodified, and the new
   `orderType`-conditional payload branches leave the `LIMIT`/`MARKET` code paths untouched.

**Bottom line: section 10 is code-complete and deployed, mirroring section 9's rollout pattern —
all five acceptance checks need a live RTH retest against a real resting order before this is
fully closed out**, same caveat as section 9's live-candle checks.

## 11. ✅ Fixed: chunked `SUBS` wiping most of the option ladder subscription

Frontend reproduced 3/3 during RTH that only 6 of the 32 `LEVELONE_OPTIONS` ladder symbols ever
received `option-ticks` — the 26 silent ones were every near-the-money strike, i.e. the only ones
anyone actually trades, while the trailing 6 (furthest OTM, a contiguous slice) ticked normally.
No subscription churn to explain it (one stable ladder, one recenter event for the whole window).
Cross-checked against Schwab's own `price-history` for one of the silent symbols — it had traded
~4k times in a single minute while delivering zero ticks — ruling out thin market activity as an
explanation. **Escalated to a blocker**: since the ladder paints purely from `option-ticks`, a
hard refresh throws away the cached values and the silent symbols never send a replacement, so the
*entire visible chain* renders `--` and the app can't be traded from after a reload, with no REST
fallback available at the time (see section 11b for the fix to that gap too).

**Root cause matched the frontend's own diagnosis**: subscribing/growing the ladder issued a
single Schwab `SUBS` request listing every new symbol's key in one comma-separated string.
Schwab's Streamer Guide is explicit that `SUBS` **replaces** the entire subscription set for a
service, while `ADD` appends without wiping (and is documented as fine to use even for the very
first subscription). Whether the precise failure mode was `SUBS`'s replace semantics interacting
with something else, or an undocumented limit on a long single request's `keys` string, the fix is
the same either way and removes the ambiguity entirely.

**Fixed**: `SchwabStreamerService` no longer sends a bare multi-symbol `SUBS` to grow the ladder.
Both the initial subscribe and every recenter now split the symbol list into small chunks (8 per
request, `OPTIONS_SUBSCRIBE_CHUNK_SIZE` in `ladder-recenter.util.ts`) and send each chunk as its
own `ADD` request; removals are similarly chunked `UNSUBS` calls. Applied consistently to
`recenterLadder()` and to the full-ladder teardown on `switchUnderlying()`. New unit tests
(`chunkArray` in `ladder-recenter.util.spec.ts`) cover the chunking boundaries (exact multiples,
remainders, empty input). Deployed to preprod + prod. **No frontend action needed** — same
`option-ticks`/`ladder-recentered` contract as before, just reliably covering the full ladder now.
Would appreciate a rerun of `scripts/tick-coverage.mjs` to confirm distinct-symbols-ticked now
equals ladder size during RTH.

### 11b. ✅ Implemented: option-chain quote snapshot endpoint

```
GET /api/v1/subapps/schwab/market-data/chain?symbol=SPY&strikeCount=16&symbols=<comma-separated OSI list>
```

Requires the same `Authorization: Bearer <accessToken>` as the rest of `/orders/*`/`market-data/*`.
`symbol` is required (underlying ticker); `strikeCount` is optional (defaults to 16, matching the
ladder's own window size); `symbols` is optional — pass the exact array from `ladder-recentered` to
filter the response down to just that ladder rather than everything Schwab returns.

```ts
Array<{
  symbol: string        // OSI, same padding as ladder-recentered
  bid: number | null
  ask: number | null
  last: number | null
  bidSize: number | null
  askSize: number | null
  volume: number | null
  delta: number | null
}>
```

Thin proxy to Schwab's `GET /marketdata/v1/chains`. **Default (no `expiration`):** today's
0DTE only (`fromDate`/`toDate` = America/New_York today) — same as the streamer ladder.
**With `expiration=YYYY-MM-DD`:** that day's ATM window only (§11c). Short Nest cache (~750ms)
coalesces 1–2s FE polls. Flattens Schwab's `callExpDateMap`/`putExpDateMap` into one array
(`mapOptionChainResponse`). Missing/non-numeric fields come back as `null`.

Optional query: `expiration=YYYY-MM-DD` (America/New_York). Past / not-in-nearest-10 → **400**.
If `symbols` is also sent, every OSI's YYMMDD must match `expiration` or **400**.

### 11c. ✅ Implemented: Multi-expiration chains (manual desk) — 2026-09-04

**Status: Nest shipped** (`GET /expirations` + `chain?expiration=`). FE accordion (Phase 2)
unblocked on preprod once verified.

```
GET /api/v1/subapps/schwab/market-data/expirations?symbol=SPY
```

```ts
{
  symbol: string
  expirations: string[]  // YYYY-MM-DD, ascending, nearest first, ≤10
  asOf: number           // epoch ms
}
```

```
GET /api/v1/subapps/schwab/market-data/chain?symbol=SPY&expiration=YYYY-MM-DD&strikeCount=16
```

- Omit `expiration` → today's 0DTE (unchanged §11b).
- Socket ladder (`subscribe-underlying` / `ladder-recentered` / `option-ticks`) stays **0DTE only**.
- Non-0DTE panes: REST poll every 1–2s; Nest caches/coalesces.
- **Bot (§14) stays 0DTE-only** — multi-exp is manual arm/submit only.
- Symbols: `SPY` \| `QQQ` \| `IWM` \| `SPX` \| `SPXW` (`SPX` → Schwab `SPXW` option root).

Full paste-ready prompt (frontend repo, archived): `.cursor/archive/handoffs/MULTI_EXP_CHAIN_BACKEND_PROMPT.md`.

## 12. ✅ Implemented: `dayStartEquity` on `account-snapshot`

Frontend's Day P&L was reading `$0.00` on a profitable day because `positions[].dayProfitLoss`
only covers currently-open positions — closing a winning trade removes it from the array and
takes its P&L with it. Schwab's account response already carries `initialBalances` (distinct from
`currentBalances`, which the existing `equity` field reads) — the start-of-day account value.

**Implemented**: `account-snapshot` (section 4) now includes `dayStartEquity: number`, read from
`initialBalances.liquidationValue`, falling back to `initialBalances.accountValue` if the former
is absent (cash accounts may not have a `liquidationValue`), defaulting to `0` only if
`initialBalances` itself is missing entirely. Frontend can now compute
`dayPnl = equity - dayStartEquity`, which covers realized *and* unrealized P&L and survives page
reloads, without needing the client-side baseline-capture/manual-override workaround. New unit
tests (`account-data.mapper.spec.ts`) cover both the `liquidationValue` and `accountValue`
fallback paths plus the all-missing default. Deployed to preprod + prod, but **not yet
live-verified against a real non-zero `initialBalances`** — the connected test account's exact
`initialBalances` shape hasn't been captured live yet, so the `liquidationValue`/`accountValue`
fallback order is based on Schwab's documented account-response schema, not a confirmed live
sample. The optional `realizedDayPnl` bonus ask wasn't added — didn't want to guess at a field
name without seeing a live response first; can add it once `dayStartEquity` itself is confirmed
against real data, if it turns out Schwab exposes something more direct.

## 13. ✅ Implemented: Daily P&L tracking + trade/transfer history

**Status: live on preprod + prod (2026-09-03).** Frontend can build the history page against this
contract now. Hand this whole section (or the file) to the frontend agent.

**Goal of the page:** show how we're doing, *how* we got there, and cleanly separate **money
transferred in** from **money earned trading**.

### Auth + base path

Same as every other Schwab REST call:

```
Authorization: Bearer <accessToken>
```

Base (preprod):
`https://nestjs-mega-backend-preprod-420ae4c0c109.herokuapp.com/api/v1/subapps/schwab/pnl/...`

Optional `accountHash` query/body falls back to the linked Schwab account when omitted — same
pattern as `/orders/*`. Rate limit for this controller: 60 req / 60s.

### What already has live data (build UI against these first)

| Endpoint | Live on preprod? | Notes |
|---|---|---|
| `GET /pnl/summary` | ✅ | Real equity / todayPnl from snapshot rollup |
| `GET /pnl/daily` | ✅ | Today’s row already updating during RTH |
| `GET /pnl/orders` | ✅ | Real FILLED/REJECTED orders from today’s session |
| `POST/PATCH/DELETE /pnl/transactions` (MANUAL) | ✅ | Starting-balance backfill works; moves summary |
| `GET /pnl/transactions` (Schwab-synced) | ⚠️ often `[]` | Schwab `/transactions` returns empty (likely app permission) — see 13b |
| `GET /pnl/trades` (FIFO) | ⚠️ often `[]` | Depends on synced fills; use `/pnl/orders` FIFO fallback until then |
| `POST /pnl/sync` | ✅ | Kicks sync; may still upsert 0 until Schwab permission is fixed |

Until Schwab sync populates fills, the history page should still be useful from **summary + daily
equity curve + order history + manual transfers**. Show empty states for trades/synced ledger,
not errors.

### Model (read this before wiring numbers)

- **Transfers** (`TRANSFER_IN` / `TRANSFER_OUT`): Schwab ACH/WIRE/CASH (+ sign-dependent
  `ELECTRONIC_FUND`) **plus manual rows**. Manual is how you set a **starting balance** that
  predates sync history.
- **Daily trading P&L** = `endEquity - startEquity - netTransfers` (America/New_York calendar day).
- **All-time trading P&L** = `currentEquity - netDeposits` where `netDeposits = totalTransfersIn -
  totalTransfersOut`. Depositing money must **not** look like trading profit.
- **Per-trade realized P&L** = FIFO lot-matching on synced fills (options ×100 when symbol looks
  like OSI). Overlay these on `GET /market-data/price-history` candles if desired — no extra chart
  endpoint.
- **Order history** = terminal statuses only (`FILLED` / `CANCELED` / `CANCELLED` / `REJECTED` /
  `EXPIRED` / `REPLACED`). Live resting orders stay on `GET /orders/working`.

Backend sync: on boot (~15s) + every 15 min; `POST /pnl/sync` for a manual kick. Daily rows upsert
from the existing `account-snapshot` poll.

### Suggested page layout (one history route)

Recommended sections (one job each):

1. **Header / summary strip** — `GET /pnl/summary`
   - Current equity
   - Today’s P&L (`todayPnl`)
   - All-time trading P&L (`allTimeTradingPnl`) — label clearly as *trading*, not equity change
   - Net deposits (`netDeposits`) with optional breakdown in/out
2. **Equity / daily P&L chart** — `GET /pnl/daily?from=&to=`
   - Line: `endEquity` over `date`
   - Optional bars: `tradingPnl` per day
3. **Closed trades** — `GET /pnl/trades?from=&to=&symbol=`
   - Win/loss, holding time (`holdingMs`), direction, qty, open/close prices
   - Empty-state OK until Schwab sync fills this
4. **Transfers / starting balance** — `GET /pnl/transactions?category=TRANSFER_IN` and
   `...TRANSFER_OUT` (two calls; category is a single enum value, not a list)
   - Form: `POST /pnl/transactions` with `category: 'TRANSFER_IN'`, `amount`, `date`, `note`
   - Edit/delete only when `source === 'MANUAL'`
5. **Order log** — `GET /pnl/orders?from=&to=&symbol=&status=`
   - Already has real rows; good first table to wire

Optional later: full ledger (`GET /pnl/transactions` without category), “Sync now” button →
`POST /pnl/sync`.

### Endpoints

```
GET    /api/v1/subapps/schwab/pnl/summary
GET    /api/v1/subapps/schwab/pnl/daily?from=YYYY-MM-DD&to=YYYY-MM-DD&accountHash=
GET    /api/v1/subapps/schwab/pnl/transactions?from=&to=&category=&accountHash=
POST   /api/v1/subapps/schwab/pnl/transactions
PATCH  /api/v1/subapps/schwab/pnl/transactions/:id   # MANUAL only
DELETE /api/v1/subapps/schwab/pnl/transactions/:id  # MANUAL only
GET    /api/v1/subapps/schwab/pnl/trades?from=&to=&symbol=&accountHash=
GET    /api/v1/subapps/schwab/pnl/orders?from=&to=&symbol=&status=&accountHash=
POST   /api/v1/subapps/schwab/pnl/sync
```

`from` / `to` are ISO date strings (`YYYY-MM-DD` or full ISO). `category` must be one of:
`TRADE` | `TRANSFER_IN` | `TRANSFER_OUT` | `INCOME` | `FEE` | `OTHER`.

---

**`GET /pnl/summary`** — live example shape from preprod:

```ts
{
  currentEquity: 115.45,
  totalTransfersIn: 0,
  totalTransfersOut: 0,
  netDeposits: 0,              // in - out
  allTimeTradingPnl: 115.45,   // currentEquity - netDeposits
  todayPnl: 110.46,            // today's trading_pnl rollup
  asOfDate: "2026-09-03"       // YYYY-MM-DD (America/New_York)
}
```

After a manual `TRANSFER_IN` of `10000`, the same account showed:
`netDeposits: 10000`, `allTimeTradingPnl: -9884.55` (equity unchanged — deposit is **not** profit).

---

**`GET /pnl/daily`** — equity curve / daily bars

```ts
Array<{
  date: string                     // YYYY-MM-DD (America/New_York)
  startEquity: number
  endEquity: number
  netTransfers: number
  tradingPnl: number               // end - start - netTransfers
  realizedPnl: number              // sum of FIFO closed trades that day (0 if sync empty)
}>
```

Live example: `[{ date: "2026-09-03", startEquity: 4.99, endEquity: 115.45, netTransfers: 0,
tradingPnl: 110.46, realizedPnl: 0 }]`.

---

**`GET /pnl/transactions`** — ledger

```ts
Array<{
  id: string
  category: 'TRADE' | 'TRANSFER_IN' | 'TRANSFER_OUT' | 'INCOME' | 'FEE' | 'OTHER'
  schwabType: string | null
  source: 'SCHWAB_SYNC' | 'MANUAL'
  netAmount: number
  symbol: string | null
  description: string | null
  transactionDate: string          // ISO
  note: string | null
}>
```

**`POST /pnl/transactions`** — manual starting point / correction → `201`

```ts
// request body
{
  category: 'TRANSFER_IN' | 'TRANSFER_OUT' | 'INCOME' | 'FEE' | 'OTHER' | 'TRADE'
  amount: number
  date: string                     // ISO date/datetime
  note?: string
  symbol?: string
  description?: string
  accountHash?: string
}

// response
{
  id: string
  category: string
  source: 'MANUAL'
  netAmount: number
  transactionDate: string
  note: string | null
}
```

**`PATCH /pnl/transactions/:id`** — same optional fields as create (`category`, `amount`, `date`,
`note`, `symbol`, `description`). **`400` if `source !== 'MANUAL'`.**

**`DELETE /pnl/transactions/:id`** → `{ deleted: true, id }` — **`400` if not MANUAL.**

---

**`GET /pnl/trades`** — FIFO-matched closed round trips (may be `[]` until sync works)

```ts
Array<{
  id: string
  symbol: string
  direction: 'LONG' | 'SHORT'
  quantity: number
  openPrice: number
  closePrice: number
  openedAt: string                 // ISO
  closedAt: string                 // ISO
  realizedPnl: number
  holdingMs: number
}>
```

---

**`GET /pnl/orders`** — terminal order history (already populated live)

```ts
Array<{
  id: string
  orderId: string
  symbol: string                   // often OSI, e.g. "SPY   260903C00776000"
  instruction: string              // e.g. BUY_TO_OPEN / SELL_TO_CLOSE
  orderType: string                // LIMIT / MARKET / STOP / ...
  status: string                   // FILLED / REJECTED / ...
  quantity: number
  filledQuantity: number
  price: number | null
  stopPrice: number | null
  averageFillPrice: number | null
  enteredTime: string | null       // ISO
  closedAt: string | null          // ISO (when we persisted the terminal update)
}>
```

**`POST /pnl/sync`** → `{ ok: true }` — fire-and-forget refresh of Schwab transactions.

### Frontend acceptance checks

1. Summary header shows equity, today P&L, all-time **trading** P&L, and net deposits as separate
   numbers — depositing via manual `TRANSFER_IN` must change deposits/trading-P&L math without
   inventing fake trade profit on the equity chart alone.
2. Daily chart loads from `/pnl/daily` (even a single day is fine).
3. Order log shows today’s filled/rejected orders from `/pnl/orders`.
4. Manual starting-balance form: create → appears in transfers list → editable/deletable; synced
   rows (when they appear) are read-only.
5. Trades table handles `[]` gracefully; when sync starts returning fills, same UI lights up with
   no contract change.
6. No new socket events for this feature — poll REST on page load / date-range change (and
   optionally refresh summary periodically). Live day P&L during a trading session can also reuse
   `account-snapshot` (`equity - dayStartEquity`) for the “today” number if you want it tickier
   than polling `/pnl/summary`.

### 13b. ✅ Fixed: daily `netTransfers` missed MANUAL transfers (ET date-only bug)

Frontend reported: MANUAL `TRANSFER_IN` of $49 “today” correctly moved `/pnl/summary.netDeposits`,
but `/pnl/daily` for today still had `netTransfers: 0`, so `tradingPnl` / `todayPnl` counted the
deposit as trading profit (`115.45 − 4.99 − 0 = 110.46` instead of `115.45 − 4.99 − 49 = 61.46`).

**Root cause:** the daily rollup already queried both MANUAL and Schwab-synced
`TRANSFER_IN`/`TRANSFER_OUT` rows — it was **not** filtering MANUAL out by `source`. A date-only
(or `…T00:00:00.000Z`) “today” string was stored as UTC midnight, which is the **previous**
America/New_York evening during EDT, so it fell outside today’s ET day bounds.

**Fix (deployed):**
- MANUAL create/update dates are normalized with `parseEtCalendarDate` (date-only / UTC midnight →
  noon ET that calendar day).
- Daily rollup matches transfers with `transferEtDateKey` (includes MANUAL + SCHWAB_SYNC; legacy
  MANUAL UTC-midnight rows still count on the UTC Y-M-D the user picked).
- MANUAL create/update/delete immediately recomputes that day’s `schwab_daily_pnl` row (no wait for
  the next account-snapshot poll).
- `/pnl/summary.todayPnl` continues to read `schwab_daily_pnl.tradingPnl` for today — same formula
  as daily `tradingPnl` (`endEquity - startEquity - netTransfers`).

**Frontend FYI acknowledged (no backend action):** History page FIFO-matches FILLED opens→closes
from `/pnl/orders` while `/pnl/trades` is empty; will prefer `/pnl/trades` once Schwab transaction
sync returns fills. Optional later: commission on trade P&L if/when exposed.

**Schwab `/transactions` sync still empty:** live sync completes with `upserted=0` and HTTP 200
empty arrays (not a date-format bug in our client). Same pattern other Schwab API users have seen
when the developer app lacks transaction-history permission / Trading Production approval —
orders/positions work, `/transactions` silently returns `[]`. Frontend should keep the
`/pnl/orders`-based fallback. Backend will keep trying sync on cron; once the Schwab app
permission is confirmed, `/pnl/trades` should light up with no contract change.

## 14. ✅ Implemented: automated 0DTE SPY scalping bot (`BotModule`)

Server-side bot loop for automated 0DTE SPY scalping. **The React app never places bot orders** —
it only sends mode/lane/settings/kill commands and displays `BotStatus` telemetry. All entries,
exits, sizing, and risk gates run in this backend.

### Auth + base path

Same Bearer JWT (global `AuthenticationGuard`) and rate limit (`120 req/60s`, matching `/orders/*`)
as the rest of the Schwab subapp:

```
/api/v1/subapps/schwab/bot
```

### Endpoints

| Method | Path | Body | Notes |
|--------|------|------|-------|
| GET | `/status` | — | `BotStatus` (see below); poll this or listen for `bot-status`. |
| POST | `/mode` | `{ mode: 'MANUAL' \| 'BOT' }` | `MANUAL`/`BOT` are mutually exclusive. |
| POST | `/lane` | `{ lane: 'BOT_PAPER' \| 'BOT_LIVE', confirmLive?: boolean }` | `BOT_LIVE` requires `confirmLive: true` **and** a prior `/live/enable`, else **400**. Live requires equity ≥ **$5,000**, else **400**. Paper training has no dollar floor (a negative ledger still **400**s). Switching lanes while a bot position is open in the *other* lane returns **409**. |
| POST | `/kill` | `{ scope: 'ALL' \| 'PAPER' \| 'LIVE' }` | Flattens any open bot position in scope, cancels bot-tagged working orders (live), and sets `lockout: true`, `lockoutReason: 'KILL_SWITCH'`. |
| POST | `/unlock` | `{}` | **New 2026-09-04.** Operator recovery from a kill-switch / precautionary lockout, same trading session — see "Clearing a lockout" below. |
| POST | `/live/enable` | `{ confirm: true }` | Arms live trading; `confirm !== true` → **400**. Equity must be ≥ **$5,000**, else **400**. Arming alone does not start trading — `lane` must still be set to `BOT_LIVE`. |
| POST | `/live/disable` | `{}` | Disarms live; if currently `BOT_LIVE`, flattens + halts (scope `LIVE`) first, then clears the lane. |
| POST | `/paper/reset` | `{ equity?: number }` | Reset bot-paper ledger to `equity` (default **$10,000**, min **$5,000**). **409** if an open BOT_PAPER position exists. Also clears a paper loss/profit lockout and re-arms when mode is `BOT`. |
| GET | `/settings` | — | `BotSettings` (see below). |
| PUT | `/settings` | partial `BotSettings` patch | Server is the source of truth; unspecified fields are unchanged. |

Optional socket on the existing `/options` namespace (same JWT-gated connection as the rest of the
streaming contract): emits `bot-status` on every control-plane change and roughly once per
7s heartbeat while running, mirroring `GET /status` exactly. No new socket connection needed if the
frontend already has `/options` open.

### `BotStatus` shape

```ts
{
  mode: 'MANUAL' | 'BOT'
  lane: 'BOT_PAPER' | 'BOT_LIVE' | null
  running: boolean
  phase: 'STOPPED' | 'LOCKOUT' | 'WAITING_WINDOW' | 'SCANNING'
       | 'ENTERING' | 'IN_POSITION' | 'EXITING' | 'COOLDOWN'
  lockout: boolean
  lockoutReason: string | null      // e.g. 'MAX_LOSS_USD', 'HARD_FLATTEN_EOD', 'KILL_SWITCH', 'RECON_MISMATCH', 'SOCKET_LOSS'
  equity: number
  settledCash: number
  dayStartEquity: number            // active lane's session start (% gate denominator)
  paperEquity: number               // bot-paper ledger (always present)
  paperSettledCash: number
  minEquityOk: boolean              // equity >= minEquityThreshold
  minEquityThreshold: number        // 0 on BOT_PAPER, 5000 on BOT_LIVE
  cooldownUntil: number | null      // epoch ms entries unblock; null when clear
  premiumWatchOk: boolean           // false = premium stop armed but no bid reaching the engine
  openPosition: null | {
    symbol: string; quantity: number; entryPrice: number
    stopUnderlying: number | null; targetUnderlying: number | null
    stopPremium?: number | null; targetPremium?: number | null
                                    // stopPremium is the LIVE stop — the trail raises it
    initialStopPremium?: number | null  // fill-time stop, retained after a ratchet
    peakBid?: number | null         // highest bid seen this trade (trail reference)
    trailArmed?: boolean            // true once the trail owns stopPremium
    stopPremiumSource?: 'INITIAL' | 'TRAIL'
    openedAt?: number               // epoch ms of the entry fill
    entryUnderlying?: number | null // SPY spot at entry
    direction?: 'CALL' | 'PUT'      // side the soft-exit logic evaluates
    atrUsed?: number | null
    strategies?: string[]           // rules that agreed on this entry
    source: 'BOT_PAPER' | 'BOT_LIVE'
  }
  lastSignal: null | {
    at: number
    strategies: Array<'VWAP_PULLBACK' | 'ORB_5M'>
    direction: 'CALL' | 'PUT'
    reason: string                  // includes '(SKIP_BUDGET)' when a signal fired but sizing skipped it
  }
  lastError: string | null
  todayBotPnl: number               // sum of today's realized trades tagged BOT_PAPER/BOT_LIVE (matches current lane)
  tradesToday: number
  liveArmed: boolean                // additive field: whether /live/enable has been called (not in the original spec, safe to ignore)
  recentEvents: BotEvent[]          // last 20 — see "Live watch" below; always present (empty array early on), not conditionally omitted
}
```

`phase` precedence (first match wins): `LOCKOUT` beats everything → `STOPPED` (MANUAL mode or no
lane) → `ENTERING`/`EXITING` (a walk-limit chase is actively in flight) → `IN_POSITION` →
`WAITING_WINDOW` (outside `tradeWindowStart`–`tradeWindowEnd`) → `COOLDOWN` (within
`cooldownMins` of the last trade) → `SCANNING` (armed and actively looking for a signal). Pure
function is unit-tested in isolation (`bot-phase.util.spec.ts`).

### Live watch — activity feed (`BotEvent`)

Append-only event stream powering a live activity sidebar + chart buy/sell dots. Persisted in
Postgres with **30-day retention** (not a 500-row ring). Full log-browser contract (envelope,
filters, date range, search, cursor pagination, decision/operator types, `payload`):
[`schwab-bot-audit-and-suggested-settings.md`](./schwab-bot-audit-and-suggested-settings.md).

```
GET /api/v1/subapps/schwab/bot/events?limit=100&beforeId=<id>&afterId=<id>&type=…&from=&to=&q=
```

- `limit` (optional, 1–1000, default 100).
- `beforeId` — older page (`id < beforeId`); `afterId` — newer catch-up (`id > afterId`).
- Also: `type` (repeatable), `lane`, `reason`, `q`, `from`/`to` (epoch ms on `at`).
- **Response envelope (breaking vs early §14j):**
  `{ items, limit, nextBeforeId, nextAfterId, hasMoreOlder, hasMoreNewer }` — not a bare array.
  `items` always newest-first.

Socket (`/options` namespace, same JWT-gated connection as everything else): `bot-event` fires
once per new event, in addition to the existing `bot-status` snapshot broadcasts. Use socket for
live tail; REST for history / filters / date range.

```ts
interface BotEvent {
  id: string
  at: number                    // epoch ms
  lane: 'BOT_PAPER' | 'BOT_LIVE' | null   // null only if a kill/lockout fires before any lane was ever selected
  type: 'SIGNAL' | 'SKIP' | 'ENTRY_SUBMIT' | 'ENTRY_FILL' | 'EXIT_SUBMIT'
      | 'EXIT_FILL' | 'FLAT_KILL' | 'LOCKOUT' | 'UNLOCK' | 'PHASE'
      // + audit: 'GATE_SKIP' | 'NO_SIGNAL' | 'OPERATOR_SETTINGS' | 'OPERATOR_MODE'
      //         | 'OPERATOR_LANE' | 'OPERATOR_LIVE' | 'ERROR'
  direction?: 'CALL' | 'PUT'
  side?: 'BUY' | 'SELL'         // present on *_FILL — chart dot direction
  symbol?: string               // option OSI
  quantity?: number
  fillPrice?: number            // option premium
  underlyingPrice?: number      // SPY at event time
  strategies?: string[]
  reason?: string               // e.g. 'SKIP_BUDGET', 'NO_CONTRACT_MATCH', 'BOT_ORDER_ALREADY_WORKING',
                                 // 'ENTRY_ABANDONED', 'SOFT_STOP_OR_TARGET', 'KILL_SWITCH', 'MAX_LOSS_USD',
                                 // 'HARD_FLATTEN_EOD', 'NEW_TRADING_DAY', or a `PREV_PHASE → NEXT_PHASE` string for PHASE events
  orderId?: string
  payload?: Record<string, unknown>  // optional — settings diffs, indicator snapshots
}
```

What emits each type: `SIGNAL` when `CONFIRMING` fires (before sizing); `SKIP` for every no-entry
outcome (budget, no matching contract, idempotency block, abandoned walk-limit chase); `GATE_SKIP` /
`NO_SIGNAL` for pre-signal / confirming-idle paths (see audit doc); `ENTRY_SUBMIT`/
`EXIT_SUBMIT` right before the executor is called (both lanes — paper included); `ENTRY_FILL`/
`EXIT_FILL` on confirmed fill (both lanes); `FLAT_KILL` specifically for an explicit `/bot/kill`
call; `LOCKOUT` for every other automatic halt reason (max-loss, profit target, hard-flatten,
recon mismatch, socket loss, live-disable); `OPERATOR_*` for desk mutations; `PHASE` whenever the
computed `phase` above transitions (throttled to real transitions, not every heartbeat tick).

**`UNLOCK` / day-rollover** — lockout is a *per-trading-day* breaker, not permanent: the engine
auto-clears a stale lockout (and resets the paper day-start-equity baseline) the first time it
notices the America/New_York calendar day has changed since the lockout was set — checked every
heartbeat and defensively on `/mode` and `/lane` calls. This means arming `BOT`/a lane the next
morning after a max-loss halt "just works" without any manual reset endpoint or DB intervention.
An `UNLOCK` event (`reason: 'NEW_TRADING_DAY'`) is emitted when this happens.

### Clearing a lockout same-session — `POST /bot/unlock` (new 2026-09-04)

**Bug fixed:** an operator `/bot/kill` (or any automatic halt) previously had **no same-day
recovery path** — `lockoutReason` stuck until the next America/New_York calendar day rolled over
(see above), and re-`POST`ing `/mode`/`/lane`/`/live/enable` could not clear it (they only
*defensively* check for a stale *prior-day* lockout, not clear a live one). A real kill-switch
test got stuck locked out with no way to resume `BOT_LIVE` same day. Fixed by adding:

```
POST /api/v1/subapps/schwab/bot/unlock
Authorization: Bearer <JWT>   // same guard + rate limit as /bot/kill
Content-Type: application/json

{}
```

Response: updated `BotStatus` (same shape as `GET /status`).

**Behavior:**
- No-op (200, unchanged status) if not currently locked out.
- If `lockoutReason` is one of the **operator/precautionary** reasons — `KILL_SWITCH`,
  `LIVE_DISABLED`, `HARD_FLATTEN_EOD`, `SOCKET_LOSS` — clears `lockout`/`lockoutReason`
  immediately, re-arms `running: true` if `mode === 'BOT'` and a lane is still set (so the loop
  resumes `SCANNING` on the very next tick, no need to re-`POST` `/mode` or `/lane`), and emits
  `BotEvent { type: 'UNLOCK', reason: 'OPERATOR_UNLOCK' }`.
- **Paper training (lane is not `BOT_LIVE`)** also clears `MAX_LOSS_USD`, `MAX_LOSS_PCT`,
  `PROFIT_TARGET_USD`, `PROFIT_TARGET_PCT_DAY_START`, and `PROFIT_TARGET_PCT_CURRENT` the same
  way. The paper heartbeat drops a leftover one of these on its own, and `POST /bot/paper/reset`
  clears it too. Paper does not trip these account-level halts; per-trade stops still apply.
- **Still 409 on `BOT_LIVE`, and `RECON_MISMATCH` on either lane:** live loss/profit halts and
  reconciliation mismatches wait for the next trading day's rollover.
  409 body: `{ "message": "Cannot unlock a \"MAX_LOSS_USD\" lockout via this endpoint — ...", ... }`.

**Acceptance (live-verified on preprod 2026-09-04):** `kill` → `status.lockout: true,
lockoutReason: 'KILL_SWITCH'` → `unlock` → `200`, `status.lockout: false`, `phase` no longer
`LOCKOUT` — loop can `SCAN` again same session, confirmed via `GET /status` immediately after.

### `BotSettings` shape (defaults in parentheses)

See also the full decision-audit + suggested-settings + **log browser** handoff:
[`schwab-bot-audit-and-suggested-settings.md`](./schwab-bot-audit-and-suggested-settings.md)
(`GET /bot/events` envelope with filter/date/search/pagination, `GET /bot/explain`,
`GET /bot/settings/suggested`, new event types).

Trade post-mortems / bot context: [`schwab-bot-lessons-learned.md`](./schwab-bot-lessons-learned.md).

**Note:** `GET /bot/events` response is now `{ items, nextBeforeId, hasMoreOlder, … }`
— not a bare array (breaking vs early §14j).

- `strategiesEnabled`: array of
  `'VWAP_PULLBACK' | 'ORB_5M' | 'VWAP_ROLLING_100' | 'VWAP_REVERSION' | 'ORB_RETEST' | 'EMA_MOMENTUM' | 'RANGE_FADE'`.
  Default is still `['VWAP_PULLBACK', 'ORB_5M']`. The other five exist and stay off until a settings
  write turns them on. The desk settings page lists all seven.
- `minStrategyAgreement`: integer, default `1`. `1` is the old `ANY` (first signal wins). A value
  equal to the number of enabled strategies is the old `CONFIRMING`. Anything between is a vote.
  `combineMode` is still accepted; sending `ANY` sets this to 1 and sending `CONFIRMING` sets it
  to the enabled count.
- `directionsEnabled`: array of `'CALL' | 'PUT'` — operator preference for which sides the bot may
  enter (**default `['CALL']` only** — not BOTH). UI may present this as CALL / PUT / BOTH; the wire
  shape is always the array. Soften any help copy that says the bot "does calls or puts" — that was
  aspirational; today's default is calls-only until the operator opts into puts.
- `canBuyCalls` / `canBuyPuts`: booleans — **operator-declared** account capability (defaults
  `true` / `true`). These are **not** live-verified against Schwab: the Trader API's account
  object does not expose options-approval level, and under FINRA's standard tiers long puts are
  normally approved together with long calls (same Level-2 "buy options" tier — no margin needed
  for either). If Schwab is blocking puts on a specific account, that is an account-approval gap
  worth confirming with Schwab, not something Nest can auto-detect. Frontend should grey out
  PUT / BOTH in the direction toggle when `canBuyPuts === false`, and require an explicit confirm
  step before flipping `canBuyPuts` to `true`.
- `combineMode`: `'ANY'` (default, OR — first enabled strategy with a signal fires) or
  `'CONFIRMING'` (AND — all enabled strategies must agree on direction)
- `riskPct` 0.1–100 (10) — applies to the *next* entry only
- Loss gates: `useMaxLossUsd`/`maxLossUsd`, `useMaxLossPct`/`maxLossPct` (nullable values, both off by default)
- Profit gates: `useProfitUsd`/`profitUsd`, `useProfitPctDayStart`/`profitPctDayStart`, `useProfitPctCurrent`/`profitPctCurrent` (all off by default; halts on the *first* gate that hits). **PUT also accepts frontend aliases** `profitTargetUsd` → `profitUsd`, `profitTargetPctDayStart` → `profitPctDayStart`, `profitTargetPctCurrent` → `profitPctCurrent` (alias wins when both are present in the same body). GET still returns the canonical `profit*` names.
- Strike filters: `minPremium` (0.60), `maxPremium` (2.50), `maxSpreadPct` (5), `deltaMin` (0.40), `deltaMax` (0.60)
- Windows (ET, `HH:MM`): `tradeWindowStart` (09:30), `tradeWindowEnd` (15:00), `hardFlattenTime` (15:30)
- `cooldownMins` (2) — minimum gap between bot entries
- `atrPeriod` (14)
- `paperSlippageCents` (1) — paper fills are `ask + slippage` on entry, `bid - slippage` on exit
- Soft exits: `usePremiumStop`/`premiumStopPct` (25), `usePremiumTarget`/`premiumTargetPct` (22),
  `stopAtrMult` (1.5), `targetAtrMult` (1.8)
- **Trailing stop:** `useTrailStop` (**true**), `trailArmPct` (suggested **8**, min 5), `trailPct` (15),
  `trailMinLockPct` (suggested **5**) — see below

### Trailing profit ratchet (`useTrailStop`, default on)

A stop stamped at fill time never moves, so a trade well on its way to target is still exposed
all the way back to `entry × (1 − premiumStopPct/100)`. Observed live 2026-09-21: SPY 769 CALL
×7 filled 0.92, bid 1.16 (then ~65% of a lofty 40% target; Apply suggested now targets ~22%),
stop still 0.69 — risking $329 of open profit.

Once the bid reaches `entry × (1 + trailArmPct/100)` the trail arms and `stopPremium` becomes:

```
max(current stop, peak bid × (1 − trailPct/100), breakeven bid, minLockBid)
```

and never decreases. `breakeven bid` is `entry + $1.30/100` (commission on both legs);
`minLockBid` is `entry × (1 + trailMinLockPct/100)` (0 = term is a no-op / breakeven-only).
`premiumTargetPct` still hard-exits — the trail protects the downside only.

**Guards:** `trailArmPct` `@Min(5)`; `updateSettings` rejects `trailMinLockPct >= trailArmPct`
against the merged row. Internal backstop caps the stop one cent below the peak.

- Exit reason is **`TRAIL_STOP`**, not `PREMIUM_STOP`, so the nightly exit-reason breakdown
  separates "gave back part of a winner" from "stopped out at the fill-time level".
- Each raise emits `BotEvent { type: 'STOP_RAISED' }` with
  `payload: { from, to, peakBid, entryPremium, breakevenBid, minLockBid, trailArmPct, trailPct, lockedPerContract }`.
- **Where it runs:** `checkSoftStopAndTargets` is called both from the ~7s heartbeat *and* from
  `handleUnderlyingPrice`, which the streamer dispatches off its 50ms flush timer. The ratchet
  is therefore pure in-memory arithmetic over a bid that was already fetched, held in the
  engine's per-user state map; only the heartbeat writes `bot_state` and records `STOP_RAISED`.
  Putting a Postgres write on the tick path was the thing to avoid. Consequence: `peakBid` in
  `GET /status` can lag the live bid by up to a heartbeat, and a restart rebuilds the trail from
  the last persisted peak — which loosens the stop, never tightens it.
- The trail config is captured at entry rather than re-read per tick, matching how
  `stopPremium` / `targetPremium` are stamped at fill time. Editing settings mid-position does
  not re-plan the open trade.
- `bot-suggested-settings` (2026-09-29): `useTrailStop: true`, `trailArmPct: 8`,
  `trailMinLockPct: 5` on every tier, `premiumTargetPct: 22` (MICRO 18 / SMALL 20),
  `cooldownMins: 2`, `targetAtrMult: 1.8`, `trailPct` 15 (MICRO 12). A trade up 8% locks
  about 5% instead of falling back to the fill-time stop. Applying suggestions is the SoT
  path and also resets `strategiesEnabled` to VWAP pullback and ORB 5m.
- Offline analyzer `ExitPolicy` grid still uses stop 25% / target 22% with arms 20%/25%.
  Live suggested arm is 8 with a +5% lock.

### Settings history (`bot_settings_snapshots`)

Append-only durable snapshots (not subject to the 30-day `bot_events` trim) so weekly rollups
can attribute P&L to the settings in force during each trading period.

```
GET  /api/v1/subapps/schwab/bot/settings/history?limit=&beforeAt=&from=&to=&source=
POST /api/v1/subapps/schwab/bot/settings/apply-suggested
PUT  /api/v1/subapps/schwab/bot/settings   // optional body.source: 'suggested' | 'manual'
GET  /api/v1/subapps/schwab/bot/admin/settings-history  // same payload, owner-gated
```

Snapshot row: `{ id, at, etDateKey, source, settings, patch, equity, tier }` where
`source` is `suggested` | `manual` | `bootstrap`. Prefer `POST .../apply-suggested` for the
Apply button (tags `suggested` + equity/tier). Recording / `bot_trades` are untouched.

### Open position capital picture (`openPositionValue`)

`GET /bot/status` includes a derived sibling of `openPosition` (never persisted):

```ts
openPositionValue: null | {
  costBasis, commissionPaid, commissionRoundTrip, capitalBeforeTrade,
  markBid, markAt, markValue, openPnlGross, openPnlNet, equityMarkToMarket
}
```

Mark comes from the in-memory last streamed bid; `markAt` lets the desk apply its own
`QUOTE_STALE_MS`. `paperEquity` stays realized-only so risk gates are unchanged —
`equityMarkToMarket` is display-only. `openPnlNet` subtracts the full round trip, matching
`recordTradeClose`.

### Held-contract subscription pin

The `LEVELONE_OPTIONS` ladder window re-centers on **spot** while an open position's strike
stays put, so a move of roughly half the window used to unsubscribe the bot's own contract —
dropping the premium and trailing stops onto the 3-second REST fallback in exactly the large
favourable move where they matter most. `SchwabStreamerSession` now takes
`pinOptionSymbol` / `unpinOptionSymbol`, the engine reconciles the pin against `openPosition`
every heartbeat (so it self-heals after a restart), and pins survive both a reconnect (re-added
after login) and `switchUnderlying`. The diff lives in
`resolveLadderSubscriptions` (`ladder-recenter.util.ts`), pure and unit-tested. The
`ladder-recentered` socket payload still carries only the window — no contract change.

### Strategy loop (server-internal, no frontend action needed)

- Session buffer of 1m SPY OHLCV for the current ET date (capped at 500 bars), seeded from
  `price-history` on boot and appended from the same internal `chart-candle` event this backend
  already emits over `/options`. A new ET date clears it. The old 100-bar ring dropped the 09:30
  bars around 11:10, which turned session VWAP into a rolling average and made `ORB_5M` return
  no range for the rest of the day.
- VWAP (session anchored 9:30 ET), ATR(14), EMA 9/21, and 9:30–9:35 ET opening-range high/low,
  recomputed on every closed 1m candle.
- Each enabled strategy emits `CALL`/`PUT`/no-signal. `minStrategyAgreement` decides how many
  must agree. `VWAP_ROLLING_100` is the old 100-bar VWAP, kept as its own rule and off by default.
- **Direction gate (preference ∩ capability):** even after strategies fire, Nest skips the entry
  if the signal direction is not in `directionsEnabled` **or** the matching `canBuyCalls` /
  `canBuyPuts` flag is false. Skip is visible in the activity feed as
  `BotEvent { type: 'SKIP', reason: 'DIRECTION_DISABLED' }` — not a silent drop. Hiding the PUT
  toggle in the UI alone is not enough; the loop enforces this server-side.
- No entries outside `tradeWindowStart`–`tradeWindowEnd`; hard-flattens any open bot position at
  `hardFlattenTime` regardless of P&L.
- Entries are skipped (not queued/retried) if the live streamer connection is stale (no frame in
  the last ~2s) — same connection health this backend already surfaces via `stream-status`.

### Execution

- **Entry (`BOT_LIVE`)**: walk-limit from mid toward ask, cancel/replace every 2s, abandons after
  ~10s if unfilled. Orders are tagged `source: BOT_LIVE` via the same tagging mechanism `fast-execute`
  uses for `MANUAL_LIVE` (see section 3/13), so they show up correctly in History immediately.
- **Entry (`BOT_PAPER`)**: simulated fill at `ask + paperSlippageCents` — no Schwab order is ever
  placed. Written straight into the same fills/order-history tables as real trades, tagged
  `source: BOT_PAPER`, so `/pnl/orders` and `/pnl/trades` show paper activity identically to live.
- **Exit (either lane)**: triggered by the underlying SPY price crossing the position's
  `stopUnderlying`/`targetUnderlying` (a *soft* stop computed and watched server-side — no resting
  Schwab `STOP` order is ever placed for a bot position). Live exits use a marketable limit
  sell-to-close; paper exits simulate `bid - paperSlippageCents`.
- Reconciles the live lane's position against Schwab's actual account positions on each ~7s
  heartbeat; any mismatch triggers an immediate flatten + halt (`RECON_MISMATCH`).
- Idempotent: checks for an existing bot-tagged working order before entering, so a slow tick or
  retry can't double-enter.

### History integration

Every order/fill/trade across the whole Schwab subapp — not just the bot's — now carries a
`source: 'MANUAL_LIVE' | 'MANUAL_PAPER' | 'BOT_LIVE' | 'BOT_PAPER'` tag. `fast-execute` (manual
trading) tags `MANUAL_LIVE`. Both existing history endpoints accept a repeatable `source` filter:

```
GET /api/v1/subapps/schwab/pnl/orders?source=BOT_LIVE&source=BOT_PAPER
GET /api/v1/subapps/schwab/pnl/trades?source=BOT_LIVE
```

Omitting `source` returns everything (backward compatible — no frontend change required unless you
want to add bot filters to the existing History page from section 13).

Desk sim (manual paper, not the house trainer) is stored per signed-in user, with or
without a Schwab account:

```
POST /api/v1/subapps/schwab/pnl/paper-fills
{ fills: PaperFill[] }          // max 200; the same id updates the row
GET  /api/v1/subapps/schwab/pnl/paper-fills
```

`PaperFill`: `id`, `symbol`, `quantity`, `price`, `at` (epoch ms), `side` (`OPEN`|`CLOSE`),
`orderType` (`MARKET`|`STOP`), and on a close optional `openPrice`, `openedAt`,
`realizedPnl`, `exitReason` (`SELL`|`FLATTEN`|`STOP`).

`GET /pnl/orders`, `GET /pnl/trades`, and `GET /pnl/insight` include these rows tagged
`MANUAL_PAPER` even when the caller has no Schwab account. They are not mixed into
Schwab equity, daily P&L, or deposits. Calendar books `manual_paper` and `all` add the
closes. The browser still shows a fill immediately and posts it. Closes from before
this table existed are not recoverable.

### Manual acceptance pass (2026-09-03, code-level — not yet run against live Schwab)

1. **`BOT_PAPER` loop never hits Schwab order placement** — ✅ traced: `BotExecutionService.enter`/
   `exit` branch on `lane` before touching `OrdersService`; the `BOT_PAPER` branch only calls the
   trade-fill/order-history repositories directly. No `OrdersService.sendDirectOrder` call is
   reachable from the paper path.
2. **`BOT_LIVE` without `confirm`/`confirmLive` → 400** — ✅ unit-tested (`bot-state.service.spec.ts`):
   `setLane(BOT_LIVE)` and `setLane(BOT_LIVE, false)` both throw `BadRequestException`; `enableLive(false)`
   also throws. `BOT_LIVE` additionally requires a prior `/live/enable` even with `confirmLive: true`.
3. **Kill `ALL` + live/disable work without UI** — ✅ both are plain REST/JSON endpoints behind the
   same JWT guard as every other Schwab route, so `curl -X POST .../bot/kill -d '{"scope":"ALL"}'`
   and `curl -X POST .../bot/live/disable` work standalone; unit-tested that `kill()` delegates to
   `BotEngineService.flattenAndHalt` and `disableLive()` flattens `LIVE` scope before clearing the
   lane/armed flag.
4. **Budget skip; hard flatten 15:30; max-loss halt** — ✅ unit-tested: `sizePosition()` returns `0`
   (`SKIP_BUDGET`, no upsize) when the budget can't afford one contract; `BotEngineService.heartbeat`
   checks `isAtOrPast(nowHhMm, hardFlattenTime)` before any loss/profit gate and flattens+halts
   unconditionally; `checkLossAndProfitGates` flattens+halts on `useMaxLossUsd`/`useMaxLossPct`
   before evaluating any profit gate.
5. **`CONFIRMING` agreement; History shows source on bot fills** — ✅ unit-tested:
   `combineSignals()` only fires when every *enabled* strategy agrees on direction (returns `null`
   on disagreement or a missing signal from an enabled strategy); FIFO matcher partitions by
   `symbol + source` so bot and manual lots never cross-match, and paper fills are written with
   `source: BOT_PAPER` end-to-end (fill → order-history → realized-trade).
6. **`bot-event` stream + `GET /bot/events` power a live activity sidebar + chart buy/sell dots**
   — ✅ unit-tested (`bot-phase.util.spec.ts` for the phase state machine) + code-reviewed: every
   signal/skip/submit/fill/lockout/unlock/phase-transition emits a persisted, broadcast `BotEvent`
   (see "Live watch" above); `GET /bot/events` ring-buffers the last 500.

**Not yet live-verified** (needs a real Schwab connection + market hours): actual walk-limit fills
against Schwab's order book, live reconciliation against real account positions, a full-day
`BOT_PAPER` run against real streaming SPY data, and a real day-rollover `UNLOCK` (needs the
process to stay up across an ET midnight while previously locked out). Recommend running
`BOT_PAPER` for at least one full session on preprod before ever arming `BOT_LIVE`.

## 7. Git remote / CI, sign-up UI
Both resolved on the frontend side — GitHub repo + Netlify push-to-deploy wired up, and a Sign In
/ Create Account toggle shipped on `/sign-in`. No backend action needed.

---

## Open items — status

Current state:
1. Streamer **tick** field mappings (`option-ticks`) — **✅ fixed and live-verified 2026-09-03**.
   Was mislabeled (an off-by-one vs. Schwab's real `LEVELONE_OPTIONS` field numbering — see
   Changelog), which is what made the options chain render all `--` even with a healthy streamer
   connection and real ticks flowing. Now emits pre-normalized named fields instead of raw field
   numbers — **this is a breaking payload-shape change, frontend needs to update its `option-ticks`
   handler** (see section 4 for the new contract).
2. **Section 9 (chart backfill + live candles) is implemented and deployed, mostly
   live-verified**:
   - 9a (`price-history`) — **✅ fully live-verified** (726 real SPY candles from preprod).
   - `subscribe-option-chart`/`subscribe-underlying` request plumbing (acks, no crash on Schwab
     rejection) — **✅ live-verified**.
   - `chart-candle` (`EQUITY`) delivery + field mapping — **✅ fully resolved 2026-09-03**:
     delivery confirmed RTH, and a field-shift bug (OHLCV mapped off by one, `low > high` observed)
     found + fixed — see section 9c and the Changelog. This was frontend's **open item 11**.
   - `chart-candle` (`OPTION`) delivery — **still open**, needs an RTH retest with an active
     subscriber. `CHART_OPTIONS`' field map is believed-correct (structurally consistent, unlike
     the equity map before its fix) but not yet independently confirmed against a live frame.
   - 9d (same-day 0DTE history question) — still open, needs a live check against a freshly-listed
     contract.
3. **🔴 Open item 12 / section 11 (chunked `SUBS` wiping the option ladder) — ✅ fixed
   2026-09-03.** Was a blocker: only 6 of 32 ladder symbols ever ticked, and a hard refresh
   rendered the entire option chain `--` with no fallback. Fixed by switching ladder
   subscribe/recenter to small chunked `ADD` requests instead of a bare multi-symbol `SUBS` — see
   section 11 and the Changelog. Deployed to preprod + prod.
4. **Open item 13 / section 12 (`dayStartEquity` on `account-snapshot`) — ✅ implemented
   2026-09-03.** See section 12. Deployed to preprod + prod, not yet live-verified against a real
   non-zero `initialBalances`.
5. **Open item 14 / section 11b (option-chain quote snapshot endpoint) — ✅ implemented
   2026-09-03.** `GET .../market-data/chain` — see section 11b. Deployed to preprod + prod, not
   yet live-tested against a real chain response.
6. Everything else (auth contract, CORS, OAuth connect, orders/accounts/positions, account
   balances, all reported bugs including the streaming crash loop and the option-tick/chart-candle
   field mislabels) — confirmed live on preprod and prod.
7. **Section 10 (broker stop-loss + working orders, chart drag-to-stop) is implemented and
   deployed, not yet live-tested**:
   - `fast-execute` extended with `STOP`/`STOP_LIMIT` + `stopPrice`, returns `orderId` — **code
     complete, unit-tested** (DTO validation + payload building), **not yet placed against a real
     Schwab order**.
   - `GET .../orders/working` and `DELETE .../orders/:orderId` — **code complete**. Frontend's
     working-orders panel exercises both against a real `WORKING` `LIMIT` order successfully; cancel
     hasn't yet been exercised against a real resting order.
   - `order-update` socket event (optional ask, shipped) — **code complete**, not yet exercised.
   - Needs an RTH retest with a real STOP order to close out the remaining section 10f acceptance
     checks — see section 10.
8. **Section 13 (daily P&L + transfer/trade history) — ✅ live on preprod + prod 2026-09-03.**
   `/pnl/summary`, `/pnl/daily`, `/pnl/orders`, and manual transfer CRUD live-verified with real
   account data. Frontend history page is unblocked — see section 13 for contract + suggested UI.
   **13b ✅ fixed:** daily `netTransfers` now includes MANUAL transfers on the intended ET day
   (was a UTC-midnight date-label bug, not a source filter). See section 13b.
   **Still open:** Schwab `/transactions` sync still returns empty (`upserted=0`) — likely app
   permission / Trading Production scope; frontend’s `/pnl/orders` FIFO fallback is the right
   interim. Prefer `/pnl/trades` when sync starts returning fills.
9. **Section 14 (automated 0DTE SPY scalping bot, `BotModule`) — ✅ deployed to preprod + prod
   2026-09-03**, defaulting to `MANUAL` mode (the bot does nothing until explicitly switched to
   `BOT` + a lane). **Section 14j (live watch — `phase`, `GET /bot/events`, `bot-event` socket) —
   ✅ deployed to preprod + prod 2026-09-03.** Migration ran clean on both (adds
   `bot_state.lockout_date_key` + the `bot_events` table); `GET /bot/status` and `GET /bot/events`
   confirmed live and JWT-gated on both hosts (401 unauthenticated, 200 with a valid token). See
   the "Live watch" subsection under section 14 for the `BotEvent` shape and emission points. See
   section 14 for the full contract, manual acceptance pass, and remaining "not yet live-verified"
   caveats (real Schwab fills, live reconciliation, a full trading session, a real day-rollover).

## 15. ✅ Implemented: bot admin / improvement loop (`/bot/admin/*`)

Owner-only control plane for the paper-bot improvement loop. Every endpoint is
double-gated: `@Roles(Role.Admin)` **and** an owner check against
`SCHWAB_OWNER_USER_ID`, so it 403s for every other account no matter what the
client believes its role to be. Nothing here is customer-facing.

```
GET  /bot/admin/supervisor              → SupervisorStatus (blockers recomputed per request)
POST /bot/admin/supervisor/reconcile    → clears blockers; does NOT arm
POST /bot/admin/supervisor/arm          → skips the time window, not the safety checks
POST /bot/admin/supervisor/stand-down   → flatten + halt now
GET  /bot/admin/corpus-health           → CorpusHealth (recorder row counts)
GET  /bot/admin/settings-history        → durable settings snapshots (same as GET /bot/settings/history)
GET  /bot/admin/capital-events?limit=   → BotCapitalEvent[] (newest first, max 200)
GET  /bot/admin/reports?limit=30        → BotReportSummary[] (newest first, no markdown)
GET  /bot/admin/reports/:dateKey        → BotReport | null
POST /bot/admin/reports/:dateKey/rerun  → BotReport (idempotent)
```

### 15a. Nightly analyzer

Runs on a `30 21 * * *` UTC cron — after the 16:00 ET close in both DST regimes
— gated on `BOT_DAILY_SUPERVISOR_ENABLED` so exactly one app analyzes. Writes
one `bot_daily_reports` row per (owner, ET session). Primary key is
`(user_id, et_date_key)`, so re-running **replaces** a day rather than
appending a second verdict for it.

Scoped to `SCHWAB_OWNER_USER_ID` only — other users' paper trades never enter
the corpus and never appear in a report.

### 15b. Readiness gate — why an empty report is normal

`readinessLevel` is judged on the **cumulative** corpus, not the session (no
single day reaches 30 trades):

| Level | Trades | Meaning |
| --- | --- | --- |
| `insufficient` | < 30 | No tuning conclusion is valid. Counterfactual grid is skipped entirely and `policyResults` is `[]`. |
| `indicative` | 30–99 | Worth reading, not worth acting on. Differences of a few percent are noise. |
| `trustworthy` | 100+ | A consistent winner is worth proposing as a config change. |

The analyzer ships and runs **before** the data exists, reporting
`insufficient` rather than staying silent. So: a report with zero trades is
working as designed; a *missing* report means the job or the recorder broke.

### 15c. Report shape

`aggregate` answers the loop's questions in leverage order — see
`BotReportAggregate` in `src/types/market.ts`. The two fields that are easy to
misread:

- `medianCaptureEfficiency` — share of the best available move actually
  realised. Low means the entries are fine and the **exits** leak the edge.
- `blindTradePct` — trades whose premium stop never had a bid to evaluate. If
  this is high, "the stop did not work" is a **missing-data** result, not a
  strategy result. Fix the quote feed before drawing exit conclusions.

`policyResults` replays each trade's recorded tape under alternative exit rules
with **entries held fixed**, which is what isolates the exit question. A stop
and a target touched within the same sample resolve against the trade, since
assuming the favourable one is how a backtest flatters itself. Trades with no
usable tape are excluded from both the policy total and `deltaVsActual`, so the
comparison never mixes denominators.

### 16d. Admin user support + safe purge

All `@Roles(Role.Admin)`. Prefixed `/api/v1/subapps/schwab`.

| Method | Path | Body | Effect |
|--------|------|------|--------|
| GET | `/admin/users/:userId/purge-preview` | — | Counts + `canPurge` / `blockReason` (refuses non-strikedesk / CBC/OBL rows) |
| POST | `/admin/users/:userId/export` | — | Email CSV attachments via Resend (profile + bot + PnL). No deletes. |
| PATCH | `/admin/users/:userId/lock` | `{ locked: boolean }` | Toggle `users.is_locked` |
| POST | `/admin/users/:userId/sign-out` | — | Delete `refresh_tokens` for that user |
| POST | `/admin/users/:userId/disconnect-schwab` | — | Delete `schwab_tokens` only (PnL by account hash kept) |
| POST | `/admin/users/:userId/resend-verification` | — | Resend verify email (no-op message if already verified) |
| DELETE | `/admin/users/:userId` | `{ confirmEmail, emailExport? }` | Optional CSV email first (abort if send fails); then PnL-by-hash + refresh tokens + `users` (cascades bot + schwab_tokens) |

CSV: UTF-8 with BOM, one file per table, Excel/Numbers friendly. Never emails passwords or OAuth secrets.


### 16e. Self-serve account deletion requests

Basic (and admin) users can request deletion; admins fulfill with the same purge as §16d.

| Method | Path | Who | Body | Effect |
|--------|------|-----|------|--------|
| GET | `/account/deletion-request` | signed-in | — | Latest request for caller, or `null` |
| POST | `/account/deletion-request` | signed-in | `{ reason?, emailExport? }` | Create `pending` (one pending per user) |
| DELETE | `/account/deletion-request` | signed-in | — | Cancel own `pending` |
| GET | `/admin/deletion-requests?status=` | admin | — | List requests (optional status filter) |
| POST | `/admin/deletion-requests/:id/reject` | admin | `{ note? }` | Mark rejected |
| POST | `/admin/deletion-requests/:id/fulfill` | admin | `{ emailExport? }` | Run §16d purge for that user (confirm email from DB); mark fulfilled |

Table: `schwab_account_deletion_requests` (unique pending per `user_id`). FE: Settings → Delete account; Admin → Deletions tab.

## 17. New desk contract (2026-12-22)

### 17a. Expirations out to 120 days

`GET /market-data/expirations?symbol=` returns every listed expiration from today through 120
calendar days out (it returned the nearest 10). Same shape: `{ symbol, expirations: string[], asOf }`.
`GET /market-data/chain?expiration=` accepts any date in that list. Nest keeps the list per symbol
for five minutes.

### 17b. Up to four option chart streams

`subscribe-option-chart` now takes the whole list of contracts to chart, one per open position:

```ts
// client -> server
{ symbols: string[] }        // replaces the list; [] stops all; at most 4 are kept
{ symbol: string | null }    // older form, still accepted: a list of one, or none
// ack
{ status: 'ok' | 'error'; symbol: string; symbols: string[]; message?: string }
```

Contracts already streaming are left running; only the difference is sent to Schwab. Each
`chart-candle` with `assetType: 'OPTION'` carries its own `symbol`, so the desk routes candles by
that field.

### 17c. Stops that rest until cancelled

`POST /orders/fast-execute` accepts `duration?: 'DAY' | 'GOOD_TILL_CANCEL'` (default `DAY`). A
MARKET order is always `DAY`. `GET /orders/working` now returns open orders entered on earlier
days too (it looked back to midnight only), so a stop placed last week is drawn after a reload.
Nest asks Schwab for 125 days of orders and drops to 59 days when Schwab refuses the longer
window. `order-update` also covers those older orders: they are found once a day and re-read on
every fifth poll.

### 17d. UP & DOWN

One amount, split in half, buys a call and a put that expire today. Each side takes the closest
out-of-the-money strike its half buys. Cost per contract is ask x 100 plus the $0.65 commission.
A strike with no bid is skipped.

`GET /orders/up-down/plan?symbol=SPY&amount=100`

```ts
{
  symbol: string
  expiration: string            // today, New York, YYYY-MM-DD
  amount: number
  half: number
  commissionPerContract: number
  underlyingPrice: number | null
  levels: Array<{
    level: number               // 0 = Nearest, then up to 3 more
    label: string               // 'Nearest' | '+2' | '+2 / +3' (call / put strikes past nearest)
    call: UpDownLeg
    put: UpDownLeg
    totalCost: number
    contracts: number
  }>
  reason: string | null         // why `levels` is empty
  asOf: number
}
// UpDownLeg
{
  side: 'CALL' | 'PUT'; symbol: string; strike: number; bid: number; ask: number
  quantity: number; costPerContract: number; cost: number
  strikesFromMoney: number; strikesPastNearest: number
}
```

A level after Nearest is the next strike where that side buys more contracts than the level
before it. The sides step out independently; a side with no further step stays on its last one.

`POST /orders/up-down`

```ts
// request: the legs of the chosen level, priced at the ask shown
{
  accountHash: string
  symbol: string
  amount: number
  legs: [{ symbol: string; quantity: number; price: number }, { ... }]  // one call, one put
}
// response, after both sides are filled or given up on (up to 5 s)
{
  status: 'FILLED' | 'PARTIAL' | 'NONE'
  symbol: string; amount: number; half: number
  legs: Array<{
    side: 'CALL' | 'PUT'; symbol: string
    requestedQuantity: number; filledQuantity: number
    averageFillPrice: number | null
    cost: number                // premium plus commission on what filled
    lastLimit: number
    orderIds: string[]
    status: 'FILLED' | 'PARTIAL' | 'UNFILLED' | 'REJECTED'
    message: string | null
  }>
  totalCost: number
  receivedAt: number; acceptedAt: number; finishedAt: number
}
```

Nest refuses the order (400) unless there is exactly one call and one put on `symbol`, both expire
today, and each side's `quantity x (price x 100 + 0.65)` is inside half of `amount`. It answers 409
while the bot has the desk. Both sides go out together as limits at `price`. A side still open
after 0.7 s is checked against the current ask: when the ask is higher and still inside the half,
its order is cancelled and sent again at that ask for as many contracts as the half still buys.
After 5 s anything unfilled is cancelled. Fills arrive on `order-update` and `account-snapshot` as
they happen. The Sim lane does not call this endpoint; it fills the planned legs at the ask on the
desk and counts the same commission.

## 18. Staying signed in (2026-12-23)

Two logins are involved. The desk signs in to this backend, and this backend
holds each user's Schwab login. Both were ending early.

### 18a. Desk sign-in (`/api/v1/authentication/*`)

No request or response shape changed.

- A refresh token lasts 30 days. Each `refresh-tokens` call returns a new one
  good for a fresh 30 days, so a desk opened once a month stays signed in.
  `JWT_REFRESH_TOKEN_TTL` below 30 days is raised to 30 days. The default
  used to be 24 hours, the same as production's access token. Where that
  default applied the two expired together, nothing was left to renew with,
  and the session ended a day after sign-in.
- One refresh token per signed-in device, up to 10 per user. Past 10 the
  device that renewed longest ago is dropped. Signing in on a second device no
  longer ends the first.
- A refresh token that has just been exchanged is accepted again for 60
  seconds. Two tabs, or a socket reconnect and a REST call, that send the same
  token at the same moment are both renewed.
- `refresh-tokens` answers `401` only when the token itself is refused:
  expired, signed out, replaced more than 60 seconds ago, or the account may
  no longer sign in. **Sign the user out on a `401` from `refresh-tokens` and
  on nothing else.** A network error, `429` or `5xx` means the session is
  still good: keep it and try again.
- `POST /authentication/sign-out` ends the calling device's session only.
  Locking a user, admin force sign-out and deleting a user still end every
  session.
- Access tokens carry a new claim, `sid`. It names the device's session for
  sign-out. Nothing on the frontend needs to read it.

### 18b. Schwab login (`GET /auth/status`)

```ts
{
  connected: boolean
  expiresAt: string | null     // when the 30-minute access token ends, not the login
  accountHash: string | null
  reauthBy: string | null      // NEW: when Schwab ends this login
  lastRefreshError: { at: string; message: string } | null   // NEW
}
```

- Schwab ends a login 7 days after the user went through its consent screen.
  Refreshing does not extend it and there is no longer option. `reauthBy` is
  that date. It is `null` when not connected, and for a login authorized
  before 2026-12-23, whose start was never stored: reconnect once and it is
  known from then on.
- `connected` is `true` while a login is stored. It turns `false` when the
  backend gives up on it, not when `reauthBy` passes.
- One refused refresh no longer removes the login. It is retried a minute
  apart and removed after three refusals in a row over at least two minutes,
  or at the first refusal once `reauthBy` has arrived. During the retries
  Schwab-backed calls answer `503` with `Schwab refused to renew the login`.
- `lastRefreshError` is the most recent refresh problem that nothing has
  cleared since, with Schwab's status and error text. After the backend gives
  up it says why: `connected: false` with a `lastRefreshError`.
- Every connect, refusal, failed refresh, recovery and give-up is written to
  `schwab_auth_events` (user, kind, Schwab's error text, time; no tokens),
  kept 60 days.

## Changelog

- **2026-12-23 (staying signed in)**: Refresh tokens last 30 days, one per device, and a just-replaced one is accepted for 60 seconds. `refresh-tokens` answers `401` only for a refused token, so sign out on that and nothing else. `sign-out` ends the calling device only. `GET /auth/status` adds `reauthBy` (Schwab's 7-day date) and `lastRefreshError`. One refused Schwab refresh no longer removes the login. See section 18.
- **2026-12-22 (new desk)**: expirations out to 120 days; `subscribe-option-chart` takes up to four contracts; `fast-execute` accepts `duration` for stops that rest until cancelled and `GET /orders/working` reaches back past today; `GET /orders/up-down/plan` and `POST /orders/up-down` (section 17).
- **2026-12-22 (order speed)**: `POST /orders/close` cancels the working stop and sells in one call. Nest caches each user's linked accounts for five minutes, so an order is one Schwab round trip where it was two. Order responses add `receivedAt` and `acceptedAt`. A just-placed order is read every 300 ms until it is final, then `order-update` and `account-snapshot` go out at once.
- **2026-11-02 (Saturday search before a pull request)**: `yarn bot:backtest --from` requests one `etDateKey` at a time. A wide fixture URL was crashing the dyno. The Saturday job replays the trainer the same way, holds out the last two sessions, and writes `bot_search_ledger` even when nothing wins. It does not start the review agent on a week no candidate beat the book. A merged proposal still applies the six sell numbers to both bots. A winning rule list, cooldown, or entry-window end (`11:00`, `12:00`, `13:00`) is written to the trainer only. No new desk route.

- **2026-11-06 (quote budget)**: `GET /market-data/*` allows 180 requests a minute. The previous 60/min cap was answering the open-position quote poll with 429, so the desk had no bid and no P&L.
- **2026-11-06 (named option quotes)**: `GET /market-data/chain` with `symbols` quotes those OSI contracts directly. Far strikes are no longer dropped by the 16-strike ATM window.
- **2026-11-06 (chain strikes All)**: `subscribe-underlying` and `GET /market-data/chain` accept `strikeCount: 0` for All listed strikes that day. The Settings chips add All beside 8–32. The streamer uses a wide window; the REST chain omits Schwab's strikeCount filter. Trainer entry chain stays 16.

- **2026-10-26 (manual desk follows its own underlying)**: The symbol in Settings is the manual chart and option chain. While the house trainer holds the shared socket, the desk does not send `subscribe-underlying` for a different ticker. It loads that chart with `GET /market-data/price-history` and that chain with `GET /market-data/chain`. The trainer's feed is unchanged. No new route.

- **2026-10-26 (trainer replay)**: `GET /bot/fixture` accepts `underlying=SPY|SPX|SPXW` and returns that chain only. Each snapshot includes `underlying`. `yarn bot:backtest` replays the trainer: SPXW chain, 15-second bars built from that chain's spot, and the shared profit-lock ladder. The stored 1-minute bars stay SPY and are not the trainer's signal. No desk route change.

- **2026-10-14 (manual quote pin)**: No new route. A watching user's long options are pinned on that user's streamer session, so a ladder recenter does not drop the bid. The pin goes away when the position is flat, and it does not unpin a contract the bot still holds.

- **2026-10-14 (desk sim on the server)**: `POST /pnl/paper-fills` and `GET /pnl/paper-fills` store the desk sim tape per user (no Schwab account required). Idempotent on the client fill id. `GET /pnl/orders`, `/pnl/trades`, and `/pnl/insight` include `MANUAL_PAPER` rows. Calendar books `manual_paper` and `all` add those closes. Not mixed into Schwab equity or deposits. Exit is `SELL`, `FLATTEN`, or `STOP`.

- **2026-10-14 (user calendar, trainer stays admin)**: History opens the same calendar for the signed-in user. `book=trainer` is refused unless that user is `SCHWAB_OWNER_USER_ID`. `includeTrainer=1` adds the trainer square to `book=all` for that owner only. Every other account, and History, omits the trainer. Other books still return `wired: false`. Notes stay one journal per user.

- **2026-10-14 (trainer calendar)**: `GET /bot-v2/calendar?month=YYYY-MM&book=trainer|manual_live|manual_paper|bot_live|bot_paper|all` returns a Monday–Friday month. Each day, week, and the month carry `pnl`, `startEquity`, `added`, and `percent` (null when the starting balance is not known). `empty` days are before the first trainer close, or in the future, and are not $0. `GET /bot-v2/calendar/day?date=YYYY-MM-DD&book=...` returns that day's closes. `PUT /bot-v2/calendar/notes` body `{ grain: day|week|month, periodKey, text }` saves one note per user per period (blank text deletes it). Week keys are the Monday `YYYY-MM-DD`. Books other than `trainer` return `wired: false` and no fills. The first calendar read while the trainer is flat writes one `BASELINE` row (`amount` 0, not cash added). `POST /bot-v2/reset` writes a `TOP_UP` for the gap to $10,000 when that gap is not zero. Past days stay in dollars until the session after that baseline. An open trade's unrealized dollars are added on the screen only.

- **2026-10-14 (entry strategy on the open trade)**: `openPosition.strategies` is the list of rules that agreed on the fill. Both bots already store it on the position. The progress bar labels it while a trade is open. Not a new field.

- **2026-10-10 (shared sell rule)**: Both bots sell on the same return-on-cost ladder. `GET` and `PUT` for `/bot/settings` and `/bot-v2/settings` include `lossCutPct` (default 12), `protectArmPct` (8), `protectFloorPct` (2), `givebackPct` (6), `tightFromPct` (20), and `tightGivebackPct` (4). The old premium stop, premium target, and trail percents stay stored and are no longer what either bot sells on. Saturday's merged settings patch copies those six numbers onto both the trainer row and the desk bot row.

- **2026-10-07 (trainer expiration mode, default 0DTE)**: `PUT /bot-v2/settings` accepts `expirationMode` `0DTE` (default) or `1DTE`. `1DTE` buys the next listed expiration after today and still flattens at `hardFlattenTime` the same session. A missing later date writes `SKIP` `NO_EXPIRATION` at most once a minute. `ENTRY` payload adds `expiration` (YYYY-MM-DD) and `expirationMode`. The book key stays `v2|SPXW|15` for 0DTE and becomes `v2|SPXW|15|1DTE` when that mode is on. The owner's row stays `0DTE`. The personal bot is unchanged. Not a status field.

- **2026-10-07 (trainer trend gate, cooldown back to 2, last-hour cut)**: A trainer entry must lean the way the session is leaning: calls only when spot is above session VWAP (9:30 ET typical-price / volume VWAP on 1-minute bars), puts only when below. Under ten session minutes the gate stays open. Index bars with no volume fall back to the mean of (H+L+C)/3. A blocked signal writes a `SKIP` event with reason `AGAINST_TREND` (payload `direction`, `bias` UP/DOWN, `vwap`, `spot`, `strategies`), at most once a minute. The owner's trainer `cooldownMins` is 2 and `tradeWindowEnd` is 14:45 ET (no new entries in the last hour). A manual supervisor stand-down holds for the rest of that session. Not a new field.

- **2026-10-07 (time stop gives a green trade a second look)**: With `useTimeStop` on, after `timeStopSeconds` a trainer trade whose bid is under breakeven (fill plus the round-trip commission) still exits `TIME_STOP` at once. A bid that is above breakeven but under fill × 1.02 is held until twice `timeStopSeconds`; each new bid high after that pushes the deadline out to one more `timeStopSeconds` from that high, to a hard cap of three clocks from the fill. A bid at +2% or more is never clocked out. The open position stores `peakAt` (ms) beside `peakBid` on the server; it is not on `/bot-v2/status`. No new API fields.

- **2026-10-07 (trainer profit lock, no cooldown)**: Trainer trades exit on a fixed return-on-cost ladder, measured off the bid net of the $1.30 round trip: stop at −12% until the trade has been up +8%, then the stop locks +2% and follows the peak 6 points behind (4 points behind above +20%). No fixed target; `PREMIUM_TARGET` is off for the trainer. Exit reasons stay `PREMIUM_STOP` (ladder floor) and `TRAIL_STOP` (locked stop). The trainer ignores `premiumStopPct`, `premiumTargetPct`, and the `trail*` settings; those still drive the personal bot. `GET /bot-v2/status` `levels.stopPremium` is the live ladder stop and `position.peakBid` is the peak it follows. The owner's trainer `cooldownMins` is 0. After a losing `PREMIUM_STOP` the same direction waits 60 seconds; three losing stops in a row pause entries for 10 minutes and log a `SKIP` event with reason `STOP_STREAK_PAUSE`. Both brakes are in memory and reset on a dyno restart. No new fields.

- **2026-10-06 (supervisor retries a missed arm)**: If the 9:45 ET arm stands back down because the Schwab quote stream is not connected, the supervisor tries again on the next minute instead of treating the day as already armed. Not a new field.

- **2026-10-05 (trainer exits on the option, one contract)**: New trainer trades do not set an index stop or index target. They exit on the premium stop, the premium target, the trail, or the time stop. The trainer buys at most one contract. The personal bot's index exits are unchanged. Not a new field.

- **2026-10-05 (desk chain strike count)**: `subscribe-underlying` accepts optional `strikeCount` of 8, 12, 16, 24, 32, or 0 (All). The desk ladder recenters to that many strikes. Omitted, it stays 16. The trainer's own entry chain is unchanged.

- **2026-10-02 (trainer time-stop and ORB cross)**: `PUT /bot-v2/settings` accepts `useTimeStop` (default false) and `timeStopSeconds` (default 180). When on, a trainer trade still under +2% after that many seconds exits `TIME_STOP`. New strategy id `ORB_5M_CROSS` fires only on the bar that leaves the opening range. `ORB_5M` is unchanged. A one-time server job after 4:00 PM ET on 2026-10-02 saves the owner's trainer as SPXW, 15-second bars, scale-out, risk-at-stop at $800, the time-stop, and `ORB_5M_CROSS`, once that trainer is flat. Monday's arm is the first session on those settings. Saturday reviews one book at a time (`v2|SPY|60` or `v2|SPXW|15`).

- **2026-10-01 (Saturday review reads the trainer)**: The weekly dossier, skip census, and 09:20 settings apply use `bot_v2_trades`, `bot_v2_events`, and `bot_v2_settings`. The trainer writes a bid sample to `bot_trade_tape` about every 5 seconds while a position is open (`tradeKey` is `symbol-openedAt`). Each `timeOfDay` bucket adds `exits` (reason, trades, net P&L) beside `strategies`. New closes store `strategies` on `bot_v2_trades`. Not a desk field.

- **2026-10-01 (weekend dossier splits each clock window by strategy)**: Saturday `timeOfDay` buckets stay 30-minute ET entry windows. Each bucket now includes `strategies` (same shape as `strategyPerformance`: strategy, direction, trades, wins, net P&L, win rate), so one rule can show a win in one window and a loss in another. Not a desk field.

- **2026-10-01 (trainer today is the whole ET session)**: `GET /bot-v2/status` `todayBotPnl` and `tradesToday` are the sum and count of `bot_v2_trades` closed since midnight America/New_York. `paperEquity` stays the lifetime ledger. `GET /bot-v2/trades` is still the newest rows only (the trainer page asks for 20) and feeds the recent-closes list, not the day total. Not a new field.

- **2026-09-30 (trainer watch shows the live trade meter)**: Admin → Trainer renders the same open-trade panel as the desk (percent to stop or target, bid, unrealized, trail). It listens to `option-ticks` and `underlying-price` and does not emit `subscribe-underlying`. `GET /bot-v2/status` `openPosition.peakBid` / `stopPremium` now survive the trainer heartbeat instead of being replaced by the last saved row.

- **2026-09-30 (house trainer is separate from each user’s bot)**: `POST /bot/mode` with `BOT` works again for every signed-in user. Boot no longer parks champion rows. While that user’s house trainer (`bot_v2_state.mode = BOT` and `running`) holds the Schwab feed, the same login’s `POST /bot/mode` `BOT` returns `409` and the trainer stays up. A flat personal bot is parked when the trainer arms; an open personal position blocks the trainer arm instead of being abandoned. The trainer no longer stands itself down because the personal bot is `BOT`. The daily supervisor still arms and stands down only the owner’s V2 trainer, and its reconcile no longer kills the personal bot. Desk Bot, settings, and Logs call `/bot/*` again (paper and live). Admin watches the trainer on `GET /bot-v2/status`, `GET /bot-v2/events`, `GET /bot-v2/trades`, and edits it with `GET|PUT /bot-v2/settings`.

- **2026-09-30 (V2 replaces the champion paper bot)**: `POST /bot/mode` with `BOT` returns `409` `CHAMPION_RETIRED`. Boot parks any champion row still in `BOT` to `MANUAL`. The desk Bot page and Logs call `/bot-v2/*`: `POST /arm` `{ confirmPaper: true }`, `POST /stop`, `GET /status` (includes `equity`, `settledCash`, `openPosition.source = BOT_PAPER`), `GET|PUT /settings` (desk settings shape; daily loss and profit halts are not on this bot), `GET /events?limit&beforeId`, `POST /reset` (paper ledger back to $10,000, refuses while a position is open). First `GET /settings` copies the champion row once (`seeded_from_champion`) and leaves `useRiskAtStop`, `useScaleOut` false, `signalBarSeconds` 60, `botUnderlying` SPY. The daily supervisor arms and stands down V2. Nightly reports from this date count `bot_v2_trades` only and do not overwrite an older champion report that has no V2 trades. `GET /bot-v2/status` still includes `championMode`.

- **2026-09-29 (Bot V2 paper module, not the champion)**: New routes under `/api/v1/subapps/schwab/bot-v2`. `GET /status`, `GET /settings`, `PUT /settings`, `POST /arm` (`{ confirmPaper: true }`), `POST /stop`, `GET /trades`. Own tables (`bot_v2_settings`, `bot_v2_state`, `bot_v2_trades`, `bot_v2_events`). Off until armed. Paper only — there is no live lane. `409` `CHAMPION_OWNS_FEED` if champion `mode` is `BOT`. New settings, all defaulted so a new row does not change size or product: `useRiskAtStop` false, `maxRiskUsd` 200, `signalBarSeconds` 60 (or 15), `useScaleOut` false, `botUnderlying` `SPY` or `SPXW`. `/ES` is rejected. Tick exits listen in-process for the open symbol. A scale-out is its own trade row with `exitReason` `SCALE_OUT`. `configVersion` starts `v2|{underlying}|{barSeconds}|`. Champion `POST /bot/*` is unchanged. Panic stays `POST /orders/flatten` and `POST /orders/reverse`. Not deployed until this Nest tree ships.

- **2026-09-29 (open P&L keeps the fraction of a cent)**: `positions[].dayProfitLoss` prefers Schwab `longOpenProfitLoss` / `shortOpenProfitLoss`, and `averagePrice` is backed out of `marketValue − that gain` so a penny-rounded `averagePrice` cannot invent the open result. Tax-lot average is the fallback. Still not `currentDayProfitLoss`. `equity` and `dayStartEquity` prefer liquidation value, so Day P&L includes an open option. No new fields. The position row prints option premiums to 4 decimals, cost, percent versus cost, and an exit figure off the live bid (ask for a short).

- **2026-09-29 (paper training keeps trading)**: Paper reset default is **$10,000** (minimum reset still $5,000). Paper no longer halts on daily loss or profit targets, and `minEquityThreshold` is **0** on the paper lane (live stays **$5,000**). `POST /bot/unlock` and a paper reset clear an existing paper `MAX_LOSS_*` / `PROFIT_TARGET_*` lockout and re-arm. Live loss/profit halts and `RECON_MISMATCH` still **409** until the next day. Per-trade stops are unchanged. The paper heartbeat also drops a leftover paper money lockout so a bot already stuck after a red day resumes once this tree ships.

- **2026-09-29 (rapid scalp review, not a live mode)**: The Saturday dossier and the nightly report include `rapidScalpReplay`: the same recorded entries rescored at a fee-aware exit of about 1% of cost, or the 25% premium stop if that prints first. It does not add trades a shorter cooldown would have opened. The desk shows the switch disabled. No new settings field.

- **2026-09-29 (trail locks a small gain)**: Suggested settings arm the trail at **+8%** and lock **+5%** on every tier (`trailPct` unchanged: 15, MICRO 12). A trade that is up 8% no longer rides back to the fill-time stop. Not a new field. Apply suggested still replaces the whole patch, including `strategiesEnabled`. The live paper row is updated directly so today's extra strategies stay on.

- **2026-09-28 (bot feed lock)**: While bot `mode` is `BOT`, `subscribe-underlying`
  cannot leave `SPY`. The desk underlying is manual-trading only. The bot pins
  the shared session to `SPY` when Bot mode turns on and on heartbeat, and
  clears the lock on `MANUAL`. No new REST field. Not deployed until this Nest
  tree ships.
- **2026-09-28 (admin capital marks)**: `GET /bot/admin/capital-events` lists the
  owner's paper top-ups (floor resets and manual resets), newest first. The
  admin curve sums session net P&L and marks these so a refill is not drawn as
  a gain. Additive.
- **2026-09-28 (strategy layer — additive settings fields)**: `strategiesEnabled` may now
  include `VWAP_ROLLING_100`, `VWAP_REVERSION`, `ORB_RETEST`, `EMA_MOMENTUM`, and `RANGE_FADE`.
  Only `VWAP_PULLBACK` and `ORB_5M` are on by default. The desk settings page lists all seven
  and a save writes the full array. Storage is one `strategies_enabled` jsonb column instead of a boolean per strategy.
  `GET`/`PUT /bot/settings` also carry `minStrategyAgreement` (integer, default 1). Existing
  `combineMode` still works and writes that integer. The candle buffer keeps the whole ET
  session instead of the last 100 bars, so `ORB_5M` no longer goes silent after 11:10 and
  `VWAP_PULLBACK` is session VWAP again. No socket change.
- **2026-09-28 (weekly strategy review — no FE contract change)**: The Saturday
  improvement job now builds a research dossier and launches a cloud agent that
  may change strategy logic, not only settings. **No existing REST or socket
  shape changed**, so the desk needs no work. Two things are new server-side and
  noted here only so the FE does not rediscover them as surprises:
  `GET /bot/fixture?from=&to=` returns recorded SPY bars and option-chain
  snapshots for offline replay — it is **not** JWT-guarded, takes a bearer
  `BOT_FIXTURE_TOKEN`, is disabled unless that variable is set, and exposes only
  market data (no account, order, position or P&L). The chain recorder now
  samples 40 strikes every 5 seconds with `spot` and `option_ask` populated, so
  `bot_chain_snapshots` grows roughly 10 MB per session and ages out to S3 after
  90 days. A new settings column may appear in a future `bot(improve):` PR; when
  one does, it lands here first and the desk control follows separately.
- **2026-09-28 (dead Schwab grant is not "Connected")**: `stream-status.reason` is set when the stored refresh token is revoked, including the nested `unsupported_token_type` body seen in prod that morning. The desk shows Reconnect instead of Stale and refetches `/auth/status`. Resync does not repair it. A successful reconnect clears the cached account hash so a different Schwab account is not kept in memory.
- **2026-09-25 (fast-scalp Apply suggested + settings history)**: James only taps Apply
  suggested — retuned `bot-suggested-settings` toward fast small scalps and restored trail
  aggressiveness toward the original design. **Suggested / entity defaults (COMFORTABLE):**
  `premiumTargetPct` **22** (was 40), `trailArmPct` **20** (was 10), `trailMinLockPct` **0**
  (was 5, breakeven-only), `cooldownMins` **2** (was 5), `targetAtrMult` **1.8** (was 2.5);
  MICRO: arm 15 / target 18 / stop 20. Trail stays **on**. Migration
  `1789100000000` changes column defaults only (does **not** UPDATE existing rows or touch
  `bot_trades` / tape / reports) — operator must re-click **Apply suggested** after deploy.
  **New:** durable `bot_settings_snapshots` + `GET /bot/settings/history`,
  `POST /bot/settings/apply-suggested`, `GET /bot/admin/settings-history`. PUT may send
  `source: 'suggested'|'manual'`. Analyzer trail grid uses stop 25% / target 22% / arm 20|25%.

- **2026-09-23 (FE repo rename + v0.1.0)**: GitHub FE repo target slug `JCWoodworker/strikedesk` (was `schwab-0dte-spy-trader`); preferred local path `/Users/jc/strikedesk`; FE `package.json` version `0.1.0` + Keep a Changelog. No REST/socket contract change. CORS / `FRONTEND_URL` already `strikedesk.netlify.app`.

- **2026-09-22 (self-serve deletion requests)**: Users can request account deletion from Settings; admins list/reject/fulfill via `/admin/deletion-requests` using the §16d purge. See §16e.

- **2026-09-22 (admin user support + safe purge)**: Admin Users gained export (Resend CSV), lock/unlock, force sign-out, disconnect Schwab, resend verification, purge-preview, and hard-delete with optional pre-purge email. See §16d. No proactive account wipes.

- **2026-09-21 (trailing profit ratchet — new settings + event type, off by default)**:
  A fill-time stop never moves, so a trade 65% of the way to target was still exposed back to
  `entry × (1 − premiumStopPct/100)`. Live case: SPY 769 CALL ×7 at 0.92, bid 1.16, stop 0.69 —
  $329 of open profit at risk for the remaining $90.
  **Settings:** `useTrailStop` (default **true**), `trailArmPct` (10, `@Min(5)`), `trailPct` (15),
  `trailMinLockPct` (5). Floor is `max(peak trail, breakeven, minLock)`; stop capped one cent
  below peak. `updateSettings` rejects `trailMinLockPct >= trailArmPct`.
  **`openPosition`:** adds `peakBid`, `trailArmed`, `initialStopPremium`, `stopPremiumSource`.
  `stopPremium` is now the *live* level and rises once armed; `initialStopPremium` preserves the
  fill-time plan.
  **`openPositionValue`:** derived capital picture (cost/commissions/mark/net P&L/MTM equity);
  never persisted; `paperEquity` stays realized-only.
  **New exit reason** `TRAIL_STOP`; **new event type** `STOP_RAISED`
  (migration `1789000100000`, `ALTER TYPE bot_events_type_enum ADD VALUE`). Settings columns in
  `1789000000000-addBotTrailStopSettings` (includes `trail_min_lock_pct`).
  The ratchet runs on the streamer tick path but persists only on the heartbeat, deliberately
  keeping Postgres off the 50ms flush — see the trailing-stop section above for the consequences.
  Analyzer models peak trail without floors (slightly pessimistic). Also pins the bot's open
  contract into the option subscription so an ~8-strike move can no longer unsubscribe the very
  quote the soft-exit loop reads.
  **Frontend note:** a ratcheted `stopPremium` sits *above* `entryPrice`, which inverts progress
  math written for a stop below entry — measure from `peakBid` when `trailArmed`.

- **2026-09-21 (bot streamer holds — reliability fix, no contract change)**:
  Root cause of a live incident: `SchwabStreamerPool` sessions were only ever
  acquired by `OptionsGateway` on browser tab connect; `BotEngineService` only
  `peek()`ed. An unattended armed bot (daily paper supervisor) had no data
  unless a tab happened to be open, and closing the last tab tore the feed
  down mid-position — the socket-loss check saw `disconnectedForMs: null`
  (worse than a disconnect) and force-flattened immediately. Confirmed in
  `bot_events`: entry at 14:01:51 ET, `SOCKET_LOSS` flatten at 14:01:59 ET, no
  actual Schwab outage. `acquire`/`release` now take an optional
  `holder: 'socket' | 'bot'` (default `'socket'`, gateway call sites
  unchanged) and refcount — a session survives until every holder releases.
  `BotEngineService.reconcileStreamerHolds` holds a `'bot'` session for every
  `mode === BOT` user every heartbeat tick, self-healing after a restart.
  `bot-streamer-hold.util.ts` has the pure acquire/release diff, tested in
  isolation. No REST/socket shape changed.
- **2026-09-21 (hardening)**: No contract break for orders, quotes, or the
  socket. New `POST /authentication/sign-out` (Bearer, no body, returns
  `{ message }`) revokes the caller's refresh row; refresh tokens are one row per
  user, so it ends every session for that account, and access tokens stay valid
  until expiry. Bearer tokens that are not access tokens are rejected on REST
  **and** the `/options` handshake: `isNonAccessTokenPayload` keys on
  `refreshTokenId` (refresh) or a non-`access` `purpose` (email-verify), so
  tokens issued before the new `purpose: 'access'` claim keep working and no live
  session dropped. `UserThrottlerGuard` keys rate limits on the caller rather
  than `req.ip` — every request reaches these dynos from one Heroku router
  address, so the stock tracker let any client consume the 120/min order budget;
  thresholds unchanged, and the guard moved from `ScrapersModule` to
  `AppModule`. `RolesGuard` re-reads role and `isLocked` via `UsersService`,
  which only runs on `@Roles` routes, leaving trading and market-data queries
  untouched; `UsersService.setLocked` now also invalidates the refresh row.
  Deleted the unauthenticated `RefreshTokensController`. `returnTo` validation
  and CORS share `getAllowedOrigins()`, which no longer merges the development
  list into deployed environments. Devtools HTTP is now development-only (the
  flag was inverted). `X-Content-Type-Options: nosniff` added; no Helmet CSP,
  since it would apply to the Handlebars `index` view. Joi now requires
  `JWT_SECRET`, `JWT_TOKEN_AUDIENCE`, `JWT_TOKEN_ISSUER`,
  `SCHWAB_TOKEN_ENCRYPTION_KEY` in preprod/prod — all four are already set on
  both dynos, and audience/issuer were deliberately not *changed*, since new
  values would invalidate every token in circulation.
- **2026-09-19 (signup sources)**: Shared `users.signup_sources text[]` tags which
  product(s) an account belongs to. Strikedesk FE stamps `strikedesk` on
  sign-up / sign-in / Google. `GET /admin/users` filters to
  `'strikedesk' = ANY(signup_sources)` so cuttingboard (and other) accounts no
  longer appear in the Strikedesk admin panel. Google audience allowlist also
  accepts `GOOGLE_CLIENT_ID_STRIKEDESK`.
- **2026-09-18 (tenant isolation)**: `/pnl/*` reads authorize from the caller's
  `schwab_tokens` row. No token → empty history (never another user's ledger).
  A leftover `accountHash` query param is ignored unless it is that user's
  persisted hash or their live Schwab `listAccounts` set. FE History/positions/
  working-orders/bot query keys are scoped by Nest user id and only fetch when
  the selected hash belongs to that user.
- **2026-09-18**: Added section 15 — `/bot/admin/*` owner-only control plane, and the
  nightly analyzer. Analyzer ships before the corpus exists: it runs from day one and
  reports `readinessLevel: insufficient` (skipping the counterfactual grid) until the
  cumulative trade count clears 30, so an empty report is by design and a *missing*
  report is the real signal. New table `bot_daily_reports` keyed `(user_id, et_date_key)`
  so re-runs replace a day. FE gained `ReportViewer` on `/admin`.

- **2026-09-17 (bot status telemetry for the desk's Bot Status panel)**: `GET /bot/status` adds
  `dayStartEquity` (lane-aware; paper had no other source for the `%`-of-day-start gates),
  `cooldownUntil`, and `premiumWatchOk` — the last one exposes a real safety gap: when neither
  the stream nor the throttled REST fallback yields an option bid, the premium soft-stop is not
  evaluated while the underlying stop still is, and nothing surfaced that. `openPosition` gains
  `openedAt`, `entryUnderlying`, `direction`, `atrUsed` (jsonb column — no migration); the
  soft-exit and close paths now prefer `openPosition.direction` over `lastSignal.direction`.
  `selectContract` gained `selectContractDetailed`, so `SKIP / NO_CONTRACT_MATCH` carries
  `chainSize`, `rightMatches`, per-filter `rejects`, nearest-miss `best`, and the `filters` in
  force — previously the most likely reason a real signal produced no trade was indistinguishable
  from a broken bot. Frontend consumes all of this in a new bot-mode Bot Status panel. Note for
  future contract edits: the desk had been reading `premiumStop`/`premiumTarget` while this
  backend has always sent `stopPremium`/`targetPremium`, so bid stop/target silently never
  rendered — the field names are now documented above.
- **2026-09-17 (frequent entries: ANY combine + two-sided defaults)**: Added
  `combineMode: 'ANY'` (OR — first enabled strategy signal fires). Default is now **ANY**
  (was CONFIRMING-only). Defaults also flip to calls+puts capability/preference, window
  start **09:30**, cooldown **5m**. Migration updates the live settings singleton.
  NO_SIGNAL reasons: `ANY_NO_SIGNAL` vs `CONFIRMING_NO_AGREEMENT`. Desk Basic settings
  expose ANY vs CONFIRMING toggle.
- **2026-09-17 (paper mimics live: shared $5k floor + $6k paper reset)**: Paper and live now
  share the same **$5,000** min equity. Bot-paper ledger defaults to **$6,000**;
  `POST /bot/paper/reset` resets equity/settled/day-start (refuses with open paper position).
  `GET /bot/status` always includes `paperEquity` / `paperSettledCash`. Migration resets the
  existing paper singleton to $6,000 when no open BOT_PAPER position.
- **2026-09-16 (BOT_LIVE $5,000 floor + settings Basic/Advanced)**: Lane-aware min equity —
  paper stays **$100**; BOT_LIVE arm (`POST /bot/live/enable`), lane-switch (`POST /bot/lane`),
  and entry gating require **$5,000** live equity. `GET /bot/status` adds `minEquityThreshold`
  alongside `minEquityOk`. `GET /bot/settings/suggested` adds `liveEligible` and a practice-only
  warning on MICRO/SMALL/STANDARD tiers. Frontend desk: dynamic equity badge; bot settings
  page split into Basic (strategies / directions / risk / trade window) + collapsed Advanced
  (filters + soft exits).
- **2026-09-09 (order rejection reason: `statusDescription`)**: Frontend reported `REJECTED`
  orders in the Order Log with no explanation. Schwab's `GET .../orders` (already polled by
  `OrderUpdatesService`) returns a human-readable `statusDescription` that this backend was
  dropping at every layer (mapper, gateway payload, DB, `/pnl/orders`). Added
  `statusDescription` to `WorkingOrder` / `OrderUpdate` / `OrderUpdatePayload` / the
  `GET /pnl/orders` row shape, persisted it on `schwab_order_history`
  (nullable `status_description` column, migration `1788550000000-addStatusDescriptionToOrderHistory`),
  and included it in `orderUpdateFingerprint` so a reason arriving on a later poll (Schwab
  doesn't always populate it same-tick as the status flip) still re-emits `order-update`. See
  section 4 and 10d.
- **2026-09-09 (fix: `dayProfitLoss` no longer Schwab's `currentDayProfitLoss`)**: Frontend
  reported a position showing **-$18** Open P&L despite bid == entry price. Root cause:
  `mapAccountPositions` passed through Schwab's `currentDayProfitLoss` field, which is the
  day's *realized + unrealized* result for that symbol — it silently includes any earlier
  same-symbol round-trip that day, not just the currently open lot. Changed to compute it
  directly: `marketValue - averagePrice * quantity * multiplier` (×100 for options), i.e. true
  unrealized on the open quantity only. Affects `GET /orders/positions` and the
  `account-snapshot` socket event's `positions[].dayProfitLoss` (section 4). The account-level
  "Day P&L" (`equity - dayStartEquity`) is unaffected.
- **2026-09-04 (multi-exp chain §11c)**: `GET /market-data/expirations` +
  `GET /market-data/chain?expiration=YYYY-MM-DD`. 0DTE socket unchanged; Nest
  caches chain polls (~750ms). Bot remains 0DTE-only. FE accordion unblocked.
- **2026-09-04 (premium soft-stop / ATR exits)**: In-position exits on option bid
  drawdown/target (`PREMIUM_STOP` / `PREMIUM_TARGET`) plus ATR-scaled SPY stops
  (`UNDERLYING_*`). Settings: `usePremiumStop`, `premiumStopPct`, etc. See
  audit soft-exits section + [`schwab-bot-lessons-learned.md`](./schwab-bot-lessons-learned.md).
- **2026-09-04 (lessons learned doc)**: First live fill post-mortem (SPY 0DTE 770C,
  manual close / RECON_MISMATCH) in
  [`schwab-bot-lessons-learned.md`](./schwab-bot-lessons-learned.md) — soft stop is
  SPY ±2 only; premium can bleed without exit.
- **2026-09-04 (email allowlist + user lock)**: Global IAM gate — only
  `auth_allowed_emails` may sign up/in (incl. Google); `users.is_locked` for admin
  disable. Bootstrap via `AUTH_BOOTSTRAP_ALLOWED_EMAILS`. Admin:
  `/authentication/allowed-emails`, `PATCH /users/:id/lock`. See section 0.
- **2026-09-04 (log browser on `GET /bot/events`)**: Envelope
  `{ items, nextBeforeId, nextAfterId, hasMoreOlder, hasMoreNewer }` plus query params
  `beforeId` / `afterId` / `type` / `lane` / `reason` / `q` / `from` / `to` (epoch ms).
  Deployed preprod **v423** / prod **v263** (`74fe780`). Details in
  [`schwab-bot-audit-and-suggested-settings.md`](./schwab-bot-audit-and-suggested-settings.md).
- **2026-09-04 (decision audit + explain + suggested settings)**: Expanded `bot_events`
  with `GATE_SKIP` / `NO_SIGNAL` / `OPERATOR_*` / `ERROR` + optional `payload` jsonb;
  30-day retention (no 500-row ring). Entry eval now logs why it did not trade.
  New `GET /bot/explain` and `GET /bot/settings/suggested` (equity tiers MICRO→COMFORTABLE).
  Full frontend writeup: [`schwab-bot-audit-and-suggested-settings.md`](./schwab-bot-audit-and-suggested-settings.md).
- **2026-09-04 (🐛 fix: `PUT /bot/settings` rejected `profitTarget*` aliases)**: Same
  `forbidNonWhitelisted` class of bug as `strategiesEnabled` — React desk was PUTting
  `profitTargetUsd` / `profitTargetPctDayStart` / `profitTargetPctCurrent` (form names)
  alongside the canonical `profitUsd` / `profitPctDayStart` / `profitPctCurrent` (GET echo),
  and Nest rejected the aliases with 400. DTO now whitelists the three aliases;
  `updateSettings` maps them onto the entity columns (alias wins when both are present so a
  form value isn't wiped by a null GET-shaped field in the same body). GET response shape
  unchanged (`profitUsd` etc.). See section 14b.
- **2026-09-04 (section 14b: CALL/PUT direction toggle + declared account capability)**: Added
  `directionsEnabled: ('CALL' | 'PUT')[]` (default `['CALL']` only) and operator-declared
  `canBuyCalls` / `canBuyPuts` (default `true` / `false`) to `BotSettings`. Schwab's account API
  does not expose options-approval level, so capability is asserted by the operator — not
  auto-detected. The strategy loop intersects preference ∩ capability before any chain lookup /
  order work and emits `SKIP` / `DIRECTION_DISABLED` when a signal is blocked (hiding a UI toggle
  alone is not enough). Migration `AddBotDirectionSettings1788456900004` adds the four boolean
  columns on `bot_settings`. Soften help copy that implied the bot always trades "calls or puts."
  See section 14b.
- **2026-09-04 (🐛 fix: no same-day recovery from a kill-switch lockout — new `POST /bot/unlock`)**:
  A real kill-switch test got permanently stuck (`lockout: true, lockoutReason: 'KILL_SWITCH'`)
  with `lane: 'BOT_LIVE'`/`liveArmed: true` and no way to resume same day — `/mode`/`/lane`/
  `/live/enable` don't clear a *live* lockout (they only defensively clear a stale *prior-day* one
  the engine's heartbeat would've caught anyway), so the only documented recovery was waiting for
  the next America/New_York trading day. Added `POST /bot/unlock` (`{}` body, same auth/rate limit
  as `/bot/kill`): clears the lockout + re-arms `running` immediately for **operator/precautionary**
  halts (`KILL_SWITCH`, `LIVE_DISABLED`, `HARD_FLATTEN_EOD`, `SOCKET_LOSS`) and emits `BotEvent
  { type: 'UNLOCK', reason: 'OPERATOR_UNLOCK' }`; deliberately still refuses (409) to clear
  risk-limit/reconciliation halts (max-loss, profit targets, recon mismatch) same-day, since
  auto-recovering from those needs a product decision, not a curl. Live-verified on preprod:
  kill → locked out → unlock → `lockout: false` same session. See "Clearing a lockout" under
  section 14 for the full contract + excluded-reasons list. 7 new unit tests
  (`bot-state.service.spec.ts`).
- **2026-09-04 (🐛 fix: `PUT /bot/settings` rejected contract fields `strategiesEnabled`/
  `combineMode`)**: Frontend reported `400 Bad Request` (`property strategiesEnabled should not
  exist`, `property combineMode should not exist`) saving settings from the React desk — a real
  backend bug, not a frontend issue. Root cause: `UpdateBotSettingsDto` only ever exposed the two
  *internal* boolean flags (`vwapPullbackEnabled`/`orb5mEnabled`) plus `combineMode` was missing
  entirely, while `GET /bot/settings` had always returned the contract's `strategiesEnabled: (
  'VWAP_PULLBACK' | 'ORB_5M')[]` array (derived from those flags) — so the shape you could read
  was never the shape you were allowed to write, and the app's global `forbidNonWhitelisted`
  `ValidationPipe` rejected the extra fields outright. Fixed: `UpdateBotSettingsDto` now accepts
  `strategiesEnabled` (non-empty array, each element validated against the enum) and `combineMode`
  (`'CONFIRMING'` only) directly; `BotSettingsService.updateSettings` translates `strategiesEnabled`
  into the two internal flags before persisting. Both fields are optional on the partial `PUT`
  patch, as documented. All previously-accepted fields are unchanged and still work. The strategy
  loop already consumed `settings.strategiesEnabled` from the `GET` view correctly (§14c
  `CONFIRMING` behavior needed no change) — this was purely a write-path validation gap. New unit
  tests (`bot-settings.service.spec.ts`, 11 specs) cover the DTO validation and the array↔flags
  translation in both directions. See section 14b.
- **2026-09-03 (section 14j deployed to preprod + prod)**: Shipped the live-watch changes below
  to both environments. Migration `AddBotEventsAndLockoutDateKey` ran clean on both (verified via
  release-phase logs); `GET /bot/status` and `GET /bot/events` confirmed live and JWT-gated
  (401 unauthenticated) on both hosts; clean boot with all new `/bot/*` routes mapped. Frontend's
  live-watch sidebar / chart buy-sell dots should now have real data on both preprod and prod.
- **2026-09-03 (section 14j: bot live watch — `phase`, `GET /bot/events`, `bot-event`)**: Added the
  activity-feed contract the frontend needs for a live watch sidebar + chart buy/sell dots.
  `BotStatus` gained `phase` (an 8-state machine — `STOPPED`/`LOCKOUT`/`WAITING_WINDOW`/`SCANNING`/
  `ENTERING`/`EXITING`/`IN_POSITION`/`COOLDOWN`, pure-function computed and unit-tested in isolation)
  and `recentEvents` (last 20). New `bot_events` Postgres ring buffer (trimmed to the most recent
  500 rows) backs `GET /bot/events?limit=&afterId=` and a new `bot-event` socket broadcast on
  `/options`; `BotEngineService` now emits a `BotEvent` at every signal, skip, entry/exit submit+fill,
  kill/lockout, and phase transition. Also closed a real gap found while wiring `LOCKOUT`/`UNLOCK`:
  lockout previously had no reset path short of manual DB intervention — it's now a per-trading-day
  breaker that auto-clears (and resets the paper day-start-equity baseline) the first check after an
  America/New_York calendar-day rollover, emitting `UNLOCK`. New migration adds `bot_state.lockout_date_key`
  + the `bot_events` table. See the "Live watch" subsection under section 14. Unit-tested
  (`bot-phase.util.spec.ts` + expanded `bot-state.service.spec.ts`, 61 bot-module specs passing).
- **2026-09-03 (section 14: automated 0DTE SPY scalping bot — `BotModule`)**: New `BotModule` under
  the Schwab subapp. Server-side `BotStateService`/`BotSettingsService` (singleton rows, same
  pattern as `SchwabToken`) enforce every product invariant (`MANUAL`/`BOT` exclusivity,
  `BOT_PAPER` XOR `BOT_LIVE`, `confirmLive`/live-arming gating, min-equity, budget sizing, max-loss/
  profit halts, hard-flatten-at-EOD, recon/socket-loss flatten). `BotEngineService` runs the
  strategy loop (VWAP pullback + 5m opening-range breakout, `CONFIRMING`/AND combine mode) off a
  100-bar 1m SPY ring buffer fed by the existing streamer's internal `EventEmitter`, selects 0DTE
  strikes by delta/premium/spread, and executes via `BotExecutionService` (walk-limit entry +
  marketable-limit exit for `BOT_LIVE`; fully simulated ledger for `BOT_PAPER` — no Schwab order
  ever placed). Every order/fill/trade across the subapp now carries a `source` tag
  (`MANUAL_LIVE`/`MANUAL_PAPER`/`BOT_LIVE`/`BOT_PAPER`); FIFO P&L matching partitions by
  `symbol + source` so lanes never cross-match. `GET/PUT /pnl/orders|trades` gained a repeatable
  `source` filter. 8 new REST routes under `/bot/*` + optional `bot-status` socket emission on
  `/options`. Unit-tested (strategy/strike-selection utils, FIFO partitioning, state-machine
  invariants — 133 passing specs across the Schwab subapp). See section 14 for the full contract
  and acceptance pass; **deployed to preprod + prod 2026-09-03 (see the 14j changelog entry
  above for the live-watch follow-up); still not yet live-verified against real Schwab market
  data** (needs a full `BOT_PAPER` session on preprod during RTH before ever arming `BOT_LIVE`).
- **2026-09-03 (section 13b: MANUAL transfers in daily netTransfers)**: Fixed daily rollup so a
  MANUAL `TRANSFER_IN`/`TRANSFER_OUT` dated “today” is subtracted from that day’s `tradingPnl` /
  `todayPnl`. Root cause was UTC-midnight date-only storage landing on the previous ET evening.
  Normalize MANUAL dates to noon ET; match transfers with `transferEtDateKey`; recompute daily row
  immediately on MANUAL CRUD. Documented frontend `/pnl/orders` FIFO fallback + Schwab transactions
  permission suspicion. See section 13b.
- **2026-09-03 (section 13 frontend handoff + live verify)**: Expanded section 13 with auth/base
  path, live-vs-empty data table, suggested history-page layout, live example payloads from
  preprod, PATCH/DELETE rules, and acceptance checks so the frontend agent can start the UI.
  Confirmed live: summary/daily/orders + manual TRANSFER_IN. Noted outstanding empty Schwab
  transaction sync.
- **2026-09-03 (daily P&L tracking + history — section 13)**: New `PnlModule` with Postgres tables
  (`schwab_transactions`, `schwab_trade_fills`, `schwab_realized_trades`, `schwab_daily_pnl`,
  `schwab_order_history`), Schwab transaction sync (cron + boot), FIFO realized-P&L matcher,
  daily equity rollup hooked into the existing `account-snapshot` poll (America/New_York day key),
  and terminal-order persistence from the existing `order-update` poller. REST:
  `GET /pnl/summary|daily|transactions|trades|orders`, `POST/PATCH/DELETE /pnl/transactions`
  (manual starting-balance / corrections), `POST /pnl/sync`. Separates capital transfers from
  trading P&L (`allTimeTradingPnl = currentEquity - netDeposits`). Unit-tested classification,
  FIFO matcher (long/short/partial/options multiplier), daily formula, and ET date helpers. See
  section 13.
- **2026-09-03 (four items from a frontend session: blocker fix + 3 asks/fixes)**: Frontend sent
  four prioritized items from a live testing session (frontend's sections 11/11b/12/9c). All four
  addressed same-day:
  1. **🔴 Blocker — chunked `SUBS` wiping the option ladder (open item 12 / section 11)**: fixed by
     switching to small chunked `ADD` requests for subscribe/recenter, never a bare multi-symbol
     `SUBS`. New `chunkArray`/`OPTIONS_SUBSCRIBE_CHUNK_SIZE` util, unit-tested. See section 11.
  2. **`chart-candle` OHLCV field shift (open item 11 / section 9c)**: root-caused with a raw-frame
     capture on preprod (same technique used for the earlier option-tick mislabel) - confirmed
     `CHART_EQUITY` field `1` is `Sequence`, not `Open`; fixed field map to `2..6` = OHLCV. New
     `chart-candle.mapper.ts` with a runtime `low <= high` sanity guard, unit-tested. See section 9c.
  3. **`dayStartEquity` on `account-snapshot` (open item 13 / section 12)**: added, sourced from
     Schwab's `initialBalances.liquidationValue`/`accountValue`. See section 12.
  4. **Option-chain quote snapshot endpoint (open item 14 / section 11b)**: added
     `GET .../market-data/chain`, thin proxy to Schwab's `GET /marketdata/v1/chains`, flattened to
     the same shape `option-ticks` uses. See section 11b.

  All four deployed to preprod + prod same-day. Items 2-4 are implemented but not yet live-verified
  against real non-trivial data (need an RTH chain response, a non-zero `initialBalances`, and a
  live `CHART_OPTIONS` frame respectively) - flagged individually in "Open items" above. Item 1 (the
  blocker) is deployed and should be reverified with the frontend's own `scripts/tick-coverage.mjs`
  repro.
- **2026-09-03 (bug fix: `option-ticks` field mislabeling — the *actual* remaining cause of the
  blank options chain)**: After the ladder-thrashing fix below shipped, frontend reported the chain
  was *still* all `--` with a live position on the line. Confirmed via a direct socket probe against
  preprod (signed in, subscribed, listened for 25s) that real ticks *were* flowing the whole time —
  769 `option-ticks` batches with genuine bid/ask/last movement and a monotonically-increasing
  volume counter — so this was never a connectivity/streamer problem. The bug was in how those ticks
  were labeled: `LEVELONE_OPTIONS` has a "Description" field at index 1 that `LEVELONE_EQUITIES`
  doesn't, which shifts every price/size field up by one (bid=2 not 1, ask=3 not 2, last=4 not 3,
  total volume=8 not 9, bid/ask size=16/17 not 4/8). This backend's internal field map — and the
  `OptionTickRaw` contract previously documented in section 4 below — copied the equities numbering
  onto options unchanged, so the frontend was reading `bid`/`ask`/`last` from field numbers that are
  virtually never present in a real tick (field 1 only ever appears once, as a *string* description,
  on a symbol's very first snapshot). Every batch after that landed with those keys simply absent,
  which is indistinguishable from "no data" — exactly the all-`--` symptom, on every option, the
  entire time, regardless of how healthy the streamer connection was. Verified the correct numbering
  against Schwab's own published Streamer Guide field table (independently corroborated by two other
  open-source Schwab client references) before changing anything, then confirmed it empirically:
  field 8 was monotonically increasing across ticks (Total Volume, not the near-static Open
  Interest the old map claimed) and fields 16/17 fluctuated in the low hundreds (Bid/Ask Size, not
  Open Interest/Delta). **Fixed the root cause properly rather than just correcting numbers on both
  sides of the contract again**: `option-ticks` no longer sends Schwab's raw field-number object at
  all — the backend now normalizes every tick server-side into named fields (`{ symbol, bid, ask,
  last, bidSize, askSize, volume, openInterest, delta }`) via a new, unit-tested `mapOptionTick`
  helper, so there's no field-number table for the frontend to keep in sync with ever again. Partial
  "Change"-delivery semantics are preserved — a field is omitted (not defaulted to `0`) when Schwab
  didn't send it on that particular tick. **This is a breaking change to the `option-ticks` payload
  shape** — see the corrected contract in section 4. Deployed to preprod + prod.
  **Frontend action needed**: update `option-ticks` handling to read the new named fields instead of
  numeric keys; there is no backwards-compatible transition since the old shape was never actually
  usable.
- **2026-09-03 (bug fix: option ladder thrashing / blank options chain)**: Frontend reported the
  options chain rendering completely blank during RTH. Root-caused via live preprod logs to
  `recenterLadder()` rebuilding the entire 16-strike `LEVELONE_OPTIONS` subscription any time the
  rounded nearest-strike changed by even $1, with no hysteresis — SPY hovering at a whole-dollar
  boundary flipped the nearest strike back and forth every tick, producing ~300 `UNSUBS`/`SUBS`
  churn events in a 13-minute window and tearing down the at-the-money symbols before Schwab could
  ever stream a quote for them. Fixed by requiring a 3-strike-increment drift before rebuilding
  (extracted into a unit-tested `shouldRecenterLadder` helper). Deployed to preprod + prod,
  live-verified: zero churn events in a 2.5-minute post-deploy window. Pre-existing bug, unrelated
  to section 10 — see section 8b for the full writeup. **No frontend action needed.**
- **2026-09-02 (broker stop-loss + working orders — section 10 implemented)**: Built the full
  contract the frontend asked for to support chart drag-to-stop on live trades: extended
  `fast-execute`'s `FastOrderDto`/`OrderType` with `STOP`/`STOP_LIMIT` + `stopPrice` (chose to
  extend the existing endpoint over a new `/orders/stop`, per the doc's stated preference),
  now returns `orderId` (parsed from Schwab's `Location` response header) on every
  `fast-execute`/`flatten`/`reverse` response so the frontend can cancel/replace without an extra
  round trip. Added `GET .../orders/working` (thin proxy to Schwab's orders endpoint, windowed to
  today, filtered to still-resting statuses) and `DELETE .../orders/:orderId` to cancel — chose
  cancel+re-place over a separate PUT replace endpoint for trailing, per the doc's own "cancel+
  re-place is enough for v1." Also shipped the optional `order-update` socket event (10d): a
  backend-wide poller (same shape as `AccountSnapshotService`) that diffs Schwab's orders against
  the previous poll and only broadcasts on an actual status/fill/price change, including a
  quantity-weighted `averageFillPrice` across partial fills. New unit tests
  (`fast-order.dto.spec.ts`, `working-order.mapper.spec.ts`) cover the DTO validation rules and
  payload-building/mapping logic; full existing test suite + `tsc`/`eslint`/`nest build` all pass
  unmodified, confirming `LIMIT`/`MARKET` `fast-execute`/`flatten` behavior is unchanged. Deployed
  to preprod + prod. **Not yet live-tested against a real Schwab order** — needs an RTH retest
  with an open option position to close out section 10f's five acceptance checks; will update this
  file after that retest, same as section 9's live-candle checks. See section 10 for the full
  contract as implemented and open items for status.
- **2026-09-02 (chart backfill + live candle streaming — section 9 implemented)**: Built the full
  chart contract the frontend asked for: `GET .../market-data/price-history` (thin authenticated
  proxy to Schwab's `/pricehistory`, normalized response, 60/60s rate limit), `subscribe-option-chart`
  client→server event (shared tracked-option `CHART_OPTIONS` subscription, last-request-wins,
  independent of the underlying), automatic `CHART_EQUITY` subscription piggybacked onto every
  `subscribe-underlying` call (no new client event needed for the underlying's own chart), and
  `chart-candle` server→client broadcasts for both asset types using Schwab's documented field
  maps. Also hardened the option-chart subscription to survive a backend-side streamer reconnect
  (re-armed automatically on re-login, matching how the equity quote/chart subscriptions already
  behaved). Deployed to preprod + prod; local module-wiring verified (no DI/circular-dependency
  issues, learned the hard way from the auth/http module cycle earlier).
- **2026-09-02 (chart contract — live test results, after-hours)**: Ran a full live test against
  preprod right after deploying section 9: `price-history` (9a) came back **✅ fully verified** —
  a real `200` with 726 one-minute SPY candles for the day. The socket side (9b/9c) is partially
  verified: `subscribe-underlying`/`subscribe-option-chart` acks work, and — importantly — a
  Schwab-side rejection of `CHART_OPTIONS/SUBS` (`code: 11, "Service not available or temporary
  down"`) did **not** crash the streamer or trigger the old flapping bug, confirming today's
  earlier robustness fixes hold up under a new kind of error too. But no actual `chart-candle`
  event arrived for either `CHART_EQUITY` (SPY, accepted with no error) or `CHART_OPTIONS`
  (rejected) in a 90-second window. Most likely explanation is thin/zero after-hours volume at
  ~7:40pm ET (consistent with today's separate finding that options have no after-hours session
  at all) rather than a code bug — Schwab's own field docs confirm `CHART_EQUITY` is supposed to
  update in extended hours too, so this needs a market-hours retest to actually confirm, not just
  a plausible excuse. **Section 9 is not being marked fully done until that retest happens** — see
  section 9 and "Open items" for the precise breakdown of what's confirmed vs. still open.
- **2026-09-02 (after-hours behavior + 0DTE day-rollover fix)**: After the streaming fix below,
  frontend asked why no option prices were showing at ~6:30pm ET. Confirmed live: this is expected,
  not a bug — equity **options** have no after-hours session (unlike SPY/QQQ/IWM itself, which
  keeps ticking `underlying-price` for a while after the 4pm close), so no market maker quotes
  those contracts again until the next session opens. `stream-status` stayed `connected: true` the
  whole time; it's genuinely just a quiet market. This surfaced a related latent bug though: the
  ladder only rebuilt its 16-strike window when price drifted a full strike, with no awareness of
  the calendar day changing — since today's 0DTE contracts expire at today's close, if price didn't
  happen to drift a full point overnight, the backend would've stayed subscribed to yesterday's
  now-dead symbols indefinitely (a market open, `connected: true`, but permanently-expired-contract
  version of the exact same "no data" symptom). Fixed: the streamer now tracks which expiration
  date the current window was built for and forces a full rebuild the moment the date rolls over —
  checked reactively on the next equity tick and proactively every 5s using the last known price, so
  it doesn't depend on price movement or on equity ticks continuing to arrive overnight. Deployed to
  preprod + prod. **No frontend action needed** — real ticks should just start flowing again at the
  next market open (9:30am ET) against the correct new expiration date; worth a quick sanity check
  then but nothing to build for.
- **2026-09-02 (streaming crash-loop bug fix — the `stream-status` flapping / zero ticks report)**:
  Frontend reported (with raw socket.io frame evidence) `stream-status` flapping `true`→`false`
  within ms on a tight ~2.6s loop, zero `ladder-recentered`/`option-ticks`/`underlying-price` over
  a 33s window despite a successful `subscribe-underlying` ack, and `account-snapshot` seemingly
  stuck on stale data. Root cause, found via new close-code/response-error logging added to the raw
  Schwab streamer connection: **every subscription request (`SUBS`/`UNSUBS`) was missing the
  `SchwabClientCustomerId`/`SchwabClientCorrelId` fields Schwab requires on every request, not just
  `LOGIN`.** `sendLoginRequest` built its own request object with those fields; every other command
  (the equity quote and option ladder subscriptions) went through a shared `sendRequest()` helper
  that never attached them. Schwab responded to the malformed `SUBS` with
  `{"code":21,"msg":"Bad command formatting"}` and then closed the socket outright — so the
  sequence was always connect → login succeeds → first `SUBS` gets rejected → connection killed →
  reconnect after 2s → repeat forever. That's exactly the flapping loop and exactly why no ladder
  or ticks ever arrived (the connection never survived past the first subscription). Fixed by
  attaching both fields to every outgoing request inside `sendRequest()` itself, so no future
  caller can hit the same bug. **Live-verified after the fix**: connection has held stable with
  zero reconnects/errors, and a direct socket capture against preprod over 30s showed continuous
  real data — 30 `option-ticks` batches with live bid/ask/last, 23 `underlying-price` ticks (SPY
  moving tick-by-tick), and 7 `account-snapshot` broadcasts. Also investigated the "stale
  `account-snapshot`" half of the report: confirmed via temporary logging that the balance poll was
  never cached/stale — it's genuinely live-polling Schwab every cycle. There's still only one
  Schwab account linked (`GET /orders/accounts` returns exactly one), so the ~$4.99 balance you're
  seeing is that same account's real current balance, not a different "old test account" bleeding
  through — there was never a second account connected. Additionally fixed a related gap while in
  there: a client connecting after the streamer had already stabilized got neither
  `stream-status` nor `ladder-recentered` until the next actual change (which could look identical
  to this same bug for anyone reconnecting later) — `OptionsGateway` now replays both immediately
  on connect. Deployed and live-verified on preprod, merged to prod too (prod has no account
  connected yet, but the fix is in place for whenever it does). **No frontend action needed.**
- **2026-09-02 (`/auth/status` `accountHash` + connection-death bug fix)**: Frontend reported
  `accountHash: null` on `/auth/status` despite `connected: true` (worked around client-side with a
  fallback to `GET /orders/accounts`, which is fine to keep), and separately flagged that
  `expiresAt` looked already in the past relative to the response's own `Date` header right after
  connecting. Backend investigated the second one and found something much bigger: the Schwab
  connection was actually **dead** — every scheduled refresh attempt in the preprod logs was
  failing with `invalid_grant` ("refresh token is invalid, expired or revoked"). Root cause: this
  backend's `getValidAccessToken()` is called independently by *every* outgoing Schwab HTTP request
  (the Bearer interceptor — including `AccountSnapshotService`'s ~4s poll) and by the raw
  streamer's reconnect path, with no coordination between them. When two of those landed in the
  same near-expiry window, each redeemed the *same* refresh_token concurrently — Schwab (like most
  OAuth providers) rotates the refresh token on every use and revokes the whole token family if it
  detects the same one reused, which is exactly what killed the connection. Compounding bug: the
  OAuth callback handler always inserted a fresh DB row instead of reusing the existing one, so
  three orphaned rows had piled up and the "get the current token" query could non-deterministically
  read a stale, already-dead one instead of the latest. Fixed all three: a single-flight lock so
  only one refresh is ever in flight backend-wide, the callback handler now reuses the existing row,
  and `/auth/status.accountHash` now resolves the same dynamic way `GET /orders/accounts` does
  instead of an always-unset config var. Also: a refresh that fails with `invalid_grant` now clears
  the stored token immediately, so `connected` correctly flips to `false` right away instead of
  lying for up to 7 days. Deployed to both preprod and prod; preprod's connection is healthy again
  (verified a live refresh succeeded in place, `/auth/status` returns a real `accountHash`, no
  further `invalid_grant`s in ~10+ min of log monitoring spanning a refresh cycle). **No frontend
  action needed** — your `GET /orders/accounts` fallback is harmless to keep, and `connected: false`
  going forward is now trustworthy enough to just show a "reconnect" prompt on.
- **2026-09-02 (sign-in 500 bug fix)**: Frontend diagnosed and reported `sign-in` returning a raw
  `500` instead of `401` for a real account (`jfc3303@gmail.com`) — ruled out their own
  implementation first with a clean throwaway sign-up/sign-in repro against preprod. Backend
  root-caused via the preprod DB: that account was created through this backend's separate Google
  OAuth flow (used by other subapps), so it has `password: NULL`; `bcrypt.compare` throws on a
  null hash, uncaught, → 500. Fixed `AuthenticationService.signIn` to check for a missing password
  and return a clean 401 first. Deployed to both preprod and prod, live-verified on both, no
  regression on normal sign-in.
- **2026-09-02 (live Schwab connection + account-snapshot bug fix)**: Completed the real Schwab
  OAuth consent flow on preprod. Found and fixed a real bug: `AccountSnapshotService` read an
  unset `SCHWAB_ACCOUNT_HASH` config value instead of resolving the hash dynamically, so
  `account-snapshot` never broadcast (silent `Invalid account number` failures). Fixed to resolve
  via the same `GET /orders/accounts` lookup, cached after first success. Verified live
  end-to-end: real account hash, real (empty) positions, real balances, `stream-status: connected:
  true`. Tick field mappings still need an open position to verify.
- **2026-09-02 (frontend live-test + auth contract fix)**: Frontend confirmed sign-in, CORS, and
  the OAuth redirect all work end-to-end through the actual running app. Backend corrected section
  0 — sign-in/sign-up/refresh-tokens require a `signUpOrIn` field and return a nested
  `{ authData: { userInfo, tokens } }` shape (frontend's original flat-shape guess was wrong).
  Fixed CORS: `http://localhost:3000` and the Netlify origin added to preprod's `ALLOWED_ORIGINS`
  (not `_DEVELOPMENT` — clarified why), Netlify origin also added to prod's.
- **2026-09-02 (Netlify)**: Frontend deployed production to Netlify
  (`https://strikedesk.netlify.app`).
- **2026-09-02**: Major backend update — section 0 (JWT auth required for orders + socket), real
  deployed preprod/prod URLs, `returnTo` param for web OAuth redirect, `GET /orders/accounts` +
  `GET /orders/positions` + `account-snapshot.positions`, confirmed error shape, confirmed rate
  limit, `subscribe-underlying` fully wired with acks and SPY/QQQ/IWM/SPX/SPXW support.
- **2026-08-28**: Initial confirmed contract (base path, socket namespace, `account-snapshot`
  over socket, `ladder-recentered` raw symbols, auth via `/auth/connect` + `/auth/status`).
