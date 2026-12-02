# Sovereign

Non-custodial, 100% Bitcoin-collateralized structured options on Arkade.

> **Mathematical specification:** See [`docs/MATH.md`](docs/MATH.md) for the complete contract payoff equations, integer/dust rules, Black-Scholes ($\mathbb{Q}_{\text{USD}}$ & $\mathbb{Q}_{\text{BTC}}$) option pricing formulas, Deribit IV surface interpolation, desk guards, open contract design review, and BTC-denominated hashprice math.

## Architecture

Sovereign converges the bilateral RFQ rail and the standardized tokenized pool rail onto **shared Arkade Script verification & payoff libraries** plus **one mainnet-hardened off-chain service stack** (`oracle/`, `desk/`, `settle/`):

### Smart Contracts (`contracts/`)

- **`dia_csfs.ark`** — Shared direct-CSFS oracle library (`OP_CHECKSIGFROMSTACK`). Verifies a pinned DIA Lasernet EIP-712 `BTC/USD` print plus a stateless `oraclePk` BIP340 Schnorr signature over `sha256("BTCUSD-FIX" || "fix" || int2bytes(expiry, 8) || int2bytes(st, 8) || int2bytes(time, 8))`. Zero shared on-chain oracle coin, zero read fee, and zero admin governance surface.
- **`payoffs.ark`** — Shared overflow-safe bounded payoff library (`0 <= holderPay <= collateral`, `Q_MAX = 10 BTC`, `PRICE_MAX = $10M`):
  - `kind 0`: **BTC/USD Covered Call / Bitcoin Discount Certificate** (`limit = 0`, holder receives `collateral * max(st - strike, 0) / st`, writer receives `min(collateral, collateral * strike / st)`).
  - `kind 1`: **BTC/USD Inverse Limited Put** (`limit = 0`, implicit floor at `strike / 2`, holder receives `min(collateral, collateral * max(strike - st, 0) / st)`).
  - `kind 2`: **Bounded Put Spread (legacy)** (`0 < limit < strike`, linear in BTC; preserved for existing `SovereignOptionVaultV1` positions).
  - `kind 3`: **Bounded Call Spread** (`strike < limit <= PRICE_MAX`, where `limit` is the Cap).
  - `kind 4`: **Capped Inverse Put** (`0 < limit < strike`, linear in USD between `strike` and `limit`, `N = collateral * limit / (strike - limit)`, holder receives `min(collateral, N * max(strike - st, 0) / st)`). Used by both **Protect** (`side 1`) and **Earn → Downside risk** (`side 0`) on `SovereignOptionVaultV2`.
- **Shell A — Bilateral RFQ (`option_vault.ark` + `option_intent.ark`, frozen V1 in `contracts/legacy/`)**:
  - `OptionIntent`: supports both `side 0` (Earn / Covered Call writer locks `collateral`, desk pays upfront `premium`) and `side 1` (Protect / option buyer locks `premium`, desk locks `collateral`), with `cancel()`, `cancelAuto()`/`cancelCltv()` (`executord`), and `unilateral()`.
  - `OptionVault`: 1-input direct-CSFS `settle()`, permissionless post-`voidAfter` `refund()` returning `premium` to holder and `locked - premium` to writer (making both `side 0` and `side 1` whole), permissionless `reboard()` for 30–90d tenors, cooperative 2-of-2 `close()`, `refundBackup()`, and `unilateral()`.
- **Shell B — Tokenized Benchmark Pool (`tokenized_pool.ark`)**:
  - Standardized 2-token series (`ctrlId`, `longId`, `shortId`) for fungible Bitcoin Discount Certificates and options: unilateral `issue(q)`/`burn(q)`, 1-input direct-CSFS `settle()` writing the 8-byte fixing into `STATE_PACKET (32)`, `redeem(qLong, qShort)` via `Payoffs.holderPayoff`, settled-state-preserving `reboard()`, and `exit(pulseSig)`.
- **BTC-Denominated Hashprice Pool (`hashprice_position.ark`)**:
  - 4-leg (`longCall`, `shortCall`, `longPut`, `shortPut`) pool over a Bitcoin mainnet block range `[startBlock, endBlock]`, settling on realized satoshis earned per 1 PH/s via BIP340 Schnorr oracle attestation into `STATE_PACKET (32)`.

### Services

