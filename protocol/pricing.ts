import { DESK_SPREAD_BPS, DUST_SATS, type OptionKind, type OptionSide } from "./constants.ts";

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-a * a);
  return sign * y;
}

export function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/**
 * Black-Scholes fair value of a BTC-settled European call per 1 BTC notional (r = 0):
 *   E^Q_USD[ max(S_T - K, 0) ] / S_0 = N(d1) - (K / S_0) * N(d2)
 * Note: Under USD risk-neutral measure, a BTC-settled call paying (S_T - K)/S_T BTC
 * is equivalent to 1/S_0 of a USD call: V_BTC = (S_0 N(d1) - K N(d2)) / S_0.
 */
export function callFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return spot > strike ? (spot - strike) / spot : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / s;
  const d2 = d1 - s;
  return Math.max(0, normCdf(d1) - (strike / spot) * normCdf(d2));
}

/**
 * Black-Scholes fair value of a BTC-settled European put per 1 BTC notional (r = 0):
 *   V_BTC = ((K / S_0) * N(-d2) - N(-d1))
 * For a limited inverse put capped at 1 BTC (`min(1, (K - S_T)/S_T)`), the cap kicks in
 * when S_T <= K / 2, which is equivalent to subtracting 2 * Put(K / 2) in USD? Wait:
 * Exact payoff in USD: S_T * min(1, max(K - S_T, 0) / S_T) = min(S_T, max(K - S_T, 0)):
 *   - For S_T >= K:      0
 *   - For K/2 <= S_T < K: K - S_T
 *   - For S_T < K/2:     S_T = (K - S_T) - (K - 2*S_T) = Put(K) - 2 * Put(K/2)
 * Exact identity! So limited inverse put fair value in BTC = Put(K) - 2 * Put(K/2) / S_0.
 */
export function putFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return strike > spot ? (strike - spot) / spot : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / s;
  const d2 = d1 - s;
  return Math.max(0, (strike / spot) * normCdf(-d2) - normCdf(-d1));
}

export function limitedPutFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  const full = putFairFractionBtc(spot, strike, years, vol);
  const capOffset = 2 * putFairFractionBtc(spot, strike / 2, years, vol);
  return Math.max(0, Math.min(1, full - capOffset));
}

/**
 * Exact Black-Scholes fair value fraction (of `collateral` Q BTC) for a capped inverse put
 * (`contracts/payoffs.ark` kind 4, `0 < L < K`):
 *   notional N = Q * L / (K - L)
 *   BTC payout = min(Q, N * max(K - S_T, 0) / S_T)
 *   USD payout = N * max(K - S_T, 0) - N * (K / L) * max(L - S_T, 0)
 *   V_BTC / Q  = (L * Put_BTC(K) - K * Put_BTC(L)) / (K - L)
 * Reduces identically to `limitedPutFairFractionBtc` when `L = K / 2` (`N = Q`).
 */
export function cappedInversePutFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0) || limit >= strike) return 0;
  const pK = putFairFractionBtc(spot, strike, years, vol);
  const pL = putFairFractionBtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (limit * pK - strike * pL) / (strike - limit)));
}

/**
 * Exact Black-Scholes fair value fraction (of `collateral` Q BTC) for a USD-flat vertical
 * call spread (`contracts/payoffs_v3.ark` kind 5, `0 < K < L`):
 *   notional N = Q * L / (L - K)
 *   BTC payout = N * max(min(S_T, L) - K, 0) / S_T  (peaks at Q when S_T = L)
 *   USD payout = N * (max(S_T - K, 0) - max(S_T - L, 0))  (exact flat Q * L cap for S_T >= L)
 *   V_BTC / Q  = L * (Call_BTC(K) - Call_BTC(L)) / (L - K)
 */
export function usdFlatCallSpreadFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > strike)) return 0;
  const cK = callFairFractionBtc(spot, strike, years, vol);
  const cL = callFairFractionBtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (limit * (cK - cL)) / (limit - strike)));
}

/**
 * Exact Black-Scholes fair value fraction (of `collateral` Q BTC) for a single-vault
 * bounded inverse straddle/strangle (`contracts/payoffs_v3.ark` kind 6, `0 < K_p <= K_c`):
 *   disjoint tails share 1x collateral Q:
 *   V_BTC / Q = Call_BTC(K_c) + LimitedPut_BTC(K_p)
 */
export function strangleFairFractionBtc(
  spot: number,
  putStrike: number,
  callStrike: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(putStrike > 0) || !(callStrike >= putStrike)) return 0;
  const putLeg = limitedPutFairFractionBtc(spot, putStrike, years, vol);
  const callLeg = callFairFractionBtc(spot, callStrike, years, vol);
  return Math.max(0, Math.min(1, putLeg + callLeg));
}

/**
 * BTC-measure expectations (`r = 0`, where numeraire change `dQ_BTC/dQ_USD = S_T/S_0`
 * gives `S_T = S_0 * exp(+0.5 * s^2 + s * W)` with `s = vol * sqrt(years)`):
 *   E^{Q_BTC}[max(K - S_T, 0)] = K * N(-d1) - S_0 * exp(s^2) * N(-(d1 + s))
 *   E^{Q_BTC}[max(S_T - K, 0)] = S_0 * exp(s^2) * N(d1 + s) - K * N(d1)
 */
function putExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, strike - spot);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, strike * normCdf(-d1) - fwd * normCdf(-(d1 + s)));
}

function callExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, spot - strike);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, fwd * normCdf(d1 + s) - strike * normCdf(d1));
}

/**
 * Exact BTC-measure fair value fraction (of `collateral` BTC) for linear-in-BTC
 * bounded spreads (`contracts/payoffs.ark` kinds 2 and 3):
 *   V_BTC / C = E^{Q_USD}[ (S_T / S_0) * f(S_T) ] = E^{Q_BTC}[ f(S_T) ]
 *   kind 2 (Put Spread K -> L):  (P_QBTC(K) - P_QBTC(L)) / (K - L)
 *   kind 3 (Call Spread K -> C): (C_QBTC(K) - C_QBTC(C)) / (C - K)
 */
export function linearSpreadFairFraction(
  kind: 2 | 3,
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0)) return 0;
  if (kind === 2) {
    if (limit >= strike) return 0;
    const pK = putExpectationQbtc(spot, strike, years, vol);
    const pL = putExpectationQbtc(spot, limit, years, vol);
    return Math.max(0, Math.min(1, (pK - pL) / (strike - limit)));
  }
  if (limit <= strike) return 0;
  const cK = callExpectationQbtc(spot, strike, years, vol);
  const cC = callExpectationQbtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (cK - cC) / (limit - strike)));
}

/** Fair value fraction of `collateral` for any supported Sovereign option kind. */
export function optionFairFraction(input: {
  kind: OptionKind;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
}): number {
  const { kind, spotCents, strikeCents, limitCents, years, vol } = input;
  if (kind === 0) return callFairFractionBtc(spotCents, strikeCents, years, vol);
  if (kind === 1) return limitedPutFairFractionBtc(spotCents, strikeCents, years, vol);
  if (kind === 4) return cappedInversePutFairFractionBtc(spotCents, strikeCents, limitCents, years, vol);
  if (kind === 5) return usdFlatCallSpreadFairFractionBtc(spotCents, strikeCents, limitCents, years, vol);
  if (kind === 6) return strangleFairFractionBtc(spotCents, strikeCents, limitCents, years, vol);
  return linearSpreadFairFraction(kind, spotCents, strikeCents, limitCents, years, vol);
}

/**
 * Desk quote premium in sats for a bilateral option RFQ:
 * - side 0 (client writes / Earn): desk buys the option at fair * (1 - spread), floored at DUST+1
 * - side 1 (client buys / Protect): desk sells the option at fair * (1 + spread), capped below collateral
 * Returns null if the quoted premium is dust or nonsensical (>= collateral).
 */
export function quoteOptionPremium(input: {
  kind: OptionKind;
  side: OptionSide;
  collateral: bigint;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
  spreadBps?: number;
}): { fairSats: bigint; premiumSats: bigint; fairFraction: number } | null {
  if (input.collateral <= DUST_SATS) return null;
  const fairFraction = optionFairFraction(input);
  if (!Number.isFinite(fairFraction) || fairFraction <= 0 || fairFraction >= 1) return null;

  const spread = (input.spreadBps ?? DESK_SPREAD_BPS) / 10_000;
  const fairFloat = Number(input.collateral) * fairFraction;
  const quotedFloat = input.side === 0
    ? Math.floor(fairFloat * Math.max(0, 1 - spread))
    : Math.ceil(fairFloat * (1 + spread));

  const fairSats = BigInt(Math.round(fairFloat));
  const premiumSats = BigInt(quotedFloat);
  if (premiumSats <= DUST_SATS || premiumSats >= input.collateral) return null;
  return { fairSats, premiumSats, fairFraction };
}

export type CoveredCallTier = {
  id: "balanced" | "standard" | "conservative";
  label: string;
  otmPct: number;
  strikeCents: number;
  fairSats: bigint;
  premiumSats: bigint;
  discountPct: number;
  annualizedPct: number;
};

/** Phase 1 flagship strike tiers (+12%, +15%, +20% OTM) for BTC/USD Covered Calls ("Bitcoin Discount Certificates"). */
export function coveredCallTiers(input: {
  spotCents: number;
  collateral: bigint;
  days: number;
  vol: number;
  spreadBps?: number;
}): CoveredCallTier[] {
  const defs: Array<{ id: CoveredCallTier["id"]; label: string; otmPct: number }> = [
    { id: "balanced", label: "+12% OTM", otmPct: 12 },
    { id: "standard", label: "+15% OTM", otmPct: 15 },
    { id: "conservative", label: "+20% OTM", otmPct: 20 },
  ];
  const years = input.days / 365;
  const out: CoveredCallTier[] = [];
  for (const def of defs) {
    // Round strike to nearest $500 (50,000 cents) for clean institutional strikes.
    const rawCents = input.spotCents * (1 + def.otmPct / 100);
    const strikeCents = Math.round(rawCents / 50_000) * 50_000;
    const quoted = quoteOptionPremium({
      kind: 0,
      side: 0,
      collateral: input.collateral,
      spotCents: input.spotCents,
      strikeCents,
      limitCents: 0,
      years,
      vol: input.vol,
      spreadBps: input.spreadBps,
    });
    if (!quoted) continue;
    const discountPct = (Number(quoted.premiumSats) / Number(input.collateral)) * 100;
    const annualizedPct = years > 0 ? discountPct / years : 0;
    out.push({
      ...def,
      strikeCents,
      fairSats: quoted.fairSats,
      premiumSats: quoted.premiumSats,
      discountPct,
      annualizedPct,
    });
  }
  return out;
}
