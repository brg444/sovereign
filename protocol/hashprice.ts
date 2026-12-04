import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { DESK_SPREAD_BPS, DUST_SATS, OPTION_MAX_TENOR_S, Q_MAX, type OptionKind } from "./constants.ts";
import { optionVol, type SurfacePoint } from "./deribit.ts";
import { num2bin } from "./fixing.ts";
import { optionFairFraction } from "./pricing.ts";

/**
 * Bitcoin hashprice math:
 * 1) Marco's BTC-denominated 4-leg `HashpricePosition` (`contracts/hashprice_position.ark`):
 *    - 1 token unit = 1 PH/s over a Bitcoin block range `[startBlock, endBlock]`.
 *    - `hashprice` is the total satoshis 1 PH/s earns over `[startBlock, endBlock]`
 *      (network difficulty + block subsidy + transaction fees).
 *    - Protect revenue (`short` bundle = `shortCall + longPut`): pays `collateral - min(hashprice, collateral)`.
 *    - Buy exposure (`long` bundle = `longCall + shortPut`): pays `min(hashprice, collateral)`.
 * 2) Live Bitcoin mainnet difficulty, block height, and reward feed (`mempool.space/api`).
 * 3) TokenizedPool BTC/USD benchmark helpers retained for Shell B compatibility.
 */

export const DEFAULT_HASHPRICE_API_URL = "https://mempool.space/api";
export const TWO_POW_32 = 4_294_967_296;
export const SECONDS_PER_DAY = 86_400;
export const YEAR_SECONDS = 365 * SECONDS_PER_DAY;
export const BLOCKS_PER_DAY = 144n;
export const WEEK_BLOCKS = 1008n;
export const HASHPRICE_MAX = 1_000_000_000_000n;
export const HASHPRICE_FORWARD_SPREAD_BPS = 150; // 1.5% half-spread on forward bundle fair value
const STEP_CENTS = 50_000; // $500 strike/limit grid
const MIN_UNIT_COLLATERAL = 10_000n;
const FALLBACK_SUBSIDY_SATS = 312_500_000; // 3.125 BTC post-2024 halving
const STRIKE_SATS_GRID = 10_000n;

export type HashpriceRole = "protect" | "exposure";
export type HashpriceBundleSide = "short" | "long";
export type PoolTokenSide = "long" | "short";
export type PoolTradeAction = "buy" | "sell";

export type HashpriceLegPayoffs = {
  longCall: bigint;
  shortCall: bigint;
  longPut: bigint;
  shortPut: bigint;
  /** `longCall + shortPut` = `min(hashprice, collateral)` (Buy exposure / Investor). */
  longPair: bigint;
  /** `shortCall + longPut` = `collateral - min(hashprice, collateral)` (Protect revenue / Miner). */
  shortPair: bigint;
};

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Exact integer leg payoffs per 1 PH/s matching Marco's `contracts/hashprice_position.ark`.
 * Conservation invariant: `longPair + shortPair === collateral` for every `hashprice >= 0`.
 */
export function hashpriceLegPayoffs(input: {
  collateral: bigint;
  strike: bigint;
  hashprice: bigint;
}): HashpriceLegPayoffs {
  const { collateral, strike, hashprice } = input;
  if (collateral <= 0n || collateral > HASHPRICE_MAX) throw new Error("collateral out of range");
  if (strike < 0n || strike > collateral) throw new Error("strike out of range");
  if (hashprice < 0n || hashprice > HASHPRICE_MAX) throw new Error("hashprice out of range");
  const callRoom = collateral - strike;
  const longCall = minBig(maxBig(hashprice - strike, 0n), callRoom);
  const shortCall = callRoom - longCall;
  const longPut = minBig(maxBig(strike - hashprice, 0n), strike);
  const shortPut = strike - longPut;
  return {
    longCall,
    shortCall,
    longPut,
    shortPut,
    longPair: longCall + shortPut,
    shortPair: shortCall + longPut,
  };
}

/**
 * 24-byte LE oracle attestation preimage matching `contracts/hashprice_position.ark`:
 * `int2bytes(startBlock, 8) || int2bytes(endBlock, 8) || int2bytes(hashprice, 8)`.
 */
