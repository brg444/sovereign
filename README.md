# Sovereign

Non-custodial, 100% Bitcoin-collateralized structured options and modular RFQ settlement engine on Arkade.

> **Mathematical specification:** See [`docs/MATH.md`](docs/MATH.md) for the complete contract payoff equations, integer/dust rules, Black-Scholes ($\mathbb{Q}_{\text{USD}}$ & $\mathbb{Q}_{\text{BTC}}$) pricing and closed-form Greeks, Deribit IV surface interpolation, desk guards, atomic batch conservation, and BTC-denominated hashprice math.

## Architecture

Sovereign converges bilateral single-leg and multi-leg RFQ rails with standardized tokenized pools onto **shared Arkade Script verification & payoff libraries**, **one mainnet-hardened off-chain service stack** (`oracle/`, `desk/`, `settle/`), a **version-negotiated TypeScript SDK** (`@arkade-os/sovereign-client@0.2.0`), and two isolated static frontends (`app/` at `/` and `builder/` at `/builder/`):

### Smart Contracts (`contracts/`)

- **`dia_csfs.ark`** — Shared direct-CSFS oracle library (`OP_CHECKSIGFROMSTACK`). Verifies a pinned DIA Lasernet EIP-712 `BTC/USD` print plus a stateless `oraclePk` BIP340 Schnorr signature over `sha256("BTCUSD-FIX" || "fix" || int2bytes(expiry, 8) || int2bytes(st, 8) || int2bytes(time, 8))`. Zero shared on-chain oracle coin, zero read fee, and zero admin governance surface.
- **`payoffs.ark`** *(frozen for V1/V2 vaults & `TokenizedPoolV2`)* — Shared overflow-safe bounded payoff library (`0 <= holderPay <= collateral`, `Q_MAX = 10 BTC`, `PRICE_MAX = $10M`):
  - `kind 0`: **BTC/USD Covered Call / Bitcoin Discount Certificate** (`limit = 0`, holder receives `collateral * max(st - strike, 0) / st`, writer receives `min(collateral, collateral * strike / st)`).
  - `kind 1`: **BTC/USD Inverse Limited Put** (`limit = 0`, implicit floor at `strike / 2`, holder receives `min(collateral, collateral * max(strike - st, 0) / st)`).
  - `kind 2`: **Bounded Put Spread (legacy)** (`0 < limit < strike`, linear in BTC; preserved for frozen `SovereignOptionVaultV1` positions).
  - `kind 3`: **Bounded Call Spread (BTC-linear)** (`strike < limit <= PRICE_MAX`, where `limit` is the Cap).
  - `kind 4`: **Capped Inverse Put** (`0 < limit < strike`, linear in USD between `strike` and `limit`, `N = collateral * limit / (strike - limit)`, holder receives `min(collateral, N * max(strike - st, 0) / st)`).
- **`payoffs_v3.ark`** *(isolated V3 payoff library; leaves `TokenizedPoolV2` untouched)* — Extends `kinds 0..4` with:
  - `kind 5`: **USD-Flat Vertical Call Spread** (`strike < limit <= PRICE_MAX`, `capped = min(st, limit)`, `N = collateral * limit / (limit - strike)`, holder receives `N * (capped - strike) / st` — zero residual BTC delta above `limit`).
  - `kind 6`: **Single-Vault Straddle / Strangle** (`strike <= limit <= PRICE_MAX`, 1×-collateralized; dormant until enabled via `DESK_ALLOWED_KINDS`, 1-day minimum tenor floor).
