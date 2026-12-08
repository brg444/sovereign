import type { OptionKind, OptionSide } from "../protocol/constants.ts";
import { isCallLikeKind, isTwoSidedKind } from "../protocol/kinds.ts";
import { VAULT_EXPIRY_LAG } from "../protocol/messages.ts";
import { optionFairFraction } from "../protocol/pricing.ts";

const YEAR = 365 * 24 * 60 * 60;

export const COIN_EXPIRY_MARGIN_S = 300;
/** Minimum runway for a coin entering a long-dated vault that will be batch-reboarded by executord. */
export const MIN_REBOARD_RUNWAY_S = 3_600;
export const ORACLE_SPOT_MAX_AGE_S = 90;
export const BASIS_MAX_BPS = 50;

// Short tenors must outlive expiry + lag + margin; long tenors need MIN_REBOARD_RUNWAY_S for executord renewal.
export function minCoinExpiry(expiry: number, now?: number, margin = COIN_EXPIRY_MARGIN_S): number {
  const full = expiry + Number(VAULT_EXPIRY_LAG) + margin;
  if (now == null) return full;
  return Math.min(full, now + MIN_REBOARD_RUNWAY_S);
}

export function coinOutlives(coin: { expiresAt?: Date }, minExpiryS: number): boolean {
  if (coin.expiresAt == null) return true;
  const ms = coin.expiresAt.getTime();
  return Number.isFinite(ms) && Math.floor(ms / 1000) >= minExpiryS;
}

export function optionSpot(opts: {
  oracle: { cents: bigint; time: number } | null;
  exchangeCents: bigint;
  now: number;
  maxAgeS?: number;
  maxBasisBps?: number;
}): { ok: true; cents: bigint } | { ok: false; reason: string } {
  const maxAge = opts.maxAgeS ?? ORACLE_SPOT_MAX_AGE_S;
  const maxBasisBps = opts.maxBasisBps ?? BASIS_MAX_BPS;
  if (!opts.oracle || opts.oracle.cents <= 0n) return { ok: false, reason: "oracle stale" };
  if (opts.now - opts.oracle.time > maxAge || opts.oracle.time > opts.now + 60) {
    return { ok: false, reason: "oracle stale" };
  }
  if (opts.exchangeCents <= 0n) return { ok: false, reason: "spot unavailable" };
  const diff = opts.oracle.cents >= opts.exchangeCents
    ? opts.oracle.cents - opts.exchangeCents
    : opts.exchangeCents - opts.oracle.cents;
  if (diff * 10_000n > opts.exchangeCents * BigInt(maxBasisBps)) {
    return { ok: false, reason: "price basis" };
  }
  return { ok: true, cents: opts.oracle.cents };
}

export function adverseSpotCents(kind: OptionKind, side: OptionSide, oracleCents: bigint, exchangeCents: bigint): bigint {
  const isCall = isCallLikeKind(kind);
  const deskLongOption = side === 0;
  // Lower spot hurts the desk when long a call or short a put.
  const lowerHurtsDesk = isCall === deskLongOption;
  if (lowerHurtsDesk) return oracleCents <= exchangeCents ? oracleCents : exchangeCents;
  return oracleCents >= exchangeCents ? oracleCents : exchangeCents;
}

const INTERIOR_GRID_STEPS = 16;