export function encodeHashpricePreimage(startBlock: bigint, endBlock: bigint, hashprice: bigint): Uint8Array {
  if (startBlock < 0n || endBlock <= startBlock) throw new Error("block range");
  if (hashprice < 0n || hashprice > HASHPRICE_MAX) throw new Error("hashprice");
  const out = new Uint8Array(24);
  out.set(num2bin(startBlock, 8), 0);
  out.set(num2bin(endBlock, 8), 8);
  out.set(num2bin(hashprice, 8), 16);
  return out;
}

/** SHA-256 digest signed with BIP340 Schnorr by `oraclePk` for `HashpricePosition.settle`. */
export function hashpriceAttestationDigest(startBlock: bigint, endBlock: bigint, hashprice: bigint): Uint8Array {
  return sha256(encodeHashpricePreimage(startBlock, endBlock, hashprice));
}

export function verifyHashpriceAttestation(
  oracleXOnlyPk: Uint8Array,
  att: { startBlock: bigint; endBlock: bigint; hashprice: bigint; oracleSig: Uint8Array },
): boolean {
  if (oracleXOnlyPk.length !== 32 || att.oracleSig.length !== 64) return false;
  try {
    const digest = hashpriceAttestationDigest(att.startBlock, att.endBlock, att.hashprice);
    return schnorr.verify(att.oracleSig, digest, oracleXOnlyPk);
  } catch {
    return false;
  }
}

export type HashpriceMark = {
  blocksElapsed: bigint;
  blocksLeft: bigint;
  accruedHashprice: bigint;
  estimatedHashprice: bigint;
  longPair: bigint;
  shortPair: bigint;
  longReceipt: bigint;
  shortReceipt: bigint;
  longPnl: bigint;
  shortPnl: bigint;
};

/** Indicative mark for one `HashpricePosition` from integer block height and daily sats/PH rate. */
export function computeHashpriceMark(input: {
  collateral: bigint;
  strike: bigint;
  quantity?: bigint;
  startBlock: bigint;
  endBlock: bigint;
  currentBlock: bigint;
  satsPerPhDay: bigint;
  accruedHashprice?: bigint;
}): HashpriceMark {
  const quantity = input.quantity ?? 1n;
  if (quantity <= 0n) throw new Error("quantity must be positive");
  if (input.endBlock <= input.startBlock) throw new Error("block range");
  const clamped = input.currentBlock < input.startBlock
    ? input.startBlock
    : input.currentBlock > input.endBlock
      ? input.endBlock
      : input.currentBlock;
  const blocksElapsed = clamped - input.startBlock;
  const blocksLeft = input.endBlock - clamped;
  const daily = input.satsPerPhDay > 0n ? input.satsPerPhDay : 0n;
  const accruedHashprice = input.accruedHashprice ?? (daily * blocksElapsed) / BLOCKS_PER_DAY;
  const estimatedHashprice = accruedHashprice + (daily * blocksLeft) / BLOCKS_PER_DAY;
  const clampedEst = minBig(maxBig(estimatedHashprice, 0n), HASHPRICE_MAX);
  const { longPair, shortPair } = hashpriceLegPayoffs({
    collateral: input.collateral,
    strike: input.strike,
    hashprice: clampedEst,
  });
  const longReceipt = quantity * longPair;
  const shortReceipt = quantity * shortPair;
  const longPnl = longReceipt - quantity * input.strike;
  const shortPnl = shortReceipt - quantity * (input.collateral - input.strike);
  return {
    blocksElapsed,
    blocksLeft,
    accruedHashprice,
    estimatedHashprice,
    longPair,
    shortPair,
    longReceipt,
    shortReceipt,
    longPnl,
    shortPnl,
  };
}

export type HashpricePositionSpec = {
  id: string;
  days: number;
  startBlock: number;
  endBlock: number;
  blockCount: number;
  strikeSats: bigint;
  collateralSats: bigint;
  satsPerPhDay: number;
};

/**
 * Derive one standardized BTC-denominated `HashpricePosition` block-range series.
 * - `blockCount = days * 144` (30d = 4,320 blocks; 90d = 12,960 blocks).
 * - `strikeSats`: expected sats/PH over `[startBlock, endBlock]`, rounded to 10,000 sats.
 * - `collateralSats`: `2 * strikeSats` (matches Marco's ~2x cap, so call room == strike).
 */
