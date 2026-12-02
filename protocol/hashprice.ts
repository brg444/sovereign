import { DESK_SPREAD_BPS, DUST_SATS, OPTION_MAX_TENOR_S, Q_MAX, type OptionKind } from "./constants.ts";
import { optionVol, type SurfacePoint } from "./deribit.ts";
import { optionFairFraction } from "./pricing.ts";

/**
 * Bitcoin hashprice math and TokenizedPool series sizing/pricing.
 *
 * All Sovereign hashprice pools settle on DIA + oracle dual-CSFS BTC/USD
 * (`contracts/tokenized_pool.ark`), hedging or expressing the Bitcoin-price
 * component of USD hashprice at current network difficulty (difficulty and
 * transaction-fee variance stay with the miner).
 *
 * One pool token unit represents 1 PH/s over the series term:
 *   - Protect revenue (`kind 2`, Bounded Put Spread):
 *       LONG pays out in Bitcoin as BTC/USD falls from `strike` to `limit` (Protection Limit);
 *       SHORT pays `unitCollateral - longPay` (underwriting the floor).
 *   - Buy exposure (`kind 3`, Bounded Call Spread):
 *       LONG pays out in Bitcoin as BTC/USD rises from `strike` to `limit` (Cap);
 *       SHORT pays `unitCollateral - longPay` (capping upside).
 */

export const DEFAULT_HASHPRICE_API_URL = "https://mempool.space/api";
export const TWO_POW_32 = 4_294_967_296;
export const SECONDS_PER_DAY = 86_400;
export const YEAR_SECONDS = 365 * SECONDS_PER_DAY;
const STEP_CENTS = 50_000; // $500 strike/limit grid
const MIN_UNIT_COLLATERAL = 10_000n;
const FALLBACK_SUBSIDY_SATS = 312_500_000; // 3.125 BTC post-2024 halving

export type HashpriceRole = "protect" | "exposure";
export type PoolTokenSide = "long" | "short";
export type PoolTradeAction = "buy" | "sell";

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
