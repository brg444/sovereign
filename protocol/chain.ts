import { DESK_SPREAD_BPS, EXPIRY_GRID_S, OPTION_MAX_TENOR_S, OPTION_MIN_TENOR_S, PRICE_MAX } from "./constants.ts";
import { optionVol, type SurfacePoint } from "./deribit.ts";
import { optionGreeks, type OptionGreeks } from "./greeks.ts";
import { quoteOptionPremium } from "./pricing.ts";

const YEAR = 365 * 24 * 60 * 60;
const DAY = 86_400;
const ONE_BTC_SATS = 100_000_000n;
const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

export type ChainQuoteSide = {
  instrument: string;
  kind: 0 | 1;
  strikeCents: number;
  expiry: number;
  iv: number;
  fairFraction: number;
  /** Indicative quote fraction of 1 BTC when client WRITES (`side 0`, desk bid). */
  bidFraction: number | null;
  /** Indicative quote fraction of 1 BTC when client BUYS (`side 1`, desk ask). */
  askFraction: number | null;
  fairSats: string;
  bidSats: string | null;
  askSats: string | null;
  /** Long (`side 1`) 1-BTC option Greeks (negate for short `side 0`). */
  greeks: OptionGreeks;
};

export type ChainStrikeRow = {
  strikeCents: number;
  strikeUsd: number;
  moneynessPct: number;
  call: ChainQuoteSide | null;
  put: ChainQuoteSide | null;
};

export type ChainExpirySlice = {
  expiry: number;
  iso: string;
  daysToExpiry: number;
  atmIv: number | null;
  rows: ChainStrikeRow[];
};

export type OptionChainSnapshot = {
  asOf: number;
  spotCents: number;
  spotUsd: number;
  /** Fixed 1 BTC normalization reference (`100000000` sats) so `/api/v1/chain` responses stay cacheable. */
  referenceCollateralSats: string;
  spreadBps: number;
  expiries: ChainExpirySlice[];
};

export function formatInstrumentName(expiry: number, strikeCents: number, call: boolean): string {
  const d = new Date(expiry * 1000);
  const day = d.getUTCDate();
  const mon = MONTH_NAMES[d.getUTCMonth()] ?? "JAN";
  const yr = String(d.getUTCFullYear()).slice(-2);
  const strikeUsd = Math.round(strikeCents / 100);
  return `BTC-${day}${mon}${yr}-${strikeUsd}-${call ? "C" : "P"}`;
}

function strikeStepCents(spotCents: number): number {
  const usd = spotCents / 100;
  if (usd >= 150_000) return 500_000; // $5,000
  if (usd >= 40_000) return 250_000;  // $2,500
  if (usd >= 15_000) return 100_000;  // $1,000
  return 50_000;                      // $500
}

/** Generate upcoming Friday 08:00 UTC expiries combining Deribit book expiries and canonical tenors. */
export function selectChainExpiries(input: {
  points: readonly SurfacePoint[];
  now: number;
  minTenorS?: number;
  maxTenorS?: number;
  maxCount?: number;
}): number[] {
  const minE = input.now + Math.max(input.minTenorS ?? OPTION_MIN_TENOR_S, 6 * 3600);
  const maxE = input.now + (input.maxTenorS ?? OPTION_MAX_TENOR_S);
  const maxCount = input.maxCount ?? 8;
  const set = new Set<number>();

  for (const p of input.points) {
    if (p.iv > 0 && p.expiry >= minE && p.expiry <= maxE && p.expiry % EXPIRY_GRID_S === 0) {
      set.add(p.expiry);
    }
  }

  // Fallback synthetic Fridays 08:00 UTC if surface override / sparse book.
  if (set.size === 0) {
    const start = new Date(input.now * 1000);
    const utcDay = start.getUTCDay();
    let daysUntilFri = (5 - utcDay + 7) % 7;
    if (daysUntilFri === 0) daysUntilFri = 7;
    const baseFri = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + daysUntilFri, 8, 0, 0) / 1000;
    for (const weeks of [1, 2, 4, 8, 12, 16]) {
      const e = Math.floor(baseFri + (weeks - 1) * 7 * DAY);
      if (e >= minE && e <= maxE && e % EXPIRY_GRID_S === 0) set.add(e);
    }
  }

  const sorted = [...set].sort((a, b) => a - b);
  if (sorted.length <= maxCount) return sorted;

  // Keep front 4 expiries plus evenly spaced further-out expiries.
  const picked = sorted.slice(0, 4);
  const rest = sorted.slice(4);
  const need = maxCount - picked.length;
  for (let i = 0; i < need; i += 1) {
    const idx = Math.min(rest.length - 1, Math.round((i * (rest.length - 1)) / Math.max(1, need - 1)));
    const e = rest[idx]!;
    if (!picked.includes(e)) picked.push(e);
  }
  return picked.sort((a, b) => a - b);
}