export function hashpricePositionSpec(input: {
  days: number;
  currentBlock: number;
  satsPerPhDay: number;
  startBlock?: number;
}): HashpricePositionSpec {
  const days = Math.max(7, Math.min(180, Math.round(input.days)));
  const blockCount = days * Number(BLOCKS_PER_DAY);
  const alignedStart = input.startBlock ?? Math.max(1, Math.floor(input.currentBlock / Number(BLOCKS_PER_DAY)) * Number(BLOCKS_PER_DAY));
  const endBlock = alignedStart + blockCount;
  const rawStrike = BigInt(Math.max(10_000, Math.round(input.satsPerPhDay * days)));
  const strikeSats = maxBig(STRIKE_SATS_GRID, ((rawStrike + STRIKE_SATS_GRID / 2n) / STRIKE_SATS_GRID) * STRIKE_SATS_GRID);
  const collateralSats = minBig(HASHPRICE_MAX, strikeSats * 2n);
  return {
    id: `hp-${days}d-${alignedStart}-${endBlock}`,
    days,
    startBlock: alignedStart,
    endBlock,
    blockCount,
    strikeSats,
    collateralSats,
    satsPerPhDay: input.satsPerPhDay,
  };
}

export type HashpriceBundleQuote = {
  fairLong: bigint;
  fairShort: bigint;
  longBid: bigint;
  longAsk: bigint;
  shortBid: bigint;
  shortAsk: bigint;
};

/**
 * Quote 1-PH/s Long bundle (`longCall + shortPut` = Buy exposure) and Short bundle
 * (`shortCall + longPut` = Protect revenue) with symmetric desk spread and strict no-arbitrage bounds:
 *   `longAsk + shortAsk >= collateral` and `longBid + shortBid <= collateral`.
 */
export function quoteHashpriceBundles(input: {
  collateral: bigint;
  estimatedHashprice: bigint;
  spreadBps?: number;
}): HashpriceBundleQuote | null {
  const { collateral, estimatedHashprice } = input;
  if (collateral <= DUST_SATS * 2n) return null;
  const fairLong = minBig(maxBig(estimatedHashprice, 1n), collateral - 1n);
  const fairShort = collateral - fairLong;
  const bps = BigInt(Math.max(0, Math.min(2500, Math.round(input.spreadBps ?? HASHPRICE_FORWARD_SPREAD_BPS))));
  const minSide = minBig(fairLong, fairShort);
  const halfSpread = bps === 0n ? 0n : maxBig(1n, (minSide * bps + 9_999n) / 10_000n);
  const longAsk = minBig(collateral - 1n, fairLong + halfSpread);
  const longBid = maxBig(1n, fairLong - halfSpread);
  const shortAsk = minBig(collateral - 1n, fairShort + halfSpread);
  const shortBid = maxBig(1n, fairShort - halfSpread);
  return { fairLong, fairShort, longBid, longAsk, shortBid, shortAsk };
}

/** Default Bitcoin confirmation depth required before finalizing a block-range hashprice attestation. */
export const HASHPRICE_CONFIRMATIONS = 6;

export type RealizedBlockSample = {
  height: number;
  rewardSats: number;
  difficulty: number;
};

export type BlockRangeCache = {
  getBlocks(startBlock: number, endBlock: number): RealizedBlockSample[];
  putBlocks(blocks: readonly RealizedBlockSample[]): void;
};

/** Realized sats earned per 1 PH/s across an array of mined Bitcoin blocks (`rewardSats`, `difficulty` > 0). */
export function realizedHashpriceFromBlocks(blocks: readonly { rewardSats: number; difficulty: number }[]): bigint {
  let total = 0;
  for (const b of blocks) {
    if (!(b.difficulty > 0) || !(b.rewardSats >= 0)) continue;
    total += (600 * b.rewardSats * 1e15) / (b.difficulty * TWO_POW_32);
  }
  return BigInt(Math.max(0, Math.round(total)));
}

async function fetchTipHeight(base: string): Promise<number | null> {
  try {
    const res = await fetch(`${base}/blocks/tip/height`, {
      headers: { accept: "text/plain" },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const text = (await res.text()).trim();
      if (/^[0-9]{1,9}$/.test(text)) {
        const h = Number(text);
        if (Number.isSafeInteger(h) && h > 0) return h;
      }
    }
  } catch {
    // Fall through to full hashprice snapshot.
  }
  const snap = await fetchNetworkHashprice({ apiUrl: base }).catch(() => null);
  return snap && snap.blockHeight > 0 ? snap.blockHeight : null;
}

async function fetchBlocksPageWithRetry(
  base: string,
  cursor: number,
  retries: number,
  retryDelayMs: number,
): Promise<unknown[] | null> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const page = await fetchJson(`${base}/v1/blocks/${cursor}`).catch(() => null);
    if (Array.isArray(page) && page.length > 0) return page;
    if (attempt < retries && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
    }
  }
  return null;
}

