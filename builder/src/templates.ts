import type { OptionKind, OptionSide } from "../../client/index.ts";

export type DraftLeg = {
  id: string;
  side: OptionSide;
  kind: OptionKind;
  strikeUsd: number;
  limitUsd: number;
  expiry: number;
  collateralBtc: number;
  /** Indicative or quoted annualized vol used for T+0 chart & Greeks. */
  iv: number;
  /** Optional firm/indicative upfront premium in sats. */
  premiumSats: bigint;
};

export type StrategyPresetId =
  | "covered_call"
  | "long_call"
  | "protective_put"
  | "short_put"
  | "call_spread_v3"
  | "put_spread"
  | "zero_cost_collar"
  | "risk_reversal"
  | "iron_condor"
  | "calendar_spread"
  | "straddle_v3"
  | "strangle_v3";

export type StrategyPreset = {
  id: StrategyPresetId;
  label: string;
  summary: string;
  requiresKind?: OptionKind;
  build: (ctx: { spotUsd: number; expiry: number; farExpiry: number; sizeBtc: number; atmIv: number }) => DraftLeg[];
};

function roundStep(usd: number): number {
  const step = usd >= 150_000 ? 5000 : usd >= 40_000 ? 2500 : usd >= 15_000 ? 1000 : 500;
  return Math.max(step, Math.round(usd / step) * step);
}

let seq = 0;
function legId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

export const ALL_PRESETS: readonly StrategyPreset[] = [
  {
    id: "covered_call",
    label: "Covered Call",
    summary: "Write 1× Bitcoin call for upfront premium.",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("cc"), side: 0, kind: 0, strikeUsd: roundStep(spotUsd * 1.1), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "long_call",
    label: "Long Call",
    summary: "Buy convex Bitcoin upside.",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("lc"), side: 1, kind: 0, strikeUsd: roundStep(spotUsd * 1.05), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "protective_put",
    label: "Protective Put",
    summary: "Limited inverse put down to 50% of strike.",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("pp"), side: 1, kind: 1, strikeUsd: roundStep(spotUsd * 0.95), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "short_put",
    label: "Short Put",
    summary: "Write limited inverse put for upfront yield.",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("sp"), side: 0, kind: 1, strikeUsd: roundStep(spotUsd * 0.9), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "call_spread_v3",
    label: "Call Spread (USD-flat)",
    summary: "V3 vertical call spread with flat USD cap above limit.",
    requiresKind: 5,
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("cs"), side: 1, kind: 5, strikeUsd: roundStep(spotUsd * 1.05), limitUsd: roundStep(spotUsd * 1.25), expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "put_spread",
    label: "Put Spread",
    summary: "Capped inverse put down to Protection Limit.",
    requiresKind: 4,
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("ps"), side: 1, kind: 4, strikeUsd: roundStep(spotUsd * 0.95), limitUsd: roundStep(spotUsd * 0.75), expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "zero_cost_collar",
    label: "Zero-Cost Collar",
    summary: "Short OTM call + long OTM put (atomic 2-leg batch).",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("zc-c"), side: 0, kind: 0, strikeUsd: roundStep(spotUsd * 1.12), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      { id: legId("zc-p"), side: 1, kind: 1, strikeUsd: roundStep(spotUsd * 0.9), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "risk_reversal",
    label: "Risk Reversal",
    summary: "Short OTM put + long OTM call (atomic 2-leg batch).",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("rr-p"), side: 0, kind: 1, strikeUsd: roundStep(spotUsd * 0.9), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      { id: legId("rr-c"), side: 1, kind: 0, strikeUsd: roundStep(spotUsd * 1.12), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "iron_condor",
    label: "Iron Condor",
    summary: "4-leg bounded range-income batch.",
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("ic-1"), side: 0, kind: 0, strikeUsd: roundStep(spotUsd * 1.12), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      { id: legId("ic-2"), side: 1, kind: 0, strikeUsd: roundStep(spotUsd * 1.25), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      { id: legId("ic-3"), side: 0, kind: 1, strikeUsd: roundStep(spotUsd * 0.88), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      { id: legId("ic-4"), side: 1, kind: 1, strikeUsd: roundStep(spotUsd * 0.75), limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
  {
    id: "calendar_spread",
    label: "Calendar Spread",
    summary: "Short front call + long far call (atomic 2-leg batch).",
    build: ({ spotUsd, expiry, farExpiry, sizeBtc, atmIv }) => {
      const k = roundStep(spotUsd * 1.08);
      return [
        { id: legId("cal-1"), side: 0, kind: 0, strikeUsd: k, limitUsd: 0, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
        { id: legId("cal-2"), side: 1, kind: 0, strikeUsd: k, limitUsd: 0, expiry: farExpiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      ];
    },
  },
  {
    id: "straddle_v3",
    label: "Straddle (1× vault)",
    summary: "Single-vault ATM put + call (requires desk kind 6).",
    requiresKind: 6,
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => {
      const k = roundStep(spotUsd);
      return [
        { id: legId("st"), side: 1, kind: 6, strikeUsd: k, limitUsd: k, expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
      ];
    },
  },
  {
    id: "strangle_v3",
    label: "Strangle (1× vault)",
    summary: "Single-vault OTM put + call (requires desk kind 6).",
    requiresKind: 6,
    build: ({ spotUsd, expiry, sizeBtc, atmIv }) => [
      { id: legId("sg"), side: 1, kind: 6, strikeUsd: roundStep(spotUsd * 0.9), limitUsd: roundStep(spotUsd * 1.1), expiry, collateralBtc: sizeBtc, iv: atmIv, premiumSats: 0n },
    ],
  },
];

/** Filter strategy presets to those supported by the desk's advertised `allowedKinds` (`kind 6` hidden when dormant). */
export function availablePresets(allowedKinds: readonly OptionKind[]): StrategyPreset[] {
  const set = new Set(allowedKinds);
  return ALL_PRESETS.filter((p) => p.requiresKind === undefined || set.has(p.requiresKind));
}
