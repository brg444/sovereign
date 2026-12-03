import { DESK_SPREAD_BPS, OPTION_MAX_TENOR_S, type OptionKind, type OptionSide } from "../protocol/constants.ts";
import { deribitOptionQuote, optionVol, type SurfacePoint } from "../protocol/deribit.ts";
import { holderPayoff, settlementOutputs } from "../protocol/payoff.ts";
import { normCdf } from "../protocol/pricing.ts";
import type { Position } from "./types.ts";

export const AMOUNTS: bigint[] = [1_000_000n, 10_000_000n, 50_000_000n, 100_000_000n];
export const TENORS = [7, 30, 90];
/** Cap above today's price, as in the desk's flagship tiers (protocol/pricing.ts coveredCallTiers). */
export const CAPS = [12, 15, 20];
/** Where protection starts, below today's price. */
export const STRIKES = [0, 5, 10];
/** Where protection stops, below the strike. 50 is the limited put's own limit. */
export const LIMITS = [20, 30, 50];
/** Where Underwrite starts losing, below today's price. */
export const UW_STRIKES = [5, 10, 15];
/** Where Upside starts paying, above today's price. */
export const UP_STRIKES = [0, 5, 10];
/** Where Upside stops growing, above its strike. */
export const UP_CAPS = [20, 30, 50];

const DAY = 86_400;
/** Strikes and limits sit on $500, like the desk's tiers. */
const STEP_CENTS = 50_000;

export type OptionTerms = {
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  /** The value the contract carries: 0 for kinds 0 and 1, the Protection Limit for kind 2/4, the cap for kind 3. */
  limit: number;
  /** Where a put or spread's payout stops growing, for display: half the strike for kind 1, else the limit; 0 for kind 0. */
  floor: number;
  /** Sats locked in the vault: the client's Bitcoin for Earn, the desk's for Protect. */
  collateral: bigint;
  /** The client's Bitcoin the terms are about. */
  notional: bigint;
  expiry: number;
};

export type OptionFlow = "cap" | "carry" | "protect";

export type FlowPicks = {
  amount: bigint;
  days: number;
  near: number;
  far: number;
};

export function roundStrike(cents: number): number {
  return Math.max(STEP_CENTS, Math.round(cents / STEP_CENTS) * STEP_CENTS);
}

/**
 * Deribit lists Bitcoin options for Fridays at 08:00 UTC, so the page offers
 * the Friday closest to the chosen term, never sooner than two days away.
 * The result sits on the desk's 300-second expiry grid.
 */
export function expiryFor(days: number, now: number): number {
  const target = now + days * DAY;
  const d = new Date(target * 1000);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8) / 1000;
  const dow = new Date(base * 1000).getUTCDay();
  let friday = base + ((5 - dow + 7) % 7) * DAY;
  if (friday - target > 3.5 * DAY) friday -= 7 * DAY;
  while (friday < now + 2 * DAY) friday += 7 * DAY;
  while (friday > now + OPTION_MAX_TENOR_S) friday -= 7 * DAY;
  return friday;
}

export function earnTerms(input: { collateral: bigint; days: number; capPct: number; spotCents: number; now: number }): OptionTerms {
  const strike = roundStrike(input.spotCents * (1 + input.capPct / 100));
  return {
    side: 0,
    kind: 0,
    strike,
    limit: 0,
    floor: 0,
    collateral: input.collateral,
    notional: input.collateral,
    expiry: expiryFor(input.days, input.now),
  };
}

