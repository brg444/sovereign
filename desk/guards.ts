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

/**
 * Required coin expiry timestamp before funding a Sovereign `OptionVault`:
 * - For short expiries (staging/regtest): coin must outlive `expiry + lag + margin`.
 * - For long-dated options (daily/weekly/monthly/90d): coin must outlive at least
 *   `now + MIN_REBOARD_RUNWAY_S` so `executord` has ample runway to batch-reboard the vault.
 */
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

/**
 * Most adverse spot for the desk between DIA and live exchange median:
 * - Call payoffs (kind 0, 3) increase with spot:
 *     side 0 (desk buys call) -> lower spot hurts desk
 *     side 1 (desk sells call) -> higher spot hurts desk
 * - Put payoffs (kind 1, 2) increase as spot falls:
 *     side 0 (desk buys put) -> higher spot hurts desk
 *     side 1 (desk sells put) -> lower spot hurts desk
 */
export function adverseSpotCents(kind: OptionKind, side: OptionSide, oracleCents: bigint, exchangeCents: bigint): bigint {
  const isCall = isCallLikeKind(kind);
  const deskLongOption = side === 0;
  // Desk loses when spot moves DOWN iff (isCall && deskLongOption) || (!isCall && !deskLongOption)
  const lowerHurtsDesk = isCall === deskLongOption;
  if (lowerHurtsDesk) return oracleCents <= exchangeCents ? oracleCents : exchangeCents;
  return oracleCents >= exchangeCents ? oracleCents : exchangeCents;
}

const INTERIOR_GRID_STEPS = 16;

/**
 * Evaluate the most adverse spot and Black-Scholes fair fraction over `[oracleCents, exchangeCents]`.
 * - Monotonic kinds (0..4): an endpoint suffices.
 * - Non-monotonic kinds:
 *   - `kind 5` (USD-flat call spread): BTC value is unimodal — peaks near `limit` and falls as `Q·L/S_T` above `limit`,
 *     so above `limit` the endpoint flips and near `limit` the maximum (`side 1`) can lie strictly in the interior.
 *   - `kind 6` (straddle/strangle): quasi-convex two-sided payoff whose minimum (`side 0`) can lie in the interior.
 * For both non-monotonic kinds we optimize over endpoints, a dense interior grid, and any in-interval `strike`/`limit`.
 */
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

/**
 * Guard against stale cooperative close execution:
 * - side 0 (client buys back short option from desk): desk sells -> allow iff `holderAmt >= liveFair`
 * - side 1 (client sells back long option to desk):  desk buys  -> allow iff `holderAmt <= liveFair`
 */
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

/**
 * Guard against stale fills after an adverse spot move during the quote lock:
 * - side 0 (desk buys option for `premium`): allow iff `premium <= liveFair`
 * - side 1 (desk sells option for `premium`): allow iff `liveFair <= premium`
 */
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