/**
 * Fetch exact realized sats/PH across the half-open block range `[startBlock, endBlock)`
 * by summing every mined block's own `reward` and `difficulty` once block `endBlock - 1`
 * has at least `confirmations` confirmations (`currentBlock >= endBlock + confirmations - 1`).
 *
 * Fails closed (`null`) if any page fails after retries or any block in `[startBlock, endBlock)`
 * is missing valid `difficulty > 0` and `extras.reward >= 0`. Never approximates wide ranges
 * with a point-in-time snapshot.
 */
export async function fetchRealizedBlockRangeHashprice(input: {
  startBlock: number;
  endBlock: number;
  apiUrl?: string;
  confirmations?: number;
  cache?: BlockRangeCache;
  maxPages?: number;
  retries?: number;
  retryDelayMs?: number;
}): Promise<{ currentBlock: number; hashpriceSats: bigint } | null> {
  const { startBlock, endBlock } = input;
  if (!Number.isSafeInteger(startBlock) || !Number.isSafeInteger(endBlock) || startBlock < 0 || endBlock <= startBlock) {
    return null;
  }
  const base = (input.apiUrl ?? DEFAULT_HASHPRICE_API_URL).replace(/\/+$/, "");
  const currentBlock = await fetchTipHeight(base);
  if (currentBlock === null || !(currentBlock > 0)) return null;

  const confirmations = Math.max(1, Math.floor(input.confirmations ?? HASHPRICE_CONFIRMATIONS));
  // Require `confirmations` blocks mined on or after `endBlock` (`currentBlock >= endBlock + confirmations - 1`),
  // so block `endBlock - 1` is strictly buried under `confirmations` subsequent blocks (matching oracle/service.ts).
  const confirmedTip = currentBlock - confirmations;
  const blockCount = endBlock - startBlock;
  const retries = Math.max(0, Math.floor(input.retries ?? 2));
  const retryDelayMs = Math.max(0, Math.floor(input.retryDelayMs ?? 200));
  const maxPages = input.maxPages !== undefined ? Math.max(1, Math.floor(input.maxPages)) : Number.POSITIVE_INFINITY;

  const byHeight = new Map<number, RealizedBlockSample>();
  if (input.cache) {
    for (const row of input.cache.getBlocks(startBlock, endBlock)) {
      if (
        Number.isSafeInteger(row.height)
        && row.height >= startBlock
        && row.height < endBlock
        && Number.isFinite(row.difficulty)
        && row.difficulty > 0
        && Number.isFinite(row.rewardSats)
        && row.rewardSats >= 0
      ) {
        byHeight.set(row.height, row);
      }
    }
  }

  // Opportunistically warm the cache with already-confirmed blocks inside the range
  // even before endBlock reaches confirmation depth, or fetch up to endBlock - 1 once final.
  const fetchUpper = Math.min(endBlock - 1, confirmedTip);
  const ready = confirmedTip >= endBlock - 1;
  if (!ready && !input.cache) {
    return { currentBlock, hashpriceSats: 0n };
  }

  let cursor = fetchUpper;
  let pages = 0;
  while (cursor >= startBlock && pages < maxPages) {
    while (cursor >= startBlock && byHeight.has(cursor)) cursor -= 1;
    if (cursor < startBlock) break;
    const page = await fetchBlocksPageWithRetry(base, cursor, retries, retryDelayMs);
    if (!page) return ready ? null : { currentBlock, hashpriceSats: 0n };
    pages += 1;

    let minHeight = Number.POSITIVE_INFINITY;
    const newlyConfirmed: RealizedBlockSample[] = [];
    for (const item of page) {
      if (!item || typeof item !== "object") continue;
      const b = item as { height?: unknown; difficulty?: unknown; extras?: { reward?: unknown } };
      const h = Number(b.height);
      if (!Number.isSafeInteger(h) || h < 0) continue;
      if (h < minHeight) minHeight = h;
      if (h < startBlock || h >= endBlock || h > confirmedTip) continue;
      const difficulty = typeof b.difficulty === "number" ? b.difficulty : Number(b.difficulty);
      const rawReward = b.extras?.reward;
      const rewardSats = rawReward === undefined || rawReward === null ? Number.NaN : Number(rawReward);
      if (!Number.isFinite(difficulty) || !(difficulty > 0) || !Number.isFinite(rewardSats) || !(rewardSats >= 0)) {
        return ready ? null : { currentBlock, hashpriceSats: 0n };
      }
      const sample: RealizedBlockSample = { height: h, rewardSats, difficulty };
      if (!byHeight.has(h)) {
        byHeight.set(h, sample);
        newlyConfirmed.push(sample);
      }
    }
    if (newlyConfirmed.length > 0 && input.cache) {
      input.cache.putBlocks(newlyConfirmed);
    }
    if (!Number.isFinite(minHeight) || minHeight > cursor) {
      return ready ? null : { currentBlock, hashpriceSats: 0n };
    }
    cursor = minHeight - 1;
  }

  if (!ready) {
    return { currentBlock, hashpriceSats: 0n };
  }
  if (byHeight.size !== blockCount) {
    return null;
  }
  const ordered: RealizedBlockSample[] = [];
  for (let h = startBlock; h < endBlock; h += 1) {
    const sample = byHeight.get(h);
    if (!sample) return null;
    ordered.push(sample);
  }
  return { currentBlock, hashpriceSats: realizedHashpriceFromBlocks(ordered) };
}

