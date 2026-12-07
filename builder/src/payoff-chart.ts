import { holderPayoff, optionFairFraction } from "../../client/index.ts";
import type { DraftLeg } from "./templates.ts";

const YEAR = 365 * 24 * 60 * 60;

export type PayoffUnit = "usd" | "btc";

export type PayoffPoint = {
  spotUsd: number;
  expiryPnl: number;
  nowPnl: number;
};

export type PayoffSummary = {
  points: PayoffPoint[];
  minSpot: number;
  maxSpot: number;
  maxProfit: number;
  maxLoss: number;
  breakevens: number[];
  unit: PayoffUnit;
};

/** Compute net strategy P&L (in USD or BTC) at settlement `stUsd` and today `T+0`. */
export function computePayoffCurve(input: {
  legs: readonly DraftLeg[];
  spotUsd: number;
  nowS: number;
  unit: PayoffUnit;
  steps?: number;
}): PayoffSummary {
  const { legs, spotUsd, nowS, unit } = input;
  const steps = input.steps ?? 96;
  const minSpot = Math.max(100, spotUsd * 0.45);
  const maxSpot = spotUsd * 1.85;
  if (!legs.length || !(spotUsd > 0)) {
    return { points: [], minSpot, maxSpot, maxProfit: 0, maxLoss: 0, breakevens: [], unit };
  }

  const evalPoint = (sUsd: number): PayoffPoint => {
    const sCents = BigInt(Math.max(1, Math.round(sUsd * 100)));
    let expBtc = 0;
    let expUsd = 0;
    let nowBtc = 0;
    let nowUsd = 0;

    for (const leg of legs) {
      const colSats = BigInt(Math.max(1, Math.round(leg.collateralBtc * 1e8)));
      const strikeCents = BigInt(Math.max(1, Math.round(leg.strikeUsd * 100)));
      const limitCents = BigInt(Math.max(0, Math.round(leg.limitUsd * 100)));
      const premBtc = Number(leg.premiumSats) / 1e8;
      const sign = leg.side === 1 ? 1 : -1;

      let phBtc = 0;
      try {
        phBtc = Number(holderPayoff({
          kind: leg.kind,
          price: sCents,
          strike: strikeCents,
          limit: limitCents,
          collateral: colSats,
        })) / 1e8;
      } catch {
        phBtc = 0;
      }
      // Option-only P&L relative to trade-open premium (valued in BTC or USD at entry spot for flat USD readouts).
      expBtc += sign * (phBtc - premBtc);
      expUsd += sign * (phBtc * sUsd - premBtc * spotUsd);

      const years = Math.max(leg.expiry - nowS, 1) / YEAR;
      const fairFrac = optionFairFraction({
        kind: leg.kind,
        spotCents: sUsd * 100,
        strikeCents: Number(strikeCents),
        limitCents: Number(limitCents),
        years,
        vol: leg.iv > 0 ? leg.iv : 0.6,
      });
      const markBtc = fairFrac * (Number(colSats) / 1e8);
      nowBtc += sign * (markBtc - premBtc);
      nowUsd += sign * (markBtc * sUsd - premBtc * spotUsd);
    }

    return {
      spotUsd: sUsd,
      expiryPnl: unit === "usd" ? expUsd : expBtc,
      nowPnl: unit === "usd" ? nowUsd : nowBtc,
    };
  };

  const points: PayoffPoint[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const s = minSpot + ((maxSpot - minSpot) * i) / steps;
    points.push(evalPoint(s));
  }

  let maxProfit = -Infinity;
  let maxLoss = Infinity;
  const breakevens: number[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (p.expiryPnl > maxProfit) maxProfit = p.expiryPnl;
    if (p.expiryPnl < maxLoss) maxLoss = p.expiryPnl;
    if (i > 0) {
      const prev = points[i - 1]!;
      if ((prev.expiryPnl < 0 && p.expiryPnl >= 0) || (prev.expiryPnl > 0 && p.expiryPnl <= 0)) {
        const denom = p.expiryPnl - prev.expiryPnl;
        const frac = denom !== 0 ? -prev.expiryPnl / denom : 0;
        breakevens.push(Math.round(prev.spotUsd + frac * (p.spotUsd - prev.spotUsd)));
      }
    }
  }

  return {
    points,
    minSpot,
    maxSpot,
    maxProfit: Number.isFinite(maxProfit) ? maxProfit : 0,
    maxLoss: Number.isFinite(maxLoss) ? maxLoss : 0,
    breakevens: breakevens.slice(0, 4),
    unit,
  };
}

