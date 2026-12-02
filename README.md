# Sovereign

Non-custodial, 100% Bitcoin-collateralized structured options on Arkade.

## Architecture

Sovereign converges the bilateral RFQ rail and the standardized tokenized pool rail onto **shared Arkade Script verification & payoff libraries** plus **one mainnet-hardened off-chain service stack** (`oracle/`, `desk/`, `settle/`):

### Smart Contracts (`contracts/`)

- **`dia_csfs.ark`** — Shared direct-CSFS oracle library (`OP_CHECKSIGFROMSTACK`). Verifies a pinned DIA Lasernet EIP-712 `BTC/USD` print plus a stateless `oraclePk` BIP340 Schnorr signature over `sha256("BTCUSD-FIX" || "fix" || int2bytes(expiry, 8) || int2bytes(st, 8) || int2bytes(time, 8))`. Zero shared on-chain oracle coin, zero read fee, and zero admin governance surface.
- **`payoffs.ark`** — Shared overflow-safe bounded payoff library (`0 <= holderPay <= collateral`, `Q_MAX = 10 BTC`, `PRICE_MAX = $10M`):
  - `kind 0`: **BTC/USD Covered Call / Bitcoin Discount Certificate** (`limit = 0`, holder receives `collateral * max(st - strike, 0) / st`, writer receives `min(collateral, collateral * strike / st)`).
  - `kind 1`: **BTC/USD Inverse Limited Put** (`limit = 0`, holder receives `min(collateral, collateral * max(strike - st, 0) / st)`).
  - `kind 2`: **Bounded Put Spread** (`0 < limit < strike`, where `limit` is the Protection Limit).
  - `kind 3`: **Bounded Call Spread** (`strike < limit <= PRICE_MAX`, where `limit` is the Cap).
- **Shell A — Bilateral RFQ (`option_vault.ark` + `option_intent.ark`)**:
  - `OptionIntent`: supports both `side 0` (Earn / Covered Call writer locks `collateral`, desk pays upfront `premium`) and `side 1` (Protect / option buyer locks `premium`, desk locks `collateral`), with `cancel()`, `cancelAuto()`/`cancelCltv()` (`executord`), and `unilateral()`.
  - `OptionVault`: 1-input direct-CSFS `settle()`, permissionless post-`voidAfter` `refund()` returning `premium` to holder and `locked - premium` to writer (making both `side 0` and `side 1` whole), permissionless `reboard()` for 30–90d tenors, cooperative 2-of-2 `close()`, `refundBackup()`, and `unilateral()`.
- **Shell B — Tokenized Benchmark Pool (`tokenized_pool.ark`)**:
  - Standardized 2-token series (`ctrlId`, `longId`, `shortId`) for fungible Bitcoin Discount Certificates and options: unilateral `issue(q)`/`burn(q)`, 1-input direct-CSFS `settle()` writing the 8-byte fixing into `STATE_PACKET (32)`, `redeem(qLong, qShort)` via `Payoffs.holderPayoff`, settled-state-preserving `reboard()`, and `exit(pulseSig)`.

### Services

- **`oracle/`** — Stateless DIA `BTC/USD` fixing oracle (`oracle.sqlite` in WAL mode with `synchronous = FULL` and `PRIMARY KEY (expiry)` anti-equivocation; proactive background finalizer; strictly read-only `GET /api/fixing?expiry=<unix>`).
- **`desk/`** — Institutional Nostr NIP-44 RFQ market-making desk supporting both `side 0` (Covered Call / Earn) and `side 1` (Protect) across all 4 payoff kinds, Black-Scholes + live Deribit IV surface interpolation, multi-exchange spot basis guard, `AsyncMutex` float reservation, `executord` vault reboard delegation, NIP-78 public position announcements, and HTTP endpoints (`GET /status`, `GET /tiers`, `GET /quotes`, `POST /drain`).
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
