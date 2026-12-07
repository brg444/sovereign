# Sovereign — Contract & Pricing Mathematics

This document specifies the exact on-chain payoff formulas, integer/dust rules, V1/V2 contract compatibility, oracle settlement encodings, Black-Scholes pricing models, desk spreads/guards, and BTC-denominated hashprice mechanics implemented in Sovereign. Every formula maps directly to the code in [`contracts/`](../contracts/), [`protocol/`](../protocol/), [`desk/`](../desk/), and [`app/src/`](../app/src/).

---

## Table of Contents

1. [Conventions, Bounds, and Settlement Laws](#1-conventions-bounds-and-settlement-laws)
2. [Option Payoffs & Collateral Sizing (`kind 0–4`)](#2-option-payoffs--collateral-sizing-kind-04)
3. [Option Pricing Engine, IV Surface & Desk Guards](#3-option-pricing-engine-iv-surface--desk-guards)
4. [Capped Inverse Put (`kind 4`) Symmetry, Monotonicity & V1 Compatibility](#4-capped-inverse-put-kind-4-symmetry-monotonicity--v1-compatibility)
5. [BTC-Denominated Hashprice Positions (`HashpricePosition`)](#5-btc-denominated-hashprice-positions-hashpriceposition)

---

## 1. Conventions, Bounds, and Settlement Laws

### 1.1 Units and Integer Overflow Bounds

All on-chain contract math runs on signed 64-bit integers (`int64`, max $2^{63}-1 \approx 9.22 \times 10^{18}$) with **integer division truncating toward zero** (`floor` for non-negative operands).

| Symbol | Quantity | Unit | Contract Bound | Source |
| :--- | :--- | :--- | :--- | :--- |
| $S_0, S_T, K, L$ | Spot, fixing, strike, limit | USD cents (`$1.00 = 100`) | $1 \le S_T, K \le \text{PRICE\_MAX} = 10^9$ (`$10,000,000`) | [`contracts/payoffs.ark`](../contracts/payoffs.ark) |
| $Q, N, P$ | Collateral (`BTC locked`), notional (`BTC hedged`), premium | Satoshis (`1 BTC = 10^8`) | $\text{DUST} < Q \le Q_{\max} = 10^9$ (`10 BTC`) | [`contracts/payoffs.ark`](../contracts/payoffs.ark) |
| $\text{DUST}$ | Minimum non-dust output | Satoshis | $330\text{ sats}$ | [`protocol/constants.ts`](../protocol/constants.ts) |
| $T$ | Time to expiry | Years (`seconds / (365 * 86400)`) | $300\text{ s} \le \Delta t \le 180\text{ days}$ (300 s grid) | [`protocol/constants.ts`](../protocol/constants.ts) |
| $\sigma$ | Annualized implied volatility | Decimal (`0.50 = 50%`) | Clamped to $[0.20,\; 2.00]$ | [`protocol/deribit.ts`](../protocol/deribit.ts) |

**Overflow guarantee:** Every option payoff intermediate product is strictly below $Q_{\max} \cdot \text{PRICE\_MAX} = 10^9 \cdot 10^9 = 10^{18} < 2^{63}-1$. For `kind 4` on $L < S_T < K$:
- Step 1: $Q \cdot L < 10^{18}$, so $N = \lfloor Q \cdot L / (K - L) \rfloor \le \frac{Q \cdot L}{K - L}$.
- Step 2: since $K - S_T < K - L$, $N \cdot (K - S_T) \le Q \cdot L \cdot \frac{K - S_T}{K - L} < Q \cdot L < 10^{18}$.

**Positive-Equity Law:** Every option payoff strictly satisfies
$$0 \le p_h(S_T) \le Q, \qquad p_w(S_T) = Q - p_h(S_T),$$
so every vault is 100% Bitcoin-collateralized with zero margin calls, zero liquidations, and zero negative equity.

### 1.2 Oracle Fixing, Rounding, and Dual-CSFS Digest

Source: [`contracts/dia_csfs.ark`](../contracts/dia_csfs.ark), [`protocol/fixing.ts`](../protocol/fixing.ts).

1. **Schedule:** `expiry > 1800`, `expiry mod 300 = 0`, settlement allowed once `checkTime(expiry + 60)` holds. The signed DIA print timestamp must lie in `time ∈ [expiry, expiry + 60]`.
2. **18-decimal DIA print to USD cents (round half-up):**
   $$q = \left\lfloor \frac{\text{price}_{18}}{10^{16}} \right\rfloor, \qquad r = \text{price}_{18} \bmod 10^{16}, \qquad S_T = \begin{cases} q + 1 & r \ge 5 \times 10^{15} \\ q & r < 5 \times 10^{15} \end{cases}$$
   with $1 \le S_T \le 10^9$.
3. **Dual-CSFS verification:** `DiaCsfs.verifyFixing` checks **both**:
   - The pinned DIA Lasernet EIP-712 `OracleUpdate` signature over `price`, `time`, `nonce`, and `intentExpiry`.
   - A BIP340 Schnorr signature from `oraclePk` over:
     $$\text{fixMsg} = \operatorname{SHA256}\!\big(\text{"BTCUSD-FIX"} \;\|\; \text{"fix"} \;\|\; \operatorname{le64}(\text{expiry}) \;\|\; \operatorname{le64}(S_T) \;\|\; \operatorname{le64}(\text{time})\big)$$
     where $\operatorname{le64}(x)$ is 8-byte little-endian sign-magnitude (`num2bin(x, 8)`).

### 1.3 Dust Folding and Void Refund (`OptionVault`)

Source: [`contracts/option_vault.ark`](../contracts/option_vault.ark), [`protocol/payoff.ts`](../protocol/payoff.ts).

At settlement on a vault holding $\text{locked} \ge Q$ sats:
$$p_h^{\text{pay}} = \min(p_h(S_T),\; \text{locked}), \qquad w = \text{locked} - p_h^{\text{pay}}.$$

- If $p_h^{\text{pay}} \le 330$: single output of $\text{locked}$ to `writerScript`.
- Else if $w \le 330$: single output of $\text{locked}$ to `holderScript`.
- Else: two outputs — $p_h^{\text{pay}}$ to `holderScript` and $w$ to `writerScript`.

**Permissionless void refund (`OptionVault.refund`):** If settlement has not occurred by `expiry + voidAfter` (`voidAfter = 86,400 s` = 24 hours), anyone can spend the vault returning `premium` to `holderScript` and `locked - premium` to `writerScript` (folded into `holderScript` if `locked - premium <= 330`). Because the holder paid `premium` upfront and the writer contributed `locked - premium` net (for both `side 0` and `side 1`), void makes both parties whole.

### 1.4 Tokenized Benchmark Pool (`TokenizedPool`, Shell B)

Source: [`contracts/tokenized_pool.ark`](../contracts/tokenized_pool.ark).

Each `issue(q)` locks $q \cdot Q$ sats ($1 \le q \le 10^6$) and mints $q$ `longId` + $q$ `shortId` tokens. `settle()` verifies `DiaCsfs.verifyFixing` and writes $\operatorname{le64}(S_T)$ into `STATE_PACKET (32)`. `redeem(qLong, qShort)` pays
$$\text{payout} = q_{\text{long}}\,p_h(S_T) + q_{\text{short}}\,\big(Q - p_h(S_T)\big)$$
leaving at least `DUST` (`330` sats) in the pool carrier coin.

---

## 2. Option Payoffs & Collateral Sizing (`kind 0–4`)

Source: [`contracts/payoffs.ark`](../contracts/payoffs.ark), [`protocol/payoff.ts`](../protocol/payoff.ts), [`app/src/terms.ts`](../app/src/terms.ts).

In all formulas below:
- $Q$ is the vault collateral in sats (`BTC locked` in Earn; locked by desk in Protect), $N$ is the hedged BTC notional (`BTC hedged` in Protect), and $P$ is the option premium paid upfront in sats.
- **`side 0`** (client writes option — *Earn*): client locks $Q$ in the vault, receives $P$ immediately; at expiry client holds $(Q - p_h(S_T)) + P$ sats.
- **`side 1`** (client buys option — *Protect*, *Upside*): client pays $P$, desk locks $Q$ in the vault. For *Protect*, client keeps $N$ outside the vault so expiry BTC is $N + p_h(S_T) - P$ sats. For *Upside*, net BTC is $p_h(S_T) - P$ sats.

### 2.1 Summary of All Five Contract Payoff Kinds

| Kind | Contract Name | Limit Constraint | Holder Payout $p_h(S_T)$ (sats) | App Collateral Sizing $Q$ | Client Products |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`0`** | Covered Call / Bitcoin Discount Certificate | $L = 0$ | $\begin{cases} 0 & S_T \le K \\ \lfloor Q(S_T - K)/S_T \rfloor & S_T > K \end{cases}$ | $Q = \text{BTC locked}$ | **Earn → Capped upside** (`side 0`) |
| **`1`** | Inverse Limited Put (`Half`) | $L = 0$ (implicit floor $K/2$, $N = Q$) | $\begin{cases} 0 & S_T \ge K \\ \min\!\big(Q,\; \lfloor Q(K - S_T)/S_T \rfloor\big) & S_T < K \end{cases}$ | `side 1`: $Q = N$<br>`side 0`: $Q = \text{BTC locked}$ | **Protect** (`side 1`, `−50%`)<br>**Earn → Downside risk** (`side 0`, `−50%`) |
| **`2`** | Bounded Put Spread *(legacy linear in BTC)* | $0 < L < K$ | $\begin{cases} 0 & S_T \ge K \\ \lfloor Q(K - S_T)/(K - L) \rfloor & L < S_T < K \\ Q & S_T \le L \end{cases}$ | Preserved for existing V1 vaults | Existing V1 positions only |
| **`3`** | Bounded Call Spread *(linear in BTC)* | $K < L \le \text{PRICE\_MAX}$ | $\begin{cases} 0 & S_T \le K \\ \lfloor Q(S_T - K)/(L - K) \rfloor & K < S_T < L \\ Q & S_T \ge L \end{cases}$ | `side 1`: $Q = \left\lceil \dfrac{N(L - K)}{L} \right\rceil$ | **Upside** (`side 1`) |
| **`4`** | **Capped Inverse Put** *(linear in USD on $[L, K]$)* | $0 < L < K$ | $\begin{cases} 0 & S_T \ge K \\ \min\!\big(Q,\; \lfloor N(K - S_T)/S_T \rfloor\big) & L < S_T < K \\ Q & S_T \le L \end{cases}$<br>where $N = \lfloor Q \cdot L / (K - L) \rfloor$ | `side 1`: $Q = \left\lceil \dfrac{N(K - L)}{L} \right\rceil$<br>`side 0`: $Q = \text{BTC locked}$ | **Protect** (`side 1`, `−20% / −30%`)<br>**Earn → Downside risk** (`side 0`, `−20% / −30%`) |

### 2.2 Dollar-Value Geometry of Each Active Kind (Ignoring Rounding & Dust)

*In the continuous dollar-value expressions below, $Q, N, P$ are expressed in BTC and $S_T, K, L$ in USD (whereas on-chain integer formulas in Section 2.1 operate in satoshis and USD cents).*

1. **`kind 0` (Covered Call / Discount Certificate, `side 0`):**
   - Writer receives $p_w(S_T) = \min\!\big(Q,\; Q\frac{K}{S_T}\big)$ BTC.
   - Pre-premium USD value of the vault is $\min(Q S_T,\; Q K)$: 1-for-1 with BTC below $K$, capped at $Q K$ above $K$. On the UI charts, the upfront BTC premium $P$ is valued once at trade-open spot $S_0$ ($P_0^{\text{USD}} = P S_0$), giving a flat cap of $Q K + P_0^{\text{USD}}$ above $K$ (while actual settlement remains in BTC).

2. **`kind 1` & `kind 4` (Capped Inverse Put — `Half` and `−20% / −30%`):**
   - Let $L = K/2$ for `kind 1` (so $N = Q$) and $0 < L < K$ for `kind 4` (where $Q = N\frac{K - L}{L} \iff N = Q\frac{L}{K - L}$).
   - Buyer's exact continuous BTC payout is $p_h(S_T) = \min\!\big(Q,\; N\frac{\max(K - S_T, 0)}{S_T}\big)$, whose exact USD payoff is:
     $$S_T \cdot p_h(S_T) = \min\!\big(Q S_T,\; N\max(K - S_T, 0)\big) = N\max(K - S_T, 0) - N\frac{K}{L}\max(L - S_T, 0).$$
   - **Protect (`side 1`, buyer holds $N$ BTC outside the vault):**
     - $S_T \ge K$: $N S_T$ USD pre-cost (uncapped upside).
     - $L \le S_T < K$: $N S_T + N(K - S_T) = N K$ USD (**exact flat pre-cost dollar floor**). On the UI charts, subtracting the fixed trade-open USD premium $P_0^{\text{USD}} = P S_0$ gives a flat after-cost floor of $N K - P_0^{\text{USD}}$ throughout $[L, K]$. (If the buyer instead funded $P$ BTC out of the hedged $N$ BTC, total BTC-revalued expiry USD is $N K - P S_T$.)
     - $S_T < L$: $(N + Q)S_T = N\frac{K}{L}S_T$ USD (vault delivers its full capped $Q$ BTC; it does **not** knock out to zero).
   - **Earn → Downside risk (`side 0`, writer locks $Q$ BTC):**
     - $S_T \ge K$: writer keeps all $Q$ BTC plus upfront premium $P$.
     - $L \le S_T < K$: writer gives up $N(K - S_T)/S_T$ BTC, so pre-premium USD value is $Q S_T - N(K - S_T) = Q\frac{K}{K - L}S_T - N K$ — a dollar slope of $\frac{K}{K - L}\times$ holding (`2×` at `Half`, `~3.3×` at `−30%`, `~5×` at `−20%`).
     - $S_T \le L$: buyer receives all $Q$ BTC; writer keeps the upfront premium $P$ (shown as a flat $+P_0^{\text{USD}}$ on the UI charts) and loses nothing beyond $Q$.

3. **`kind 2` (Legacy Bounded Put Spread, linear in BTC, preserved for V1 positions):**
   - Pre-cost USD value for a holder of $N$ BTC is quadratic on $[L, K]$, bulging above $N K$ by $+\frac{N(K - L)^2}{4L}$ at $S^* = (K + L)/2$.

4. **`kind 3` (Bounded Call Spread, BTC-linear, $Q = \lceil N(L - K)/L \rceil$):**
   - Linear in BTC on $[K, L]$, sized so at $S_T = L$ the USD payout equals $Q L = N(L - K)$; above $L$ the holder receives the fixed $Q$ BTC.

5. **`kind 5` (USD-Flat Vertical Call Spread, V3 only, $0 < K < L \le \text{PRICE\_MAX}$):**
   - Derived notional $N = \lfloor Q L / (L - K) \rfloor$; capped settlement price $S_c = \min(S_T, L)$.
   - Holder receives $p_h(S_T) = \min\!\big(Q,\; \lfloor N \max(S_c - K, 0) / S_T \rfloor\big)$ BTC.
   - At $S_T = L$ the holder receives $Q$ BTC (USD $= Q L$). For $S_T > L$, the BTC payout shrinks as $Q L / S_T$ so the holder's USD payout stays **strictly flat at $Q L$** (zero residual BTC delta above the cap). Overflow bound: $N (S_c - K) \le Q L \le 10^{18} < 2^{63} - 1$.

6. **`kind 6` (Inverse Straddle / Strangle, V3 only, $0 < K \le L \le \text{PRICE\_MAX}$, dormant by default):**
   - $K$ is the put strike and $L$ is the call strike ($K = L$ is a straddle). The put wing ($S_T < K$) and call wing ($S_T > L$) are mutually exclusive, so a **single $1\times$ collateral vault** covers both:
     $$p_h(S_T) = \begin{cases} \min(Q, Q(K - S_T)/S_T) & S_T < K, \\ 0 & K \le S_T \le L, \\ Q(S_T - L)/S_T & S_T > L. \end{cases}$$
   - Enforces a 1-day minimum tenor (`86,400 s`) and minimizes over a 16-step interior grid across `[oracle, exchange]` when the desk buys (`side 0`), since fair value is quasi-convex in spot.

7. **Atomic Multi-Leg Netting (`BatchOptionIntentV1`, 2–4 legs):**
   - Let $C_u = \sum_{i:\,\text{side}_i=0} Q_i$, $C_d = \sum_{i:\,\text{side}_i=1} Q_i$, $P_u = \sum_{i:\,\text{side}_i=1} P_i$, $P_d = \sum_{i:\,\text{side}_i=0} P_i$, and optional builder fee $F = \lfloor (\sum_i P_i) \cdot b / 10{,}000 \rfloor$.
   - Signed net premium from the user's perspective is $\Delta = P_u + F - P_d$.
   - If $\Delta \ge 0$: `userDeposit` $= C_u + \Delta$, `userPayout` $= 0$.
   - If $\Delta < 0$ and $-\Delta > \text{DUST}$: `userDeposit` $= C_u$, `userPayout` $= -\Delta$.
   - If $0 < -\Delta \le \text{DUST}$ (zero-cost collar dust zone): net $-\Delta$ directly against `userDeposit` $= C_u - (-\Delta)$ (when $> \text{DUST}$) with `userPayout` $= 0$, conserving every satoshi while satisfying `userPayout == 0 || userPayout > DUST` on script.
   - Since $0 < P_i < Q_i$ on every leg, desk net outlay $C_u + C_d + \text{userPayout} + F - \text{userDeposit}$ is strictly positive in every regime.

### 2.3 Quant Acceptance Test & Worked Payoff Table

Parameters: $K = \$53{,}500$, settlement $S_T = \$50{,}000$, `BTC hedged` $N = 1\text{ BTC}$ (Protect) and `BTC locked` $Q = 1\text{ BTC}$ (Earn):

| Position | Kind | Strike $K$ | Lower Limit $L$ | Vault Collateral $Q$ | Derived $N$ | Payout at $S_T = \$50{,}000$ | Payout at $S_T \le L$ |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Protect (`1 BTC` hedged, `−20%`)** | `4` | `$53,500` | `$43,000` | `24,418,605 sats` (`₿0.2442`) | `100,000,001 sats` | **`7,000,000 sats` (`0.07 BTC` = `$3,500`)** | `24,418,605 sats` (`100%` of $Q$) |
| **Protect (`1 BTC` hedged, `−30%`)** | `4` | `$53,500` | `$37,500` | `42,666,667 sats` (`₿0.4267`) | `100,000,000 sats` | **`7,000,000 sats` (`0.07 BTC` = `$3,500`)** | `42,666,667 sats` (`100%` of $Q$) |
| **Protect (`1 BTC` hedged, `Half`)** | `1` | `$53,500` | `$26,750` (`0`) | `100,000,000 sats` (`₿1.0000`) | `100,000,000 sats` | **`7,000,000 sats` (`0.07 BTC` = `$3,500`)** | `100,000,000 sats` (`100%` of $Q$) |
| **Earn matching Protect (`−20%`)** | `4` | `$53,500` | `$43,000` | `24,418,605 sats` (`₿0.2442`) | `100,000,001 sats` | Writer gives up **`7,000,000 sats` (`0.07 BTC`)** | Writer gives up `24,418,605 sats` |
| **Earn (`1 BTC` locked, `−20%`)** | `4` | `$53,500` | `$43,000` | `100,000,000 sats` (`₿1.0000`) | `409,523,809 sats` | Writer gives up **`28,666,666 sats` (`~0.2867 BTC`)** | Writer gives up `100,000,000 sats` |

---

## 3. Option Pricing Engine, IV Surface & Desk Guards

Source: [`protocol/pricing.ts`](../protocol/pricing.ts), [`protocol/deribit.ts`](../protocol/deribit.ts), [`desk/guards.ts`](../desk/guards.ts), [`app/src/terms.ts`](../app/src/terms.ts).

### 3.1 Model Setup and Change of Numeraire ($\mathbb{Q}_{\text{USD}} \to \mathbb{Q}_{\text{BTC}}$)

We price BTC-settled European payoffs under Black-Scholes with zero drift ($r = 0$, matching Deribit inverse option conventions). Let $s = \sigma\sqrt{T}$ and define for any strike $X > 0$:
$$d_1(X) = \frac{\ln(S_0 / X) + \tfrac{1}{2}s^2}{s}, \qquad d_2(X) = d_1(X) - s.$$
The standard normal CDF $N(x) = \frac{1}{2}\big(1 + \operatorname{erf}(x/\sqrt{2})\big)$ is evaluated using the Abramowitz–Stegun 7.1.26 rational approximation (max error $< 1.5 \times 10^{-7}$).

For any contract whose BTC payout is $p_h(S_T) = Q \cdot f(S_T)$ ($f(S_T) \in [0, 1]$), its arbitrage-free present value in **BTC** is:
$$V_{\text{BTC}} = \frac{1}{S_0}\,\mathbb{E}^{\mathbb{Q}_{\text{USD}}}\!\left[S_T \cdot Q\,f(S_T)\right] = Q\,\mathbb{E}^{\mathbb{Q}_{\text{BTC}}}\!\left[f(S_T)\right],$$
where $\frac{d\mathbb{Q}_{\text{BTC}}}{d\mathbb{Q}_{\text{USD}}} = \frac{S_T}{S_0}$ shifts $\ln(S_T/S_0)$ to $\mathcal{N}(+\tfrac{1}{2}s^2, s^2)$ under $\mathbb{Q}_{\text{BTC}}$ ($\mathbb{E}^{\mathbb{Q}_{\text{BTC}}}[S_T] = S_0 e^{s^2}$), giving:
$$P_{\mathbb{Q}_{\text{BTC}}}(X) = X\,N(-d_1(X)) - S_0 e^{s^2}\,N(-(d_1(X) + s)),$$
$$C_{\mathbb{Q}_{\text{BTC}}}(X) = S_0 e^{s^2}\,N(d_1(X) + s) - X\,N(d_1(X)).$$

### 3.2 Closed-Form Fair Value Fractions ($V_{\text{BTC}} / Q$)

Define the standard BTC-settled vanilla call and put fractions (where the $1/S_T$ inverse payoff cancels $S_T$, so they depend purely on $\mathbb{Q}_{\text{USD}}$):
$$\operatorname{Call}_{\text{BTC}}(X) = N(d_1(X)) - \frac{X}{S_0}N(d_2(X)), \qquad \operatorname{Put}_{\text{BTC}}(X) = \frac{X}{S_0}N(-d_2(X)) - N(-d_1(X)).$$

| Kind | Exact Fair Fraction $F = V_{\text{BTC}} / Q$ | Function in [`protocol/pricing.ts`](../protocol/pricing.ts) |
| :--- | :--- | :--- |
| **`0`** | $\operatorname{Call}_{\text{BTC}}(K) = N(d_1(K)) - \dfrac{K}{S_0}N(d_2(K))$ | `callFairFractionBtc` |
| **`1`** | $\operatorname{Put}_{\text{BTC}}(K) - 2\,\operatorname{Put}_{\text{BTC}}(K/2)$ | `limitedPutFairFractionBtc` |
| **`2`** *(legacy)* | $\dfrac{P_{\mathbb{Q}_{\text{BTC}}}(K) - P_{\mathbb{Q}_{\text{BTC}}}(L)}{K - L}$ | `linearSpreadFairFraction(2, ...)` |
| **`3`** | $\dfrac{C_{\mathbb{Q}_{\text{BTC}}}(K) - C_{\mathbb{Q}_{\text{BTC}}}(L)}{L - K}$ | `linearSpreadFairFraction(3, ...)` |
| **`4`** | $\dfrac{L\,\operatorname{Put}_{\text{BTC}}(K) - K\,\operatorname{Put}_{\text{BTC}}(L)}{K - L}$ | `cappedInversePutFairFractionBtc` |
| **`5`** *(V3)* | $\dfrac{L\,\big(\operatorname{Call}_{\text{BTC}}(K) - \operatorname{Call}_{\text{BTC}}(L)\big)}{L - K}$ | `usdFlatCallSpreadFairFractionBtc` |
| **`6`** *(V3)* | $\operatorname{Call}_{\text{BTC}}(L) + \operatorname{Put}_{\text{BTC}}(K) - 2\,\operatorname{Put}_{\text{BTC}}(K/2)$ | `strangleFairFractionBtc` |

All seven formulas are verified against 4,000-step numerical quadrature to `< 1e-5` in [`protocol/pricing.test.ts`](../protocol/pricing.test.ts) and [`protocol/greeks.test.ts`](../protocol/greeks.test.ts). Exact closed-form Greeks (`delta`, `deltaCoin`, `gamma`, `thetaUsdPerDay`, `vegaUsdPerIvPt`, `probItm`) for all kinds `0..6` live in [`protocol/greeks.ts`](../protocol/greeks.ts). At $L = K/2$, `cappedInversePutFairFractionBtc` reduces **identically** to `limitedPutFairFractionBtc` (`kind 1`).

### 3.3 Deribit Implied-Volatility Surface (`protocol/deribit.ts`)

1. **Universe:** Public Deribit BTC option book (`get_book_summary_by_currency`), cached for 30 s (stale fallback up to 5 min). Expiries within 6 hours (`expiry < now + 21,600 s`) are excluded.
2. **Option-type split:** Calls (`kind 0, 3`) sample call marks; puts (`kind 1, 2, 4`) sample put marks (falling back to the combined book only if the side is empty).
3. **Strike interpolation:** Linear interpolation in strike on each bracketing expiry; flat extrapolation beyond wing strikes.
4. **Time interpolation (total variance):** Between bracketing expiries $e_{\text{lo}} < e < e_{\text{hi}}$ with weight $w = \frac{t - t_{\text{lo}}}{t_{\text{hi}} - t_{\text{lo}}}$:
   $$v(t) = (1 - w)\,\sigma_{\text{lo}}^2 t_{\text{lo}} + w\,\sigma_{\text{hi}}^2 t_{\text{hi}}, \qquad \sigma(t) = \operatorname{clamp}\!\left(\sqrt{\frac{v(t)}{t}},\; 0.20,\; 2.00\right).$$
5. **Single-strike sampling note:** `deribitOptionQuote` queries $\sigma$ at the primary strike $K$ for both legs of multi-strike payoffs (`kinds 2, 3, 4`).

### 3.4 Desk Spread, Rounding, and Execution Guards

Source: [`protocol/pricing.ts`](../protocol/pricing.ts), [`desk/guards.ts`](../desk/guards.ts).

- **Default desk spread:** `DESK_SPREAD_BPS = 1000` ($s_{\text{desk}} = 10\%$ of theoretical fair value). Matching `side 0` and `side 1` contracts compute the exact same fair value $V_{\text{fair}} = Q \cdot F$:
  - `side 0` (desk buys option from Earn writer): $P = \lfloor V_{\text{fair}} \cdot (1 - s_{\text{desk}}) \rfloor$.
  - `side 1` (desk sells option to Protect / Upside buyer): $P = \lceil V_{\text{fair}} \cdot (1 + s_{\text{desk}}) \rceil$.
  - Quotes are rejected if $P \le 330$ (`DUST`) or $P \ge Q$.
- **Oracle freshness & spot basis guard (`optionSpot`):** DIA oracle age in $[-60\text{ s}, 90\text{ s}]$; basis against multi-exchange median spot $\le 50\text{ bps}$ ($0.50\%$).
- **Adverse spot pricing (`adverseSpotCents`):** Desk prices at $\min(S_{\text{oracle}}, S_{\text{exch}})$ when long call (`kind 0, 3`, `side 0`) or short put (`kind 1, 2, 4`, `side 1`), and $\max(S_{\text{oracle}}, S_{\text{exch}})$ otherwise.
- **Stale-fill guard (`optionFillAllowed`):** Refuses to fund an intent if live adverse fair value $V_{\text{live}}$ breaches $P > V_{\text{live}}$ (`side 0`) or $V_{\text{live}} > P$ (`side 1`).

### 3.5 Client UI Terms, Upfront Payouts, Implied Probability & Step Bounds

Source: [`app/src/terms.ts`](../app/src/terms.ts), [`app/src/staged.ts`](../app/src/staged.ts).

- **Inputs:** Labeled `BTC hedged` ($N$) in Protect and `BTC locked` ($Q$) in Earn (`Sell your upside` and `Sell downside protection`). Selecting `1 BTC` in Earn always locks `1 BTC` across every lower limit (`−20%`, `−30%`, `Half`).
- **Grids:** Strikes and limits round to `$500` (`50,000` cents). Expiries snap to the closest Friday `08:00 UTC` within `[2d, 180d]`.
- **Upfront return (`premiumRate`):** Earn displays the actual single-term upfront return $r_{\text{term}} = P / Q$ (for the chosen term $d = \max(1, \operatorname{round}((\text{expiry} - \text{now})/86400))$) and dollar/BTC upfront payout rather than annualized APR/APY, avoiding misleading triple-digit annualized headlines on short-dated or leveraged downside protection.
- **Implied finish chance (`chanceBeyond`):** Market-implied risk-neutral probability under $\mathbb{Q}_{\text{USD}}$ ($N(d_2)$ above, $1 - N(d_2)$ below; not a forecast).
- **Pre-selection step bounds (`yieldRange`, `protectCostRange`):** Date and Start steps sweep all remaining `(start, stop)` choices and display `"from $X"` (Protect) and `"up to $X"` / `"up to Y%"` (Earn).
- **Chart premium accounting (`valueAt`, `valueChart`):** Charts and hover readouts value the upfront BTC premium once in dollars at the opening/quote BTC price ($P_0^{\text{USD}} = P \cdot S_0$), adding it to Earn and subtracting it from Protect/Upside across every hypothetical settlement price. The contract itself still collects, pays, and settles in BTC.

---

## 4. Capped Inverse Put (`kind 4`) Symmetry, Monotonicity & V1 Compatibility

### 4.1 Strict Protect Cost Monotonicity vs. Legacy `kind 2`

For $N = 0.1\text{ BTC}$ hedged at $S_0 = K = \$60{,}000$, $T = 30\text{ d}$, $\sigma = 50\%$, `+10%` spread:

| Lower Limit $L$ | Desk Collateral $Q$ | Legacy `kind 2` / `kind 1` Ask | Active `kind 4` / `kind 1` Fair | Active `kind 4` / `kind 1` Ask |
| :--- | ---: | ---: | ---: | ---: |
| `−20%` (`$48,000`) | `₿0.025000` | `$376.01` | `530,231 sats` (`$318.14`) | `583,255 sats` (**`$349.95`**) |
| `−30%` (`$42,000`) | `₿0.042857` | `$450.51` *(inverted > −50%)* | `567,825 sats` (`$340.70`) | `624,608 sats` (**`$374.76`**) |
| `−50%` (`$30,000`, `kind 1`) | `₿0.100000` | `$377.11` | `571,378 sats` (`$342.83`) | `628,516 sats` (**`$377.11`**) |

Because `kind 4` eliminates the mid-band BTC-linear hump ($+\frac{N(K-L)^2}{4L}$), pre-cost Protect value is dead flat at $N K$ across $[L, K]$ and cost increases strictly monotonically as the floor lowers (`$349.95 < $374.76 < $377.11`).

### 4.2 V1 / V2 Backward Compatibility

Adding `kind 4` to [`contracts/payoffs.ark`](../contracts/payoffs.ark) changes the compiled script bytecode (and therefore Taproot address) of `OptionVault` and `TokenizedPool`. To preserve settlement, refunds, reboarding, and position recovery for all existing open positions:

- Frozen V1 bytecode artifacts live in [`contracts/legacy/option_vault_v1.artifact.json`](../contracts/legacy/option_vault_v1.artifact.json) and [`contracts/legacy/tokenized_pool_v1.artifact.json`](../contracts/legacy/tokenized_pool_v1.artifact.json), routed via `program_id = "SovereignOptionVaultV1"` / `"SovereignTokenizedPoolV1"`.
- New positions are issued under `program_id = "SovereignOptionVaultV2"` / `"SovereignTokenizedPoolV2"` (`contracts/option_vault.artifact.json` / `contracts/tokenized_pool.artifact.json`).
- Legacy NIP-78 announcements, `book.json` rows, and browser `localStorage` records without a `program_id` default to V1 and continue to bind, settle (with original `kind 2` payoff), refund, and reboard untouched.

---

## 5. BTC-Denominated Hashprice Positions (`HashpricePosition`)

Source: [`contracts/hashprice_position.ark`](../contracts/hashprice_position.ark), [`protocol/hashprice.ts`](../protocol/hashprice.ts).

Unlike the BTC/USD options above, `HashpricePosition` is **100% BTC-denominated** — no USD exchange rate enters settlement.

### 5.1 Contract Bounds and 4-Leg Payoff Equations

- **Unit:** 1 token unit = `1 PH/s` over Bitcoin mainnet block range $[\text{startBlock}, \text{endBlock})$.
- **Bounds:** $1 \le q \le Q_{\max} = 10^6\text{ PH/s}$; $0 \le K \le C \le \text{SATS\_MAX} = 10^{12}\text{ sats}$ (`10,000 BTC`); `DUST = 330` sats carrier kept inside the pool coin.
- **Underlying (`hashprice`, $H$):** Total satoshis earned by `1 PH/s` across $[\text{startBlock}, \text{endBlock})$ from Bitcoin block subsidies + transaction fees at realized network difficulty.

For each `1 PH/s` unit, `issue(q)` locks $q \cdot C$ sats and mints $q$ of each of the four leg tokens (`longCall`, `shortCall`, `longPut`, `shortPut`). At settlement with realized hashprice $H \in [0, 10^{12}]$, let $\text{callRoom} = C - K$:

$$\begin{aligned}
\text{longCall}(H)  &= \min\!\big(\max(H - K,\; 0),\; C - K\big), & \text{shortCall}(H) &= (C - K) - \text{longCall}(H), \\
\text{longPut}(H)   &= \min\!\big(\max(K - H,\; 0),\; K\big),     & \text{shortPut}(H)  &= K - \text{longPut}(H).
\end{aligned}$$

The four legs pair cleanly into the two traded forward bundles:

- **Buy exposure (`long` pair = `longCall + shortPut`):** $\text{longPair}(H) = \min(H,\; C)$.
- **Protect revenue (`short` pair = `shortCall + longPut`):** $\text{shortPair}(H) = C - \min(H,\; C)$.

**Conservation invariant:** $\text{longCall} + \text{shortCall} + \text{longPut} + \text{shortPut} = \text{longPair}(H) + \text{shortPair}(H) \equiv C$ for every $H \ge 0$.

### 5.2 Worked 4-Leg Payoff Table ($K = 5{,}000{,}000\text{ sats}$, $C = 10{,}000{,}000\text{ sats}$ per 1 PH/s)

| Realized Hashprice $H$ | `longCall` | `shortCall` | `longPut` | `shortPut` | Buy Exposure (`longPair`) | Protect Revenue (`shortPair`) | Sum |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `0` | `0` | `5,000,000` | `5,000,000` | `0` | `0` | `10,000,000` | `10,000,000` |
| `2,500,000` | `0` | `5,000,000` | `2,500,000` | `2,500,000` | `2,500,000` | `7,500,000` | `10,000,000` |
| `5,000,000` | `0` | `5,000,000` | `0` | `5,000,000` | `5,000,000` | `5,000,000` | `10,000,000` |
| `7,500,000` | `2,500,000` | `2,500,000` | `0` | `5,000,000` | `7,500,000` | `2,500,000` | `10,000,000` |
| `10,000,000` | `5,000,000` | `0` | `0` | `5,000,000` | `10,000,000` | `0` | `10,000,000` |
| `12,000,000` | `5,000,000` | `0` | `0` | `5,000,000` | `10,000,000` | `0` | `10,000,000` |

### 5.3 Oracle Attestation (`HashpricePosition.settle`)

`settle(hashprice, oracleSig)` verifies a BIP340 Schnorr signature from `oraclePk` over the 24-byte little-endian preimage:
$$\text{msgHash} = \operatorname{SHA256}\!\big(\operatorname{le64}(\text{startBlock}) \;\|\; \operatorname{le64}(\text{endBlock}) \;\|\; \operatorname{le64}(H)\big),$$
and locks $\operatorname{le64}(H)$ into `STATE_PACKET (32)` on the pool coin. Holders then call `redeem(qLongCall, qShortCall, qLongPut, qShortPut)` for any combination of legs.

### 5.4 Network Hashprice, Series Specification, Mark & Bundle Quoting

Source: [`protocol/hashprice.ts`](../protocol/hashprice.ts).

1. **Instantaneous network hashprice (`satsPerPhDayOf`):** With Bitcoin difficulty $D$ and average total block reward $R$ (subsidy + fees, in sats):
   $$\text{satsPerPhDay} = \frac{86{,}400 \cdot R \cdot 10^{15}}{D \cdot 2^{32}}, \qquad \text{networkHashrate}_{\text{EH/s}} = \frac{D \cdot 2^{32}}{600 \cdot 10^{18}}.$$
2. **Realized block-range hashprice (`realizedHashpriceFromBlocks`):** Summed across every mined block $b \in [\text{startBlock}, \text{endBlock})$:
   $$H = \operatorname{round}\!\left(\sum_{b} \frac{600 \cdot R_b \cdot 10^{15}}{D_b \cdot 2^{32}}\right).$$
3. **Standardized series (`hashpricePositionSpec`):** $\text{blockCount} = 144 \times \text{days}$ (`30d = 4,320`, `90d = 12,960`), $K = \operatorname{round}_{10{,}000}(\text{satsPerPhDay} \times \text{days})$, and $C = 2K$.
4. **Indicative live mark (`computeHashpriceMark`):** $\hat{H} = H_{\text{accrued}} + \lfloor \text{satsPerPhDay} \cdot (\text{endBlock} - h) / 144 \rfloor$.
5. **Forward bundle desk quotes (`quoteHashpriceBundles`):** With `HASHPRICE_FORWARD_SPREAD_BPS = 150` ($1.5\%$ half-spread):
   $$\text{fairLong} = \operatorname{clamp}(\hat{H},\; 1,\; C - 1), \qquad \text{fairShort} = C - \text{fairLong},$$
   $$\delta = \max\!\left(1,\; \left\lceil \frac{\min(\text{fairLong}, \text{fairShort}) \cdot \text{bps}}{10{,}000} \right\rceil\right),$$
   $$\text{longBid/Ask} = \text{fairLong} \mp \delta, \qquad \text{shortBid/Ask} = \text{fairShort} \mp \delta \quad (\text{clamped to } [1, C - 1]),$$
   preserving $\text{longAsk} + \text{shortAsk} \ge C$ and $\text{longBid} + \text{shortBid} \le C$.