export function protectTerms(input: {
  notional: bigint;
  days: number;
  strikePct: number;
  limitPct: number;
  spotCents: number;
  now: number;
}): OptionTerms {
  const strike = roundStrike(input.spotCents * (1 - input.strikePct / 100));
  const expiry = expiryFor(input.days, input.now);
  if (input.limitPct >= 50) {
    return { side: 1, kind: 1, strike, limit: 0, floor: Math.round(strike / 2), collateral: input.notional, notional: input.notional, expiry };
  }
  const limit = Math.min(strike - STEP_CENTS, roundStrike(strike * (1 - input.limitPct / 100)));
  // Desk locks Q = ceil(N * (K - L) / L) so buyer receives exact dollar fall on N down to L.
  const num = input.notional * BigInt(strike - limit);
  const collateral = (num + BigInt(limit) - 1n) / BigInt(limit);
  return { side: 1, kind: 4, strike, limit, floor: limit, collateral, notional: input.notional, expiry };
}

export function upsideTerms(input: {
  notional: bigint;
  days: number;
  strikePct: number;
  capPct: number;
  spotCents: number;
  now: number;
}): OptionTerms {
  const strike = roundStrike(input.spotCents * (1 + input.strikePct / 100));
  const limit = Math.max(strike + STEP_CENTS, roundStrike(strike * (1 + input.capPct / 100)));
  // Sized so the payout at the cap is worth the dollar rise on the Bitcoin chosen.
  const num = input.notional * BigInt(limit - strike);
  const collateral = (num + BigInt(limit) - 1n) / BigInt(limit);
  return { side: 1, kind: 3, strike, limit, floor: limit, collateral, notional: input.notional, expiry: expiryFor(input.days, input.now) };
}

export function underwriteTerms(input: {
  collateral: bigint;
  days: number;
  strikePct: number;
  limitPct: number;
  spotCents: number;
  now: number;
}): OptionTerms {
  const strike = roundStrike(input.spotCents * (1 - input.strikePct / 100));
  const expiry = expiryFor(input.days, input.now);
  if (input.limitPct >= 50) {
    return { side: 0, kind: 1, strike, limit: 0, floor: Math.round(strike / 2), collateral: input.collateral, notional: input.collateral, expiry };
  }
  const limit = Math.min(strike - STEP_CENTS, roundStrike(strike * (1 - input.limitPct / 100)));
  return { side: 0, kind: 4, strike, limit, floor: limit, collateral: input.collateral, notional: input.collateral, expiry };
}

export function flowTerms(flow: OptionFlow, p: FlowPicks, spotCents: number, now: number): OptionTerms {
  if (flow === "cap") return earnTerms({ collateral: p.amount, days: p.days, capPct: p.near, spotCents, now });
  if (flow === "carry") return underwriteTerms({ collateral: p.amount, days: p.days, strikePct: p.near, limitPct: p.far, spotCents, now });
  return protectTerms({ notional: p.amount, days: p.days, strikePct: p.near, limitPct: p.far, spotCents, now });
}

/** Derived BTC notional N = floor(Q * L / (K - L)) for a capped inverse put (kind 4), or Q for kind 1. */
export function derivedNotional(terms: Pick<OptionTerms, "kind" | "strike" | "limit" | "collateral">): bigint {
  if (terms.kind === 4 && terms.limit > 0 && terms.strike > terms.limit) {
    return (terms.collateral * BigInt(terms.limit)) / BigInt(terms.strike - terms.limit);
  }
  return terms.collateral;
}

/** Bitcoin a bought position is about: its collateral for the limited put, sized back from the limit for spreads and capped inverse puts. */
export function notionalOf(p: Pick<Position, "side" | "kind" | "strike" | "limit" | "collateral">): bigint {
  if (p.side === 0 || (p.kind !== 2 && p.kind !== 3 && p.kind !== 4)) return BigInt(p.collateral);
  const strike = BigInt(p.strike);
  const limit = BigInt(p.limit);
  const width = strike > limit ? strike - limit : limit - strike;
  const collateral = BigInt(p.collateral);
  const sized = (n: bigint) => (n * width + limit - 1n) / limit;
  let n = (collateral * limit) / width;
  while (n > 0n && sized(n) > collateral) n -= 1n;
  let lo = n;
  while (lo > 0n && sized(lo - 1n) === collateral) lo -= 1n;
  for (let step = 100_000_000n; step >= 1n; step /= 10n) {
    const round = ((lo + step - 1n) / step) * step;
    if (round <= n) return round;
  }
  return n;
}