- **Shell A — Bilateral & Combo RFQ (`option_vault.ark`, `option_intent.ark`, `batch_option_intent.ark`, frozen V1 & V2 in `contracts/legacy/`)**:
  - `OptionIntent` (`SovereignOptionIntentV1`): supports `side 0` (writer locks `collateral`, desk pays upfront `premium`) and `side 1` (buyer locks `premium`, desk locks `collateral`), single-desk builder fees via `intentPremium = premium ∓ fee` without contract changes, overfunding change at `tx.outputs[2]`, `cancel()`, `cancelAuto()`/`cancelCltv()` (`executord`), and `unilateral()`.
  - `BatchOptionIntent` (`SovereignBatchOptionIntentV1`): atomic 2–4 leg combo intent funding multiple `OptionVault` outputs in one emulator transaction, dynamic overfunding change branching, zero-cost collar sub-dust credit netting (`userPayout == 0 || userPayout > DUST`), `cancel()`, `cancelAuto()`/`cancelCltv()` (`"virtual"` 20-arg `executord` template), and `unilateral()`.
  - `OptionVault` (`V1`/`V2` frozen, `V3` active): 1-input direct-CSFS `settle()`, permissionless post-`voidAfter` `refund()` returning `premium` to holder and `locked - premium` to writer, permissionless `reboard()` for long-dated VTXO batch renewal (`executord` templates keyed by `artifactHash`), cooperative 2-of-2 `close()` (with optional 8-byte `closeDeadline` in extension `packet(33)` enforced via `!checkTime(closeDeadline)` on V3), `refundBackup()`, and `unilateral()`.
- **Shell B — Tokenized Benchmark Pool (`tokenized_pool.ark`)**:
  - Standardized 2-token series (`ctrlId`, `longId`, `shortId`): unilateral `issue(q)`/`burn(q)`, 1-input direct-CSFS `settle()` writing the 8-byte fixing into `STATE_PACKET (32)`, `redeem(qLong, qShort)` via `Payoffs.holderPayoff`, settled-state-preserving `reboard()`, and `exit(pulseSig)`.
- **BTC-Denominated Hashprice Pool (`hashprice_position.ark`)**:
  - 4-leg (`longCall`, `shortCall`, `longPut`, `shortPut`) pool over a Bitcoin mainnet block range `[startBlock, endBlock]`, settling on realized satoshis earned per 1 PH/s via BIP340 Schnorr oracle attestation into `STATE_PACKET (32)`.

### Protocol, SDK & Frontends

- **`protocol/`** — Shared pure-TS registry and math: canonical kind metadata (`kinds.ts`), Black-Scholes pricing (`pricing.ts`), exact analytical Greeks for `kinds 0..6` (`greeks.ts`), normalized 1-BTC option chain snapshots (`chain.ts`), witness-masked `ArkadeTapSighash` (`arkade-sighash.ts`, byte-identical to `emulator/pkg/arkade@v0.2.0`), request/quote program version negotiation (backward compatible with `client-v0.1.1` on `kinds 0..4`), `BatchOptionIntentV1` binding/cashflow/skew checks (`batch.ts`), and `artifactHash`-keyed `executord` templates (`executor.ts`).
- **`client/` (`@arkade-os/sovereign-client@0.2.0`)** — Reusable browser/Node SDK with Nostr NIP-44 and REST (`fetch`) transports. Every quote is locally re-derived against pinned desk/oracle/backup keys. Provides transaction-signer cooperative early close (`prepareCloseTransaction` / `executeCooperativeClose`, enforcing mandatory `minUserPayout`, V3-only bounded `close_deadline`, and automatic `reboard()` revocation on V1/V2 timeouts), atomic 2–4 leg batch RFQ with mandatory spread- and basis-aware per-leg premium checks, and builder-fee-aware intent/vault watching (`"closed"` status + `intentPremium`).
- **`app/` (`/`)** — Consumer client page with Simple inline-chip and Expanded term-sheet modes covering **Earn**, **Sell downside protection** (fixed half floor), **Protect**, **Upside**, and **Hashprice**. Preserves V1 `kind 2` and V2 `kind 4` recovery alongside V3 and tracks cooperative `"closed"` positions.
- **`builder/` (`/builder/`)** — Isolated Derive-style pure-RFQ reference terminal importing **only** `@arkade-os/sovereign-client` (served at `/builder/` with `302` from `/builder`). Viewport-fitting tabbed UI (`Chain | Ticket | Positions`), dark/light mode, 1–4 leg builder with one-click presets (Covered Call, Long Call, Protective Put, Short Put, USD-flat Call Spread `kind 5`, Put Spread `kind 4`, Zero-Cost Collar, Risk Reversal, Iron Condor, Calendar Spread), interactive SVG expiry + T+0 payoff chart (USD/BTC toggle & hover scrub), aggregate Greeks, `?builder=<feeBps>:<p2trScript>` fee attribution, per-strike chain IV lookup, awaited `executord` batch cancel delegation, and fail-closed key pinning outside explicitly pinned test networks.