export type NetworkHashprice = {
  /** Bitcoin mainnet difficulty. */
  difficulty: number;
  /** Implied network hashrate in EH/s (`difficulty * 2^32 / 600 / 1e18`). */
  networkHashrateEh: number;
  /** Average total block reward (subsidy + fees) in sats. */
  avgBlockRewardSats: number;
  /** Average transaction fees per block in sats. */
  avgFeeSats: number;
  /** Latest mainnet block height observed. */
  blockHeight: number;
  /** Expected BTC revenue per 1 PH/s per day in sats (at current difficulty & fees). */
  satsPerPhDay: number;
  /** Expected USD revenue per 1 PH/s per day at `btcSpotCents`, or null if spot is unavailable. */
  usdPerPhDay: number | null;
  /** BTC/USD spot in cents used for `usdPerPhDay`, or null. */
  btcSpotCents: number | null;
  /** Estimated next difficulty adjustment percent (e.g. +2.4 or -1.8), or null. */
  difficultyChangePct: number | null;
  /** Remaining blocks until next difficulty retarget, or null. */
  remainingBlocks: number | null;
  /** Estimated unix timestamp (seconds) of next retarget, or null. */
  estimatedRetargetAt: number | null;
  /** Unix timestamp (seconds) when this snapshot was collected. */
  updatedAt: number;
  /** Data source label (e.g. "mempool.space"). */
  source: string;
};

/** Expected sats earned per 1 PH/s per day at `difficulty` and `avgBlockRewardSats`. */
export function satsPerPhDayOf(difficulty: number, avgBlockRewardSats: number): number {
  if (!(difficulty > 0) || !(avgBlockRewardSats > 0)) throw new Error("invalid difficulty or reward");
  return (SECONDS_PER_DAY * avgBlockRewardSats * 1e15) / (difficulty * TWO_POW_32);
}

/** Implied Bitcoin network hashrate in EH/s from difficulty (10-minute target block interval). */
export function networkHashrateEhOf(difficulty: number): number {
  if (!(difficulty > 0)) throw new Error("invalid difficulty");
  return (difficulty * TWO_POW_32) / (600 * 1e18);
}

/** USD hashprice ($/PH/s/day) at a given BTC/USD price in cents. */
export function usdPerPhDayAt(satsPerPhDay: number, priceCents: number): number {
  if (!(satsPerPhDay > 0) || !(priceCents > 0)) return 0;
  return (satsPerPhDay / 1e8) * (priceCents / 100);
}

/** Inverse mapping: BTC/USD cents implied by a USD hashprice ($/PH/day) at constant difficulty. */
export function btcCentsForHashpriceUsd(targetUsdPerPhDay: number, satsPerPhDay: number): number {
  if (!(targetUsdPerPhDay > 0) || !(satsPerPhDay > 0)) return 0;
  return Math.round((targetUsdPerPhDay / (satsPerPhDay / 1e8)) * 100);
}