export function termsOf(p: Pick<Position, "side" | "kind" | "strike" | "limit" | "collateral" | "notional" | "expiry">): OptionTerms {
  const strike = Number(p.strike);
  const limit = Number(p.limit);
  return {
    side: p.side,
    kind: p.kind,
    strike,
    limit,
    floor: p.kind === 0 ? 0 : p.kind === 1 ? Math.round(strike / 2) : limit,
    collateral: BigInt(p.collateral),
    notional: p.notional ? BigInt(p.notional) : p.side === 0 ? BigInt(p.collateral) : notionalOf(p),
    expiry: p.expiry,
  };
}

/** The desk's price before it is asked: the same Deribit surface and spread the desk uses. */
export function indicativePremium(
  terms: OptionTerms,
  spotCents: number,
  points: SurfacePoint[],
  now: number,
  spreadBps = DESK_SPREAD_BPS,
): { premium: bigint; vol: number } | null {
  const quoted = deribitOptionQuote({
    kind: terms.kind,
    side: terms.side,
    collateral: terms.collateral,
    strikeCents: terms.strike,
    limitCents: terms.limit,
    expiry: terms.expiry,
    now,
    spotCents,
    points,
    spreadBps,
  });
  return quoted ? { premium: quoted.premiumSats, vol: quoted.vol } : null;
}

/** The vault's payout to the option holder at a fixing. */
export function holderAt(terms: OptionTerms, priceCents: number): bigint {
  const price = BigInt(Math.max(1, Math.round(priceCents)));
  return holderPayoff({ kind: terms.kind, price, strike: BigInt(terms.strike), limit: BigInt(terms.limit), collateral: terms.collateral });
}

/** Sats the vault pays the client at a fixing, folded for dust the way OptionVault.settle folds it. */
export function clientAt(terms: OptionTerms, priceCents: number): bigint {
  const split = settlementOutputs(holderAt(terms, priceCents), terms.collateral);
  return terms.side === 0 ? split.writer : split.holder;
}

/** Standalone bought upside option (call `kind 0` or call spread `kind 3`): plotted against zero, not holding BTC. */
export function isBoughtCall(terms: Pick<OptionTerms, "side" | "kind">): boolean {
  return terms.side === 1 && (terms.kind === 0 || terms.kind === 3);
}

/**
 * The client's Bitcoin at expiry, with the premium counted: Earn keeps what the
 * vault returns plus the premium it was paid; Protect keeps its own Bitcoin plus
 * the payout, less the premium it paid; bought calls/Upside net the payout against the premium.
 */
export function clientBitcoinAt(terms: OptionTerms, premium: bigint, priceCents: number): bigint {
  const fromVault = clientAt(terms, priceCents);
  if (terms.side === 0) return fromVault + premium;
  if (isBoughtCall(terms)) return fromVault - premium;
  return terms.notional + fromVault - premium;
}

/**
 * Dollar value at expiry of the client's position, and of not trading. Bought calls
 * and Upside are results against nothing, so their comparison line is zero.
 */
export function valueAt(
  terms: OptionTerms,
  premium: bigint,
  priceCents: number,
  premiumSpotCents = priceCents,
): { with: number; without: number } {
  const dollars = priceCents / 100;
  const premDollars = (Number(premium) / 1e8) * (premiumSpotCents / 100);
  const fromVault = clientAt(terms, priceCents);
  const callBuyer = isBoughtCall(terms);
  const baseBtc = terms.side === 0 ? fromVault : callBuyer ? fromVault : terms.notional + fromVault;
  const baseUsd = (Number(baseBtc) / 1e8) * dollars;
  return {
    with: terms.side === 0 ? baseUsd + premDollars : baseUsd - premDollars,
    without: callBuyer ? 0 : (Number(terms.notional) / 1e8) * dollars,
  };
}

