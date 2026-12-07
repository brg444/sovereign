import type { OptionKind, OptionSide } from "./constants.ts";
import { normCdf, optionFairFraction } from "./pricing.ts";

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const DAYS_PER_YEAR = 365;

export function normPdf(x: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/**
 * Closed-form USD-mark Black-Scholes sensitivities (matching Deribit/Derive conventions)
 * plus inverse coin-settled delta (`dV_BTC / dS`).
 *
 * Sign convention:
 * - `fairBtc` / `fairUsd` are always the unsigned holder claim (`>= 0`).
 * - `delta`, `deltaCoin`, `gamma`, `thetaUsdPerDay`, `vegaUsdPerIvPt` are signed by `side`:
 *   `+1` when client is holder (`side === 1`, long), `-1` when client is writer (`side === 0`, short).
 * - If `includeUnderlying` is true, adds `collateralBtc` (or `underlyingBtc`) to `delta` for spot BTC held.
 */
export type OptionGreeks = {
  fairBtc: number;
  fairUsd: number;
  /** `d(V_USD) / dS` in BTC equivalent (Deribit/Derive standard). */
  delta: number;
  /** `d(V_BTC) / dS` in BTC per `$1` spot move. */
  deltaCoin: number;
  /** `d²(V_USD) / dS²` in BTC per `$1` spot move. */
  gamma: number;
  /** `d(V_USD) / dt` per calendar day in USD (negative for long options). */
  thetaUsdPerDay: number;
  /** `d(V_USD) / d(vol) * 0.01` in USD per `+1%` IV point. */
  vegaUsdPerIvPt: number;
  /** Risk-neutral `Q_USD` probability that the option finishes in-the-money (`[0, 1]`). */
  probItm: number;
};

type RawUsdSens = {
  v: number;     // USD value
  dS: number;    // dV/dS (BTC)
  dSS: number;   // d²V/dS² (BTC / $)
  ds: number;    // dV/d(sigma * sqrt(T)) ($)
};

const ZERO_SENS: RawUsdSens = { v: 0, dS: 0, dSS: 0, ds: 0 };

function addSens(a: RawUsdSens, b: RawUsdSens, scaleB = 1): RawUsdSens {
  return {
    v: a.v + b.v * scaleB,
    dS: a.dS + b.dS * scaleB,
    dSS: a.dSS + b.dSS * scaleB,
    ds: a.ds + b.ds * scaleB,
  };
}

function scaleSens(a: RawUsdSens, k: number): RawUsdSens {
  return { v: a.v * k, dS: a.dS * k, dSS: a.dSS * k, ds: a.ds * k };
}

function vanillaCallUsd(S: number, X: number, s: number): RawUsdSens {
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S > X;
    return { v: itm ? S - X : 0, dS: itm ? 1 : 0, dSS: 0, ds: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const pdf1 = normPdf(d1);
  return {
    v: Math.max(0, S * normCdf(d1) - X * normCdf(d2)),
    dS: normCdf(d1),
    dSS: pdf1 / (S * s),
    ds: S * pdf1,
  };
}

function vanillaPutUsd(S: number, X: number, s: number): RawUsdSens {
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S < X;
    return { v: itm ? X - S : 0, dS: itm ? -1 : 0, dSS: 0, ds: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const pdf1 = normPdf(d1);
  return {
    v: Math.max(0, X * normCdf(-d2) - S * normCdf(-d1)),
    dS: -normCdf(-d1),
    dSS: pdf1 / (S * s),
    ds: S * pdf1,
  };
}

/**
 * Exact USD value and derivatives of `S * E^{Q_BTC}[max(S_T - X, 0)] = S² e^{s²} N(d1 + s) - S X N(d1)`.
 * Uses exact identity `S e^{s²} φ(d1 + s) ≡ X φ(d1)`.
 */
function qbtcCallUsd(S: number, X: number, s: number): RawUsdSens {
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S > X;
    return { v: itm ? S * (S - X) : 0, dS: itm ? 2 * S - X : 0, dSS: itm ? 2 : 0, ds: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d0 = d1 + s;
  const e2 = Math.exp(s * s);
  const nd0 = normCdf(d0);
  const nd1 = normCdf(d1);
  const pdf1 = normPdf(d1);
  return {
    v: Math.max(0, S * S * e2 * nd0 - S * X * nd1),
    dS: 2 * S * e2 * nd0 - X * nd1,
    dSS: 2 * e2 * nd0 + (X * pdf1) / (S * s),
    ds: 2 * s * S * S * e2 * nd0 + S * X * pdf1,
  };
}

/**
 * Exact USD value and derivatives of `S * E^{Q_BTC}[max(X - S_T, 0)] = S X N(-d1) - S² e^{s²} N(-(d1 + s))`.
 */
function qbtcPutUsd(S: number, X: number, s: number): RawUsdSens {
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S < X;
    return { v: itm ? S * (X - S) : 0, dS: itm ? X - 2 * S : 0, dSS: itm ? -2 : 0, ds: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d0 = d1 + s;
  const e2 = Math.exp(s * s);
  const nmd0 = normCdf(-d0);
  const nmd1 = normCdf(-d1);
  const pdf1 = normPdf(d1);
  return {
    v: Math.max(0, S * X * nmd1 - S * S * e2 * nmd0),
    dS: X * nmd1 - 2 * S * e2 * nmd0,
    dSS: (X * pdf1) / (S * s) - 2 * e2 * nmd0,
    ds: S * X * pdf1 - 2 * s * S * S * e2 * nmd0,
  };
}

function probAbove(S: number, X: number, s: number): number {
  if (!(S > 0) || !(X > 0)) return 0;
  if (!(s > 0)) return S > X ? 1 : 0;
  const d2 = (Math.log(S / X) - 0.5 * s * s) / s;
  return normCdf(d2);
}

/** Exact closed-form Greeks for any Sovereign payoff kind `0..6`. */
export function optionGreeks(input: {
  kind: OptionKind;
  side: OptionSide;
  /** Vault collateral `Q` in satoshis. */
  collateral: bigint | number;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
  /** Add spot BTC held (`underlyingBtc ?? collateralBtc`) to delta (e.g. covered call / protective put). */
  includeUnderlying?: boolean;
  underlyingBtc?: number;
}): OptionGreeks {
  const Q = Number(input.collateral) / 1e8;
  const S = input.spotCents / 100;
  const K = input.strikeCents / 100;
  const L = input.limitCents / 100;
  const T = Math.max(0, input.years);
  const vol = Math.max(0, input.vol);
  const sqrtT = Math.sqrt(T);
  const s = vol * sqrtT;

  if (!(Q > 0) || !(S > 0) || !(K > 0)) {
    return { fairBtc: 0, fairUsd: 0, delta: 0, deltaCoin: 0, gamma: 0, thetaUsdPerDay: 0, vegaUsdPerIvPt: 0, probItm: 0 };
  }

  let unit: RawUsdSens = ZERO_SENS;
  let probItm = 0;

  if (input.kind === 0) {
    unit = vanillaCallUsd(S, K, s);
    probItm = probAbove(S, K, s);
  } else if (input.kind === 1) {
    unit = addSens(vanillaPutUsd(S, K, s), vanillaPutUsd(S, K / 2, s), -2);
    probItm = 1 - probAbove(S, K, s);
  } else if (input.kind === 2) {
    if (L > 0 && L < K) {
      unit = scaleSens(addSens(qbtcPutUsd(S, K, s), qbtcPutUsd(S, L, s), -1), 1 / (K - L));
      probItm = 1 - probAbove(S, K, s);
    }
  } else if (input.kind === 3) {
    if (L > K) {
      unit = scaleSens(addSens(qbtcCallUsd(S, K, s), qbtcCallUsd(S, L, s), -1), 1 / (L - K));
      probItm = probAbove(S, K, s);
    }
  } else if (input.kind === 4) {
    if (L > 0 && L < K) {
      unit = scaleSens(
        addSens(scaleSens(vanillaPutUsd(S, K, s), L), vanillaPutUsd(S, L, s), -K),
        1 / (K - L),
      );
      probItm = 1 - probAbove(S, K, s);
    }
  } else if (input.kind === 5) {
    if (L > K) {
      unit = scaleSens(addSens(vanillaCallUsd(S, K, s), vanillaCallUsd(S, L, s), -1), L / (L - K));
      probItm = probAbove(S, K, s);
    }
  } else if (input.kind === 6) {
    if (L >= K) {
      const putLeg = addSens(vanillaPutUsd(S, K, s), vanillaPutUsd(S, K / 2, s), -2);
      const callLeg = vanillaCallUsd(S, L, s);
      unit = addSens(putLeg, callLeg, 1);
      probItm = Math.min(1, (1 - probAbove(S, K, s)) + probAbove(S, L, s));
    }
  }

  const clampedFrac = optionFairFraction({
    kind: input.kind,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    years: T,
    vol,
  });
  const fairBtc = Q * clampedFrac;
  const fairUsd = fairBtc * S;
  const sign = input.side === 1 ? 1 : -1;

  // If unit value saturated cleanly outside (0, S), keep derivatives consistent with clamping.
  const saturated = unit.v <= 0 && clampedFrac === 0;
  const rawDelta = saturated ? 0 : Q * unit.dS;
  const rawGamma = saturated ? 0 : Q * unit.dSS;
  const rawVega = saturated || !(T > 0) ? 0 : Q * unit.ds * sqrtT * 0.01;
  const rawTheta = saturated || !(T > 0) || !(vol > 0) ? 0 : (-Q * unit.ds * (vol / (2 * sqrtT))) / DAYS_PER_YEAR;
  const rawDeltaCoin = saturated ? 0 : (rawDelta - fairBtc) / S;

  const spotOffset = input.includeUnderlying ? (input.underlyingBtc ?? Q) : 0;

  return {
    fairBtc,
    fairUsd,
    delta: sign * rawDelta + spotOffset,
    deltaCoin: sign * rawDeltaCoin,
    gamma: sign * rawGamma,
    thetaUsdPerDay: sign * rawTheta,
    vegaUsdPerIvPt: sign * rawVega,
    probItm: Math.max(0, Math.min(1, probItm)),
  };
}

export type AggregateGreeks = {
  netFairBtc: number;
  netFairUsd: number;
  delta: number;
  deltaCoin: number;
  gamma: number;
  thetaUsdPerDay: number;
  vegaUsdPerIvPt: number;
};

/** Sum signed Greeks across a multi-leg strategy or portfolio. */
export function aggregateGreeks(
  legs: readonly { side: OptionSide; greeks: OptionGreeks }[],
  underlyingBtc = 0,
): AggregateGreeks {
  let netFairBtc = 0;
  let netFairUsd = 0;
  let delta = underlyingBtc;
  let deltaCoin = 0;
  let gamma = 0;
  let thetaUsdPerDay = 0;
  let vegaUsdPerIvPt = 0;
  for (const { side, greeks } of legs) {
    const sign = side === 1 ? 1 : -1;
    netFairBtc += sign * greeks.fairBtc;
    netFairUsd += sign * greeks.fairUsd;
    delta += greeks.delta;
    deltaCoin += greeks.deltaCoin;
    gamma += greeks.gamma;
    thetaUsdPerDay += greeks.thetaUsdPerDay;
    vegaUsdPerIvPt += greeks.vegaUsdPerIvPt;
  }
  return { netFairBtc, netFairUsd, delta, deltaCoin, gamma, thetaUsdPerDay, vegaUsdPerIvPt };
}