### Services

- **`oracle/`** — Stateless DIA `BTC/USD` fixing oracle (`oracle.sqlite` in WAL mode with `synchronous = FULL` and `PRIMARY KEY (expiry)` anti-equivocation; proactive background finalizer; read-only `GET /api/fixing?expiry=<unix>` and `GET /api/prices`).
- **`desk/`** — Institutional RFQ market-making desk sharing one transport-agnostic engine across Nostr NIP-44 and REST (`/v1/*`). Supports `side 0` and `side 1` across `kinds 0..5` (`kind 6` opt-in), Black-Scholes + live Deribit IV interpolation, interior-grid adverse-spot guards for non-monotonic `kinds 5` and `6`, multi-exchange spot basis guard (≥ 2 of Coinbase / Kraken / Binance), atomic fill-time exposure caps under `holdMutex` (unfunded quotes never lock exposure or desk float), isolated per-transport rate limiters and `validUntil`-scoped soft open-quote budgets, 2–4 leg atomic batch fills (`FILL_WINDOW_S = 120`), cooperative early-close coordination (desk signs second, `900 s` pre-expiry cutoff, dust refusal, spent-vault recovery), 7-day `book.json` retention for `"closed"` and post-expiry `"filled"` rows, `executord` V1/V2/V3 vault reboard delegation, and NIP-78 public position announcements.
- **`settle/`** — Keyless, permissionless settler watching NIP-78 `option_position` announcements, settling due `OptionVault` and `TokenizedPool` coins with verified dual-CSFS fixings, and executing post-`voidAfter` refunds if settlement stalls.

## Public REST RFQ API (`/api/v1/*`)

Proxied publicly with CORS, body-size caps, IP rate limits, and private-peer trusted-hop `X-Forwarded-For` handling (`TRUST_PROXY_HOPS`, default `1`) by `scripts/server.mjs` (the `Authorization` header is stripped on public calls):

| Method & Path | Description |
|---|---|
| `GET /api/v1/info` | Public desk metadata, spreads, allowed kinds, supported vault/intent programs, oracle spot (omits desk balance). |
| `GET /api/v1/chain` | Normalized 1-BTC option chain with Greeks (single 5 s cached snapshot; optional `?expiry=<listed>`; rejects sizing/spread/unknown-expiry params with `400`). |
| `GET /api/v1/oracle/prices`, `/fixing` | Read-only DIA price history (`?from=&to=&limit=`) and signed fixing lookup (`?expiry=<unix>`). |
| `POST /api/v1/rfq`, `GET /api/v1/rfq/:rfqId` | Single-leg firm RFQ (version-negotiated, optional `builder` fee) and status lookup. |
| `POST /api/v1/rfq/batch`, `GET /api/v1/rfq/batch/:batchId` | Atomic 2–4 leg combo RFQ (`SovereignBatchOptionIntentV1`) and status lookup. |
| `GET /api/v1/positions` | Filled / closed position lookup (requires `?pubkey=` or `?script=`; supports `?include_closed=0`). |
| `POST /api/v1/positions/:rfqId/reboard` | Permissionless vault renewal relay (returns `409 outside_renewal_window` outside renewal window; 60 s cooldown). |
| `POST /api/v1/positions/:rfqId/settle`, `/refund` | Permissionless post-expiry settle and post-`voidAfter` refund relays (15 s cooldown). |
| `POST /api/v1/close-rfq` | Authenticated cooperative early-close quote request (BIP-340 Schnorr `auth_sig`, `±30 s` skew, keyed by `close_id`). |
| `POST /api/v1/close-rfq/:closeId/execute` | Submit user signature over `ArkadeTapSighash`; desk verifies live adverse fair value, co-signs second, and broadcasts. |