export function roundPoolStrike(cents: number): number {
  return Math.max(STEP_CENTS, Math.round(cents / STEP_CENTS) * STEP_CENTS);
}

/** Friday 08:00 UTC expiry closest to `now + days * 86400`, on the 300s grid. */
export function poolExpiryFor(days: number, now: number): number {
  const target = now + days * SECONDS_PER_DAY;
  const d = new Date(target * 1000);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8) / 1000;
  const dow = new Date(base * 1000).getUTCDay();
  let friday = base + ((5 - dow + 7) % 7) * SECONDS_PER_DAY;
  if (friday - target > 3.5 * SECONDS_PER_DAY) friday -= 7 * SECONDS_PER_DAY;
  while (friday < now + 2 * SECONDS_PER_DAY) friday += 7 * SECONDS_PER_DAY;
  while (friday > now + OPTION_MAX_TENOR_S) friday -= 7 * SECONDS_PER_DAY;
  return friday;
}

export type HashpriceSeriesSpec = {
  id: string;
  role: HashpriceRole;
  kind: 2 | 3;
  days: number;
  expiry: number;
  strikeCents: number;
  limitCents: number;
  /** Expected mined BTC per 1 PH/s over the term at current difficulty, in sats. */
  minedSatsPerPh: bigint;
  /** Sats locked per 1 PH/s token unit in `TokenizedPool`. */
  unitCollateral: bigint;
  /** Snapshot sats/PH/day used to size `unitCollateral`. */
  satsPerPhDay: number;
};

/**
 * Derive a standardized 1-PH/s TokenizedPool benchmark series for either:
 *   - `protect`:  kind 2 Put Spread (-5% strike, -25% Protection Limit below strike)
 *   - `exposure`: kind 3 Call Spread (+5% strike, +30% Cap above strike)
 *
 * `unitCollateral` is sized so that 1 LONG token at the limit/cap pays out the exact
 * USD revenue shortfall (protect) or USD revenue gain (exposure) of 1 PH/s over `days`.
 */
export function hashpriceSeriesSpec(input: {
  role: HashpriceRole;
  days: number;
  spotCents: number;
  satsPerPhDay: number;
  now: number;
  expiry?: number;
}): HashpriceSeriesSpec {
  const days = Math.max(7, Math.min(180, Math.round(input.days)));
  const expiry = input.expiry ?? poolExpiryFor(days, input.now);
  const minedSatsPerPh = BigInt(Math.max(10_000, Math.round(input.satsPerPhDay * days)));

  if (input.role === "protect") {
    const strikeCents = roundPoolStrike(input.spotCents * 0.95);
    const limitCents = Math.min(strikeCents - STEP_CENTS, roundPoolStrike(strikeCents * 0.75));
    const width = BigInt(strikeCents - limitCents);
    const raw = (minedSatsPerPh * width + BigInt(limitCents) - 1n) / BigInt(limitCents);
    const unitCollateral = raw < MIN_UNIT_COLLATERAL ? MIN_UNIT_COLLATERAL : raw > Q_MAX ? Q_MAX : raw;
    return {
      id: `hp-protect-${days}d-${expiry}`,
      role: "protect",
      kind: 2,
      days,
      expiry,
      strikeCents,
      limitCents,
      minedSatsPerPh,
      unitCollateral,
      satsPerPhDay: input.satsPerPhDay,
    };
  }

  const strikeCents = roundPoolStrike(input.spotCents * 1.05);
  const limitCents = Math.max(strikeCents + STEP_CENTS, roundPoolStrike(strikeCents * 1.30));
  const width = BigInt(limitCents - strikeCents);
  const raw = (minedSatsPerPh * width + BigInt(limitCents) - 1n) / BigInt(limitCents);
  const unitCollateral = raw < MIN_UNIT_COLLATERAL ? MIN_UNIT_COLLATERAL : raw > Q_MAX ? Q_MAX : raw;
  return {
    id: `hp-exposure-${days}d-${expiry}`,
    role: "exposure",
    kind: 3,
    days,
    expiry,
    strikeCents,
    limitCents,
    minedSatsPerPh,
    unitCollateral,
    satsPerPhDay: input.satsPerPhDay,
  };
}