function fmtVal(v: number, unit: PayoffUnit): string {
  const sign = v > 0 ? "+" : v < 0 ? "−" : "";
  const abs = Math.abs(v);
  if (unit === "usd") {
    return `${sign}$${abs >= 100 ? Math.round(abs).toLocaleString("en-US") : abs.toFixed(2)}`;
  }
  return `${sign}₿${abs.toFixed(4)}`;
}

/** Render a crisp responsive SVG payoff diagram (expiry + T+0 curve, zero line, spot line, hover scrub). */
export function renderPayoffSvg(summary: PayoffSummary, spotUsd: number): string {
  const W = 540;
  const H = 220;
  const padL = 56;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const iw = W - padL - padR;
  const ih = H - padT - padB;

  if (!summary.points.length) {
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Empty payoff chart"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--muted)" font-size="12">Select a preset or click a chain quote to inspect payoff.</text></svg>`;
  }

  let yMin = 0;
  let yMax = 0;
  for (const p of summary.points) {
    yMin = Math.min(yMin, p.expiryPnl, p.nowPnl);
    yMax = Math.max(yMax, p.expiryPnl, p.nowPnl);
  }
  const ySpan = Math.max(yMax - yMin, summary.unit === "usd" ? 100 : 0.001);
  yMin -= ySpan * 0.1;
  yMax += ySpan * 0.1;

  const xOf = (s: number) => padL + ((s - summary.minSpot) / (summary.maxSpot - summary.minSpot)) * iw;
  const yOf = (y: number) => padT + (1 - (y - yMin) / (yMax - yMin)) * ih;

  const expPath = summary.points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.spotUsd).toFixed(1)},${yOf(p.expiryPnl).toFixed(1)}`)
    .join(" ");
  const nowPath = summary.points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.spotUsd).toFixed(1)},${yOf(p.nowPnl).toFixed(1)}`)
    .join(" ");

  const yZero = yOf(0);
  const xSpot = xOf(spotUsd);
  const ticks = [summary.minSpot, (summary.minSpot + spotUsd) / 2, spotUsd, (spotUsd + summary.maxSpot) / 2, summary.maxSpot];
  const beDots = summary.breakevens
    .map((be) => `<circle cx="${xOf(be).toFixed(1)}" cy="${yZero.toFixed(1)}" r="3.5" fill="var(--text)" />`)
    .join("");

  return `
    <svg viewBox="0 0 ${W} ${H}" data-payoff-svg="1" role="img" aria-label="Strategy payoff diagram">
      <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="var(--border)" stroke-width="1.2" />
      <line x1="${xSpot.toFixed(1)}" y1="${padT}" x2="${xSpot.toFixed(1)}" y2="${H - padB}" stroke="var(--muted)" stroke-dasharray="3 3" stroke-width="1" />
      <path d="${nowPath}" fill="none" stroke="var(--curve-now)" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.9" />
      <path d="${expPath}" fill="none" stroke="var(--curve-exp)" stroke-width="2.2" />
      ${beDots}
      <text x="${padL - 6}" y="${padT + 8}" text-anchor="end" fill="var(--muted)" font-size="10" class="mono">${fmtVal(yMax, summary.unit)}</text>
      <text x="${padL - 6}" y="${(yZero + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10" class="mono">0</text>
      <text x="${padL - 6}" y="${H - padB}" text-anchor="end" fill="var(--muted)" font-size="10" class="mono">${fmtVal(yMin, summary.unit)}</text>
      ${ticks.map((t) => `<text x="${xOf(t).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--muted)" font-size="10" class="mono">$${Math.round(t / 1000)}k</text>`).join("")}
      <line x1="0" y1="${padT}" x2="0" y2="${H - padB}" stroke="var(--accent)" stroke-width="1" opacity="0" data-scrub-line="1" />
    </svg>
    <div class="toolbar" style="margin:6px 0 0;font-size:11px">
      <span><span style="color:var(--curve-exp)">●</span> At expiry &nbsp; <span style="color:var(--curve-now)">┄</span> Today (T+0)</span>
      <span class="mono note" data-scrub-readout="1">Spot $${Math.round(spotUsd).toLocaleString("en-US")}</span>
    </div>
    <div class="greeks-bar">
      <div class="stat"><div class="k">Max Profit (range)</div><div class="v mono" style="color:var(--bid)">${fmtVal(summary.maxProfit, summary.unit)}</div></div>
      <div class="stat"><div class="k">Max Loss (range)</div><div class="v mono" style="color:var(--ask)">${fmtVal(summary.maxLoss, summary.unit)}</div></div>
      <div class="stat"><div class="k">Breakevens</div><div class="v mono">${summary.breakevens.length ? summary.breakevens.map((b) => `$${b.toLocaleString("en-US")}`).join(", ") : "—"}</div></div>
    </div>
  `;
}