/** Generate clean strikes centered around spot ([-35%, +40%]). */
export function defaultChainStrikes(spotCents: number): number[] {
  if (!(spotCents > 0)) return [];
  const step = strikeStepCents(spotCents);
  const center = Math.round(spotCents / step) * step;
  const lo = Math.max(step, Math.floor((spotCents * 0.65) / step) * step);
  const hi = Math.min(Number(PRICE_MAX), Math.ceil((spotCents * 1.40) / step) * step);
  const out: number[] = [];
  for (let s = lo; s <= hi && out.length < 25; s += step) {
    out.push(s);
  }
  if (!out.includes(center) && center > 0 && center <= Number(PRICE_MAX)) {
    out.push(center);
    out.sort((a, b) => a - b);
  }
  return out;
}

function quoteSide(input: {
  kind: 0 | 1;
  spotCents: number;
  strikeCents: number;
  expiry: number;
  years: number;
  vol: number;
  spreadBps: number;
}): ChainQuoteSide {
  const bid = quoteOptionPremium({
    kind: input.kind,
    side: 0,
    collateral: ONE_BTC_SATS,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: 0,
    years: input.years,
    vol: input.vol,
    spreadBps: input.spreadBps,
  });
  const ask = quoteOptionPremium({
    kind: input.kind,
    side: 1,
    collateral: ONE_BTC_SATS,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: 0,
    years: input.years,
    vol: input.vol,
    spreadBps: input.spreadBps,
  });
  const greeks = optionGreeks({
    kind: input.kind,
    side: 1,
    collateral: ONE_BTC_SATS,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: 0,
    years: input.years,
    vol: input.vol,
  });
  const fairSats = BigInt(Math.round(greeks.fairBtc * 1e8));
  return {
    instrument: formatInstrumentName(input.expiry, input.strikeCents, input.kind === 0),
    kind: input.kind,
    strikeCents: input.strikeCents,
    expiry: input.expiry,
    iv: Number(input.vol.toFixed(4)),
    fairFraction: Number(greeks.fairBtc.toFixed(8)),
    bidFraction: bid ? Number((Number(bid.premiumSats) / 1e8).toFixed(8)) : null,
    askFraction: ask ? Number((Number(ask.premiumSats) / 1e8).toFixed(8)) : null,
    fairSats: fairSats.toString(),
    bidSats: bid ? bid.premiumSats.toString() : null,
    askSats: ask ? ask.premiumSats.toString() : null,
    greeks,
  };
}

/**
 * Build a normalized 1-BTC options chain snapshot (`Calls | Strike | Puts`) with closed-form Greeks.
 * Callers scale locally for arbitrary collateral sizes so `/api/v1/chain` remains strictly cacheable.
 */
export function buildOptionChain(input: {
  spotCents: number;
  points: SurfacePoint[];
  now: number;
  spreadBps?: number;
  volOverride?: number | null;
  expiryFilter?: number;
  minTenorS?: number;
  maxTenorS?: number;
  strikesCents?: readonly number[];
  maxExpiries?: number;
}): OptionChainSnapshot {
  const spreadBps = input.spreadBps ?? DESK_SPREAD_BPS;
  const spotCents = Math.round(input.spotCents);
  const strikes = input.strikesCents?.length
    ? [...new Set(input.strikesCents.filter((s) => Number.isSafeInteger(s) && s > 0 && s <= Number(PRICE_MAX)))].sort((a, b) => a - b)
    : defaultChainStrikes(spotCents);

  const rawExpiries = input.expiryFilter != null
    ? (input.expiryFilter > input.now && input.expiryFilter % EXPIRY_GRID_S === 0 ? [input.expiryFilter] : [])
    : selectChainExpiries({
        points: input.points,
        now: input.now,
        minTenorS: input.minTenorS,
        maxTenorS: input.maxTenorS,
        maxCount: input.maxExpiries,
      });

  const expiries: ChainExpirySlice[] = [];
  for (const expiry of rawExpiries) {
    const years = Math.max(expiry - input.now, 1) / YEAR;
    const atmVol = input.volOverride ?? optionVol({
      points: input.points,
      strikeUsd: spotCents / 100,
      expiry,
      call: true,
      now: input.now,
    });
    const rows: ChainStrikeRow[] = [];
    for (const strikeCents of strikes) {
      const cVol = input.volOverride ?? optionVol({
        points: input.points,
        strikeUsd: strikeCents / 100,
        expiry,
        call: true,
        now: input.now,
      });
      const pVol = input.volOverride ?? optionVol({
        points: input.points,
        strikeUsd: strikeCents / 100,
        expiry,
        call: false,
        now: input.now,
      });
      rows.push({
        strikeCents,
        strikeUsd: strikeCents / 100,
        moneynessPct: Number((((strikeCents - spotCents) / spotCents) * 100).toFixed(2)),
        call: cVol != null ? quoteSide({ kind: 0, spotCents, strikeCents, expiry, years, vol: cVol, spreadBps }) : null,
        put: pVol != null ? quoteSide({ kind: 1, spotCents, strikeCents, expiry, years, vol: pVol, spreadBps }) : null,
      });
    }
    expiries.push({
      expiry,
      iso: new Date(expiry * 1000).toISOString(),
      daysToExpiry: Number(((expiry - input.now) / DAY).toFixed(2)),
      atmIv: atmVol != null ? Number(atmVol.toFixed(4)) : null,
      rows,
    });
  }

  return {
    asOf: input.now,
    spotCents,
    spotUsd: spotCents / 100,
    referenceCollateralSats: ONE_BTC_SATS.toString(),
    spreadBps,
    expiries,
  };
}