export type PoolTokenQuote = {
  fairLong: bigint;
  fairShort: bigint;
  longBid: bigint;
  longAsk: bigint;
  shortBid: bigint;
  shortAsk: bigint;
  fairFraction: number;
  vol: number;
};

/**
 * Quote both LONG and SHORT tokens (bid & ask) per 1 PH/s unit for a `TokenizedPool`.
 *
 * Uses symmetric option-risk spread (`min(fairLong, fairShort) * spreadBps / 10000`) so
 * both legs have fair market-maker width while preserving strict no-arbitrage bounds:
 *   `longAsk + shortAsk >= unitCollateral` and `longBid + shortBid <= unitCollateral`.
 */
export function quotePoolTokens(input: {
  kind: OptionKind;
  unitCollateral: bigint;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  points?: SurfacePoint[] | null;
  vol?: number | null;
  spreadBps?: number;
}): PoolTokenQuote | null {
  if (input.unitCollateral <= DUST_SATS * 2n) return null;
  if (!(input.spotCents > 0) || !(input.strikeCents > 0)) return null;
  const isCall = input.kind === 0 || input.kind === 3;
  const vol = input.vol ?? (input.points?.length
    ? optionVol({
        points: input.points,
        strikeUsd: input.strikeCents / 100,
        expiry: input.expiry,
        call: isCall,
        now: input.now,
      })
    : null);
  if (vol == null || !(vol > 0)) return null;

  const years = Math.max(input.expiry - input.now, 1) / YEAR_SECONDS;
  const fairFraction = optionFairFraction({
    kind: input.kind,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    years,
    vol,
  });
  if (!Number.isFinite(fairFraction) || fairFraction <= 0 || fairFraction >= 1) return null;

  const col = Number(input.unitCollateral);
  const fairLongN = Math.max(1, Math.min(col - 1, Math.round(col * fairFraction)));
  const fairShortN = col - fairLongN;
  const spread = (input.spreadBps ?? DESK_SPREAD_BPS) / 10_000;
  const halfSpread = Math.max(1, Math.ceil(Math.min(fairLongN, fairShortN) * spread));

  const longAskN = Math.min(col - 1, fairLongN + halfSpread);
  const longBidN = Math.max(1, fairLongN - halfSpread);
  const shortAskN = Math.min(col - 1, fairShortN + halfSpread);
  const shortBidN = Math.max(1, fairShortN - halfSpread);

  return {
    fairLong: BigInt(fairLongN),
    fairShort: BigInt(fairShortN),
    longBid: BigInt(longBidN),
    longAsk: BigInt(longAskN),
    shortBid: BigInt(shortBidN),
    shortAsk: BigInt(shortAskN),
    fairFraction,
    vol,
  };
}

let cachedHashprice: { at: number; data: NetworkHashprice } | null = null;
let inflightHashprice: Promise<NetworkHashprice> | null = null;

async function fetchJson(url: string, timeoutMs = 8_000): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