/** A single-period rate annualized without compounding: 1.26% for 30 days is 15.3% APR. */
export function apr(termPct: number, days: number): number {
  return termPct * (365 / Math.max(1, days));
}

/** A rate earned once per term, compounded over a year: 1.26% for 30 days is 16.4% APY. */
export function apy(termPct: number, days: number): number {
  return (Math.pow(1 + termPct / 100, 365 / Math.max(1, days)) - 1) * 100;
}

/** Premium as a share of the client's Bitcoin: for the term, simple annualized (APR), and compounded (APY). */
export function premiumRate(terms: OptionTerms, premium: bigint, now: number): { term: number; apr: number; year: number; apy: number; days: number } {
  const share = (Number(premium) / Number(terms.notional)) * 100;
  const days = Math.max(1, Math.round((terms.expiry - now) / DAY));
  const year = apr(share, days);
  return { term: share, apr: year, year, apy: apy(share, days), days };
}

/** Market-implied probability N(d2) above `levelCents` or 1 - N(d2) below it. */
export function chanceBeyond(input: {
  levelCents: number;
  above: boolean;
  spotCents: number;
  points: SurfacePoint[];
  expiry: number;
  now: number;
}): number | null {
  if (!(input.levelCents > 0) || !(input.spotCents > 0)) return null;
  const vol = optionVol({ points: input.points, strikeUsd: input.levelCents / 100, expiry: input.expiry, call: input.above, now: input.now });
  if (vol == null || !(vol > 0)) return null;
  const years = Math.max(input.expiry - input.now, 1) / (365 * DAY);
  const d2 = (Math.log(input.spotCents / input.levelCents) - 0.5 * vol * vol * years) / (vol * Math.sqrt(years));
  const above = normCdf(d2);
  return input.above ? above : 1 - above;
}

export type QuoteSurfaceCtx = {
  spot: number | null;
  points: SurfacePoint[] | null;
  now: number;
};

/** The lowest and highest rate an Earn flow pays across its remaining price choices. */
export function yieldRange(
  flow: "cap" | "carry",
  p: FlowPicks,
  ctx: QuoteSurfaceCtx,
  fixedNear?: number,
): { lo: number; hi: number; loSats: bigint; hiSats: bigint } | null {
  if (ctx.spot === null || !ctx.points) return null;
  const found: Array<{ apy: number; sats: bigint }> = [];
  const nears = fixedNear !== undefined ? [fixedNear] : flow === "cap" ? CAPS : UW_STRIKES;
  const fars = flow === "cap" ? [0] : LIMITS;
  for (const near of nears) {
    for (const far of fars) {
      const terms = flowTerms(flow, { ...p, near, far }, ctx.spot, ctx.now);
      const ind = indicativePremium(terms, ctx.spot, ctx.points, ctx.now);
      if (ind) found.push({ apy: premiumRate(terms, ind.premium, ctx.now).apy, sats: ind.premium });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => a.apy - b.apy);
  const lo = found[0]!;
  const hi = found[found.length - 1]!;
  return { lo: lo.apy, hi: hi.apy, loSats: lo.sats, hiSats: hi.sats };
}

/** The lowest and highest cost Protect charges across its remaining price choices. */
export function protectCostRange(
  p: FlowPicks,
  ctx: QuoteSurfaceCtx,
  fixedNear?: number,
): { loSats: bigint; hiSats: bigint } | null {
  if (ctx.spot === null || !ctx.points) return null;
  const found: bigint[] = [];
  const nears = fixedNear !== undefined ? [fixedNear] : STRIKES;
  for (const near of nears) {
    for (const far of LIMITS) {
      const terms = flowTerms("protect", { ...p, near, far }, ctx.spot, ctx.now);
      const ind = indicativePremium(terms, ctx.spot, ctx.points, ctx.now);
      if (ind) found.push(ind.premium);
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { loSats: found[0]!, hiSats: found[found.length - 1]! };
}
