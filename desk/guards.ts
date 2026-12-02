import type { OptionKind, OptionSide } from "../protocol/constants.ts";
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
  const isCall = kind === 0 || kind === 3;
  const deskLongOption = side === 0;
  // Desk loses when spot moves DOWN iff (isCall && deskLongOption) || (!isCall && !deskLongOption)
  const lowerHurtsDesk = isCall === deskLongOption;
  if (lowerHurtsDesk) return oracleCents <= exchangeCents ? oracleCents : exchangeCents;
  return oracleCents >= exchangeCents ? oracleCents : exchangeCents;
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