## Verification & Builds

```bash
pnpm compile:contracts            # Compile .ark contracts to JSON artifacts
pnpm typecheck                    # Strict TypeScript check (root + app + builder)
pnpm test                         # Full TypeScript unit & integration suite
GOTOOLCHAIN=auto pnpm test:vm     # Go Arkade VM execution + Go/TS sighash & Taproot parity
pnpm client:build && pnpm client:verify  # Bundle SDK 0.2.0, .d.ts, tarball, and consumer TS check
pnpm app:build                    # Build consumer app -> dist/app
pnpm builder:build                # Build Derive-style builder terminal -> dist/builder
```

## Running Services

```bash
# Stateless DIA BTC/USD fixing oracle
ORACLE_KEY=<32-byte-hex> DATA_DIR=./data/oracle pnpm oracle

# Bilateral & batch RFQ market-making desk
DESK_KEY=<32-byte-hex> ORACLE_URL=http://127.0.0.1:8789 DATA_DIR=./data/desk pnpm desk

# Permissionless settler
ORACLE_URL=http://127.0.0.1:8789 DATA_DIR=./data/settle pnpm settle
```

## Client Frontends

```bash
# Pin the desks and oracle the frontends trust, then build static bundles
SOVEREIGN_DESKS="Sovereign:<desk-nostr-pubkey>" \
SOVEREIGN_ORACLE_PUBKEY=<oracle-x-only-pubkey> \
pnpm app:build && pnpm builder:build

# Consumer app rebuilt on save at http://127.0.0.1:4180
SOVEREIGN_DESKS=... SOVEREIGN_ORACLE_PUBKEY=... pnpm app:dev
```

The keys compiled into the build are each frontend's security boundary: a quote naming any other desk, oracle, or backup key is rejected locally. On Bitcoin mainnet (`NETWORK=bitcoin`), `SOVEREIGN_BACKUP_PUBKEY` is required and `/builder/` fails closed unless desk and oracle keys are pinned at build time (unpinned `/api/v1/info` fallback is permitted only when `NETWORK` is explicitly pinned to a test network). The wallet returns only to an `https` page or `localhost`.

## Deploy (Railway)

`sovereign.Dockerfile` and `railway.toml` run the full stack (`scripts/server.mjs`) in a single container with persistent storage mounted at `/data` and only the hardened page/API proxy port (`4180`, serving `/`, `/builder/`, and `/api/v1/*`) exposed publicly — oracle, desk, and settler stay on loopback.

```bash
railway init --name sovereign
railway add --service sovereign --variables PORT=4180 --variables PAGE_PORT=4180 --variables RAILWAY_DOCKERFILE_PATH=sovereign.Dockerfile
railway volume --service sovereign add --mount-path /data
railway domain --service sovereign --port 4180
railway up --service sovereign --ci
```

On Mutinynet (default), keys are generated once into `/data/keys.json` and `/healthz` reports the desk funding address and balance. On Bitcoin mainnet (`NETWORK=bitcoin`), `ORACLE_KEY`, `DESK_KEY`, `ORACLE_ADMIN`, and `BACKUP_EMULATOR_PUBKEY` (or `SOVEREIGN_BACKUP_PUBKEY`) are mandatory. Optional desk/edge knobs include `DESK_SPREAD_BPS`, `DESK_CLOSE_SPREAD_BPS`, `DESK_MAX_BUILDER_FEE_BPS`, `DESK_ALLOWED_KINDS`, `DESK_STRIKE_CAP`, `DESK_TOTAL_CAP`, and `TRUST_PROXY_HOPS` (default `1`).