// Kinds 0..4 are monotonic so an endpoint suffices; kind 5 (unimodal in BTC) and kind 6
// (two-sided) can attain their worst fair value inside [oracleCents, exchangeCents].
export function adverseOptionSpotAndFair(opts: {
  kind: OptionKind;
  side: OptionSide;
  oracleCents: bigint;
  exchangeCents: bigint;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
}): { spotCents: bigint; fairFraction: number } {
  const nonMonotonic = isTwoSidedKind(opts.kind) || opts.kind === 5;
  if (!nonMonotonic) {
    const spotCents = adverseSpotCents(opts.kind, opts.side, opts.oracleCents, opts.exchangeCents);
    const fairFraction = optionFairFraction({
      kind: opts.kind,
      spotCents: Number(spotCents),
      strikeCents: opts.strikeCents,
      limitCents: opts.limitCents,
      years: opts.years,
      vol: opts.vol,
    });
    return { spotCents, fairFraction };
  }
  const lo = opts.oracleCents <= opts.exchangeCents ? opts.oracleCents : opts.exchangeCents;
  const hi = opts.oracleCents >= opts.exchangeCents ? opts.oracleCents : opts.exchangeCents;
  const evalAt = (s: number) => optionFairFraction({
    kind: opts.kind,
    spotCents: s,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years: opts.years,
    vol: opts.vol,
  });
  const fLo = evalAt(Number(lo));
  if (lo === hi) return { spotCents: lo, fairFraction: fLo };
  const fHi = evalAt(Number(hi));
  const wantMax = opts.side === 1;
  // side 1: desk sells option -> highest fair value is worst; side 0: desk buys -> lowest fair value is worst.
  let bestSpot = wantMax ? (fHi >= fLo ? hi : lo) : (fLo <= fHi ? lo : hi);
  let bestFair = wantMax ? Math.max(fLo, fHi) : Math.min(fLo, fHi);
  const loNum = Number(lo);
  const hiNum = Number(hi);
  const span = hiNum - loNum;
  const candidates: number[] = [];
  for (let i = 1; i < INTERIOR_GRID_STEPS; i += 1) {
    candidates.push(Math.round(loNum + (span * i) / INTERIOR_GRID_STEPS));
  }
  if (opts.strikeCents > loNum && opts.strikeCents < hiNum) candidates.push(opts.strikeCents);
  if (opts.limitCents > loNum && opts.limitCents < hiNum) candidates.push(opts.limitCents);
  for (const s of candidates) {
    const f = evalAt(s);
    if (wantMax ? f > bestFair : f < bestFair) {
      bestFair = f;
      bestSpot = BigInt(s);
    }
  }
  return { spotCents: bestSpot, fairFraction: bestFair };
}

export function optionCloseAllowed(opts: {
  kind: OptionKind;
  side: OptionSide;
  oracleCents: bigint;
  exchangeCents: bigint;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  vol: number;
  collateral: bigint;
  holderAmount: bigint;
}): boolean {
  if (opts.collateral <= 0n || opts.holderAmount < 0n || opts.holderAmount > opts.collateral || opts.expiry <= opts.now) {
    return false;
  }
  const unwindSide: OptionSide = opts.side === 0 ? 1 : 0;
  const { fairFraction } = adverseOptionSpotAndFair({
    kind: opts.kind,
    side: unwindSide,
    oracleCents: opts.oracleCents,
    exchangeCents: opts.exchangeCents,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years: Math.max(opts.expiry - opts.now, 1) / YEAR,
    vol: opts.vol,
  });
  if (!Number.isFinite(fairFraction) || fairFraction < 0 || fairFraction > 1) return false;
  const fairSats = fairFraction * Number(opts.collateral);
  return opts.side === 0 ? Number(opts.holderAmount) >= fairSats : Number(opts.holderAmount) <= fairSats;
}

export function optionFillAllowed(opts: {
  kind: OptionKind;
  side: OptionSide;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  vol: number;
  collateral: bigint;
  premium: bigint;
}): boolean {
  if (opts.collateral <= 0n || opts.premium <= 0n || opts.expiry <= opts.now) return false;
  const years = Math.max(opts.expiry - opts.now, 1) / YEAR;
  const fairFrac = optionFairFraction({
    kind: opts.kind,
    spotCents: opts.spotCents,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years,
    vol: opts.vol,
  });
  if (!Number.isFinite(fairFrac) || fairFrac <= 0) return false;
  const fairSats = fairFrac * Number(opts.collateral);
  return opts.side === 0 ? Number(opts.premium) <= fairSats : fairSats <= Number(opts.premium);
}
