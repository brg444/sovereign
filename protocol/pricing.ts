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

/** BTC-settled European call fair fraction per 1 BTC notional (r = 0): N(d1) - (K / S0) * N(d2). */
export function callFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return spot > strike ? (spot - strike) / spot : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / s;
  const d2 = d1 - s;
  return Math.max(0, normCdf(d1) - (strike / spot) * normCdf(d2));
}

/** BTC-settled European put fair fraction per 1 BTC notional (r = 0): (K / S0) * N(-d2) - N(-d1). */
export function putFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return strike > spot ? (strike - spot) / spot : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / s;
  const d2 = d1 - s;
  return Math.max(0, (strike / spot) * normCdf(-d2) - normCdf(-d1));
}

// Kind 1 limited inverse put caps at 1 BTC for S_T <= K/2: Put_BTC(K) - 2 * Put_BTC(K/2).
export function limitedPutFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  const full = putFairFractionBtc(spot, strike, years, vol);
  const capOffset = 2 * putFairFractionBtc(spot, strike / 2, years, vol);
  return Math.max(0, Math.min(1, full - capOffset));
}

// Kind 4 capped inverse put (0 < L < K): (L * Put_BTC(K) - K * Put_BTC(L)) / (K - L).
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

// Kind 5 USD-flat vertical call spread (0 < K < L): L * (Call_BTC(K) - Call_BTC(L)) / (L - K).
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

// Kind 6 single-vault straddle/strangle (0 < K_p <= K_c): Call_BTC(K_c) + LimitedPut_BTC(K_p).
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

// Q_BTC expectations (numeraire S_T / S_0 shifts log-drift to +0.5 * s^2).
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

// Kinds 2 & 3 linear-in-BTC spreads priced under Q_BTC.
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