/** Parse mempool.space mining/hashrate, difficulty-adjustment, and recent blocks responses. */
export function parseMempoolHashprice(input: {
  hashrateBody: unknown;
  diffBody?: unknown;
  blocksBody?: unknown;
  spotCents?: number | null;
  now?: number;
  source?: string;
}): NetworkHashprice {
  const hr = (input.hashrateBody && typeof input.hashrateBody === "object" ? input.hashrateBody : {}) as {
    currentDifficulty?: unknown;
    currentHashrate?: unknown;
  };
  const difficulty = Number(hr.currentDifficulty);
  if (!Number.isFinite(difficulty) || !(difficulty > 0)) {
    throw new Error("missing currentDifficulty");
  }

  let avgBlockRewardSats = FALLBACK_SUBSIDY_SATS;
  let avgFeeSats = 0;
  let blockHeight = 0;
  if (Array.isArray(input.blocksBody) && input.blocksBody.length > 0) {
    let rewardSum = 0;
    let rewardCount = 0;
    let feeSum = 0;
    let feeCount = 0;
    for (const item of input.blocksBody) {
      if (!item || typeof item !== "object") continue;
      const b = item as { height?: unknown; extras?: { reward?: unknown; totalFees?: unknown } };
      const h = Number(b.height);
      if (Number.isFinite(h) && h > blockHeight) blockHeight = h;
      const reward = Number(b.extras?.reward);
      const fees = Number(b.extras?.totalFees);
      if (Number.isFinite(reward) && reward > 0) {
        rewardSum += reward;
        rewardCount += 1;
      }
      if (Number.isFinite(fees) && fees >= 0) {
        feeSum += fees;
        feeCount += 1;
      }
    }
    if (rewardCount > 0) avgBlockRewardSats = Math.round(rewardSum / rewardCount);
    if (feeCount > 0) avgFeeSats = Math.round(feeSum / feeCount);
  }

  const diff = (input.diffBody && typeof input.diffBody === "object" ? input.diffBody : {}) as {
    difficultyChange?: unknown;
    remainingBlocks?: unknown;
    estimatedRetargetDate?: unknown;
  };
  const difficultyChangePct = Number.isFinite(Number(diff.difficultyChange)) ? Number(Number(diff.difficultyChange).toFixed(2)) : null;
  const remainingBlocks = Number.isSafeInteger(Number(diff.remainingBlocks)) ? Number(diff.remainingBlocks) : null;
  const rawRetarget = Number(diff.estimatedRetargetDate);
  const estimatedRetargetAt = Number.isFinite(rawRetarget) && rawRetarget > 0
    ? Math.floor(rawRetarget > 1e12 ? rawRetarget / 1000 : rawRetarget)
    : null;

  const satsPerPhDay = Math.round(satsPerPhDayOf(difficulty, avgBlockRewardSats));
  const networkHashrateEh = Number(networkHashrateEhOf(difficulty).toFixed(2));
  const spotCents = typeof input.spotCents === "number" && input.spotCents > 0 ? input.spotCents : null;
  const usdPerPhDay = spotCents !== null ? Number(usdPerPhDayAt(satsPerPhDay, spotCents).toFixed(2)) : null;

  return {
    difficulty,
    networkHashrateEh,
    avgBlockRewardSats,
    avgFeeSats,
    blockHeight,
    satsPerPhDay,
    usdPerPhDay,
    btcSpotCents: spotCents,
    difficultyChangePct,
    remainingBlocks,
    estimatedRetargetAt,
    updatedAt: input.now ?? Math.floor(Date.now() / 1000),
    source: input.source ?? "mempool.space",
  };
}

/**
 * Fetch live Bitcoin mainnet hashprice data (60s cache, 15m stale fallback on upstream error).
 * Always re-applies the caller's latest `spotCents` to `usdPerPhDay`.
 */
export async function fetchNetworkHashprice(opts?: {
  apiUrl?: string;
  spotCents?: number | null;
  nowMs?: number;
}): Promise<NetworkHashprice> {
  const nowMs = opts?.nowMs ?? Date.now();
  const base = (opts?.apiUrl ?? DEFAULT_HASHPRICE_API_URL).replace(/\/+$/, "");
  const withSpot = (snap: NetworkHashprice): NetworkHashprice => {
    const spotCents = opts?.spotCents ?? snap.btcSpotCents;
    return {
      ...snap,
      btcSpotCents: spotCents ?? null,
      usdPerPhDay: spotCents && spotCents > 0 ? Number(usdPerPhDayAt(snap.satsPerPhDay, spotCents).toFixed(2)) : null,
    };
  };

  if (cachedHashprice && nowMs - cachedHashprice.at < 60_000) {
    return withSpot(cachedHashprice.data);
  }
  const load = async (): Promise<NetworkHashprice> => {
    const [hashrateBody, diffBody, blocksBody] = await Promise.all([
      fetchJson(`${base}/v1/mining/hashrate/1w`),
      fetchJson(`${base}/v1/difficulty-adjustment`).catch(() => null),
      fetchJson(`${base}/v1/blocks`).catch(() => null),
    ]);
    const parsed = parseMempoolHashprice({
      hashrateBody,
      diffBody,
      blocksBody,
      spotCents: opts?.spotCents ?? null,
      source: new URL(base).host,
    });
    cachedHashprice = { at: Date.now(), data: parsed };
    return parsed;
  };

  try {
    if (!inflightHashprice) {
      inflightHashprice = load().finally(() => {
        inflightHashprice = null;
      });
    }
    const fresh = await inflightHashprice;
    return withSpot(fresh);
  } catch (err) {
    if (cachedHashprice && nowMs - cachedHashprice.at < 900_000) {
      return withSpot(cachedHashprice.data);
    }
    throw err;
  }
}