- **`oracle/`** — Stateless DIA `BTC/USD` fixing oracle (`oracle.sqlite` in WAL mode with `synchronous = FULL` and `PRIMARY KEY (expiry)` anti-equivocation; proactive background finalizer; strictly read-only `GET /api/fixing?expiry=<unix>`).
- **`desk/`** — Institutional Nostr NIP-44 RFQ market-making desk supporting both `side 0` (Covered Call / Earn) and `side 1` (Protect) across all 4 payoff kinds, Black-Scholes + live Deribit IV surface interpolation, multi-exchange spot basis guard, `AsyncMutex` float reservation, `executord` vault reboard delegation, NIP-78 public position announcements, and HTTP endpoints (`GET /status`, `GET /tiers`, `GET /quotes`, `POST /drain`).
- **`app/`** — Client page with four term sheets covering every payoff kind: **Earn** (Bitcoin Discount Certificate, `side 0` kind 0, caps at +12/+15/+20%), **Downside risk / Underwrite** (the client writes the capped inverse put, `side 0` kind 1 at Half or kind 4 at higher limits, locking `BTC locked`), **Protect** (the client buys the opposite side of that same capped inverse put, `side 1` kind 1 at Half or kind 4 at higher limits, hedging `BTC hedged`) and **Upside** (the client buys a call spread, `side 1` kind 3). Indicative prices come from the same Deribit surface and spread the desk uses; firm prices come over the RFQ. The page rebuilds both contracts from its own copy of the terms and drops any quote whose intent or vault address, oracle key or backup key differs, then funds the `OptionIntent` from the client's Arkade wallet. Positions are followed on the indexer and recovered on any device from the desk's NIP-78 announcements (preserving V1 `kind 2` settlement/recovery alongside V2 `kind 4`).
- **`settle/`** — Keyless, permissionless settler watching NIP-78 `option_position` announcements, settling due `OptionVault` and `TokenizedPool` coins with verified dual-CSFS fixings, and executing post-`voidAfter` refunds if settlement stalls.

## Verification

```bash
pnpm compile:contracts     # Compile .ark contracts to JSON artifacts
pnpm typecheck             # Strict TypeScript check
pnpm test                  # Full TypeScript unit & integration suite
GOTOOLCHAIN=auto pnpm test:vm  # Go Arkade VM execution + Go/TS Taproot parity tests
```

## Running Services

```bash
# Stateless DIA BTC/USD fixing oracle
ORACLE_KEY=<32-byte-hex> DATA_DIR=./data/oracle pnpm oracle

# Bilateral RFQ market-making desk
DESK_KEY=<32-byte-hex> ORACLE_URL=http://127.0.0.1:8789 DATA_DIR=./data/desk pnpm desk

# Permissionless settler
ORACLE_URL=http://127.0.0.1:8789 DATA_DIR=./data/settle pnpm settle
```

## Client page

```bash
# Pin the desks and oracle the page trusts, then build into dist/app (a static site)
SOVEREIGN_DESKS="Sovereign:<desk-nostr-pubkey>" \
SOVEREIGN_ORACLE_PUBKEY=<oracle-x-only-pubkey> \
pnpm app:build

# Same, rebuilt on save and served at http://127.0.0.1:4180
SOVEREIGN_DESKS=... SOVEREIGN_ORACLE_PUBKEY=... pnpm app:dev
```

The keys are compiled into the page and are its security boundary: a quote naming any other desk, oracle or backup key is never shown. Without them the page still prices indicatively and says so. On Bitcoin mainnet (`NETWORK=bitcoin`) the build also requires `SOVEREIGN_BACKUP_PUBKEY`. The wallet returns only to an https page or to localhost.

## Deploy (Railway)

`sovereign.Dockerfile` and `railway.toml` run the full stack (`scripts/server.mjs`) in a single container with persistent storage mounted at `/data` and only the hardened static page port (`4180`) exposed publicly (oracle, desk, and settler stay on loopback).

```bash
railway init --name sovereign
railway add --service sovereign --variables PORT=4180 --variables PAGE_PORT=4180 --variables RAILWAY_DOCKERFILE_PATH=sovereign.Dockerfile
railway volume --service sovereign add --mount-path /data
railway domain --service sovereign --port 4180
railway up --service sovereign --ci
```

On Mutinynet (default), keys are generated once into `/data/keys.json` and `/healthz` reports the desk funding address and balance. On Bitcoin mainnet (`NETWORK=bitcoin`), `ORACLE_KEY`, `DESK_KEY`, `ORACLE_ADMIN`, and `BACKUP_EMULATOR_PUBKEY` (or `SOVEREIGN_BACKUP_PUBKEY`) are mandatory environment variables.
