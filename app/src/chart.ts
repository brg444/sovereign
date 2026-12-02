import type { PoolTokenSide, PoolTradeAction } from "../../protocol/hashprice.ts";
import { poolTokenPayoffs } from "../../protocol/pool.ts";
import { valueAt, type OptionTerms } from "./terms.ts";

// One plot for both products: Bitcoin's price on the date along the x axis, the
// dollar value of the client's position up the y axis. Grey is simply holding the
// Bitcoin, pine is what the contract shapes, copper marks only an oracle fixing.

const SAMPLES = 96;

function k(dollars: number): string {
  const sign = dollars < 0 ? "−" : "";
  const a = Math.abs(dollars);
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${sign}$${Math.round(a / 1e3)}k`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  return `${sign}$${Math.round(a)}`;
}

function niceStep(span: number, count: number): number {
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
}

export type ChartOptions = {
  width: number;
  height: number;
  spotCents: number;
  fixCents?: number;
};

/** The price range a chart shows, wide enough for the terms and today's price. */
function range(terms: OptionTerms, spot: number): [number, number] {
  if (terms.kind === 0) {
    return [Math.min(spot, terms.strike) * 0.62, Math.max(spot, terms.strike) * 1.3];
  }
  if (terms.kind === 3) {
    return [Math.min(spot, terms.strike) * 0.8, Math.max(spot, terms.floor) * 1.2];
  }
  return [Math.min(spot, terms.floor) * 0.72, Math.max(spot, terms.strike) * 1.22];
}

export function valueChart(terms: OptionTerms, premium: bigint, options: ChartOptions): string {
  const { width, height, spotCents } = options;
  const [x0, x1] = range(terms, spotCents);
  const xs = Array.from({ length: SAMPLES + 1 }, (_, i) => x0 + ((x1 - x0) * i) / SAMPLES);
  for (const knot of [terms.strike, terms.floor, spotCents]) if (knot > x0 && knot < x1) xs.push(knot);
  xs.sort((a, b) => a - b);
  const points = xs.map((x) => ({ x, ...valueAt(terms, premium, x) }));
  const ys = points.flatMap((p) => [p.with, p.without]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  // As many gridlines as fit about 30px apart, never more than five.
  const room = Math.max(2, Math.min(5, Math.floor((height - 48) / 30)));
  let step = niceStep(hi - lo || 1, room);
  while (Math.ceil(hi / step) - Math.floor(lo / step) > room) step *= 2;
  const yMin = Math.floor(lo / step) * step;
  const yMax = Math.ceil(hi / step) * step;

  const left = width < 420 ? 50 : 58;
  const right = 14;
  const top = 18;
  const bottom = 30;
  const X = (cents: number) => +(left + ((cents - x0) / (x1 - x0)) * (width - left - right)).toFixed(1);
  const Y = (v: number) => +(top + ((yMax - v) / (yMax - yMin || 1)) * (height - top - bottom)).toFixed(1);
  const baseY = height - bottom;
  const parts: string[] = [];

  if (terms.kind !== 0) {
    const a = X(Math.max(x0, Math.min(terms.floor, terms.strike)));
    const b = X(Math.min(x1, Math.max(terms.floor, terms.strike)));
    parts.push(`<rect class="band" x="${a}" y="${top}" width="${(b - a).toFixed(1)}" height="${baseY - top}"></rect>`);
  } else {
    const a = X(terms.strike);
    parts.push(`<rect class="band" x="${a}" y="${top}" width="${(width - right - a).toFixed(1)}" height="${baseY - top}"></rect>`);
  }
  for (let v = yMin; v <= yMax + step / 2; v += step) {
    parts.push(`<line class="grid" x1="${left}" x2="${width - right}" y1="${Y(v)}" y2="${Y(v)}"></line>`);
    parts.push(`<text class="tick" x="${left - 8}" y="${Y(v) + 4}" text-anchor="end">${k(v)}</text>`);
  }
  parts.push(`<line class="axis" x1="${left}" x2="${width - right}" y1="${baseY}" y2="${baseY}"></line>`);
  parts.push(`<line class="today" x1="${X(spotCents)}" x2="${X(spotCents)}" y1="${top}" y2="${baseY}"></line>`);
  parts.push(`<text class="todaylabel" x="${X(spotCents)}" y="${top - 6}" text-anchor="middle">Today</text>`);
  parts.push(`<line class="strike" x1="${X(terms.strike)}" x2="${X(terms.strike)}" y1="${top}" y2="${baseY}"></line>`);
  if (terms.kind !== 0 && terms.floor > x0) {
    parts.push(`<line class="limit" x1="${X(terms.floor)}" x2="${X(terms.floor)}" y1="${top}" y2="${baseY}"></line>`);
  }
  const path = (key: "with" | "without") => points.map((p, i) => `${i ? "L" : "M"}${X(p.x)} ${Y(p[key])}`).join(" ");
  parts.push(`<path class="unprot" d="${path("without")}"></path>`);
  parts.push(`<path class="prot" d="${path("with")}"></path>`);

  if (options.fixCents !== undefined) {
    const fx = X(Math.min(x1, Math.max(x0, options.fixCents)));
    const fy = Y(valueAt(terms, premium, options.fixCents).with);
    parts.push(`<line class="fix" x1="${fx}" x2="${fx}" y1="${fy}" y2="${baseY}"></line>`);
    parts.push(`<circle class="fixdot" cx="${fx}" cy="${fy}" r="6"></circle>`);
    parts.push(`<text class="fixlabel" x="${fx}" y="${Math.max(12, fy - 14)}" text-anchor="middle">Fixed ${k(options.fixCents / 100)}</text>`);
  }

  // Labels for the terms first, then today's price if it has room.
  const labels: Array<{ cents: number; text: string; cls: string }> = [{ cents: terms.strike, text: k(terms.strike / 100), cls: "tick t" }];
  if (terms.kind !== 0 && terms.floor > x0) labels.push({ cents: terms.floor, text: k(terms.floor / 100), cls: "tick t" });
  labels.push({ cents: spotCents, text: k(spotCents / 100), cls: "tick" });
  const placed: number[] = [];
  for (const label of labels) {
    const at = X(label.cents);
    if (placed.some((p) => Math.abs(p - at) < 48)) continue;
    placed.push(at);
    parts.push(`<text class="${label.cls}" x="${at}" y="${baseY + 18}" text-anchor="middle">${label.text}</text>`);
  }
  const what = terms.kind === 0
    ? "Dollar value on the date, holding only and with capped upside"
    : terms.side === 0
    ? "Dollar value on the date, holding only and with downside risk"
    : terms.kind === 3
      ? "Your result in dollars on the date, after the cost"
      : "Dollar value on the date, holding only and with protection";
  return `<svg class="ch" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${what}, by Bitcoin's price">${parts.join("")}</svg>`;
}

export type PoolChartInput = {
  kind: 2 | 3;
  token: PoolTokenSide;
  action: PoolTradeAction;
  strikeCents: number;
  limitCents: number;
  unitCollateral: bigint;
  minedSatsPerPh: bigint;
  quantity: number;
  unitPriceSats: bigint;
  width: number;
  height: number;
  spotCents: number;
  fixCents?: number;
};

/**
 * Dollar-value payoff chart for a Hashprice TokenizedPool leg (LONG or SHORT, Buy or Sell).
 * - Protect revenue · LONG (Buy): compares protected vs unprotected USD mining revenue.
 * - All other legs (Buy): compares net dollar P&L of the tokens against not trading ($0).
 * - Sell: compares holding the tokens to settlement against taking today's cash bid.
 */
export function poolValueChart(input: PoolChartInput): string {
  const { kind, token, action, strikeCents, limitCents, unitCollateral, minedSatsPerPh, quantity, unitPriceSats, width, height, spotCents } = input;
  const x0 = kind === 2
    ? Math.min(spotCents, limitCents) * 0.72
    : Math.min(spotCents, strikeCents) * 0.8;
  const x1 = kind === 2
    ? Math.max(spotCents, strikeCents) * 1.22
    : Math.max(spotCents, limitCents) * 1.2;

  const xs = Array.from({ length: SAMPLES + 1 }, (_, i) => x0 + ((x1 - x0) * i) / SAMPLES);
  for (const knot of [strikeCents, limitCents, spotCents]) if (knot > x0 && knot < x1) xs.push(knot);
  xs.sort((a, b) => a - b);

  const qty = BigInt(quantity);
  const costSats = unitPriceSats * qty;
  const costUsdToday = (Number(costSats) / 1e8) * (spotCents / 100);
  const minedTotalBtc = (Number(minedSatsPerPh) * quantity) / 1e8;

  const evalAt = (cents: number): { with: number; without: number } => {
    const { longPay, shortPay } = poolTokenPayoffs({
      kind,
      priceCents: BigInt(Math.max(1, Math.round(cents))),
      strikeCents: BigInt(strikeCents),
      limitCents: BigInt(limitCents),
      unitCollateral,
    });
    const paySats = qty * (token === "long" ? longPay : shortPay);
    const payUsd = (Number(paySats) / 1e8) * (cents / 100);
    if (action === "sell") {
      return { with: payUsd, without: costUsdToday };
    }
    if (kind === 2 && token === "long") {
      const revUsd = minedTotalBtc * (cents / 100);
      return { with: revUsd + payUsd - costUsdToday, without: revUsd };
    }
    return { with: payUsd - costUsdToday, without: 0 };
  };

  const points = xs.map((x) => ({ x, ...evalAt(x) }));
  const ys = points.flatMap((p) => [p.with, p.without]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const room = Math.max(2, Math.min(5, Math.floor((height - 48) / 30)));
  let step = niceStep(hi - lo || 1, room);
  while (Math.ceil(hi / step) - Math.floor(lo / step) > room) step *= 2;
  const yMin = Math.floor(lo / step) * step;
  const yMax = Math.ceil(hi / step) * step;

  const left = width < 420 ? 50 : 58;
  const right = 14;
  const top = 18;
  const bottom = 30;
  const X = (cents: number) => +(left + ((cents - x0) / (x1 - x0)) * (width - left - right)).toFixed(1);
  const Y = (v: number) => +(top + ((yMax - v) / (yMax - yMin || 1)) * (height - top - bottom)).toFixed(1);
  const baseY = height - bottom;
  const parts: string[] = [];

  const a = X(Math.max(x0, Math.min(limitCents, strikeCents)));
  const b = X(Math.min(x1, Math.max(limitCents, strikeCents)));
  parts.push(`<rect class="band" x="${a}" y="${top}" width="${(b - a).toFixed(1)}" height="${baseY - top}"></rect>`);

  for (let v = yMin; v <= yMax + step / 2; v += step) {
    parts.push(`<line class="grid" x1="${left}" x2="${width - right}" y1="${Y(v)}" y2="${Y(v)}"></line>`);
    parts.push(`<text class="tick" x="${left - 8}" y="${Y(v) + 4}" text-anchor="end">${k(v)}</text>`);
  }
  parts.push(`<line class="axis" x1="${left}" x2="${width - right}" y1="${baseY}" y2="${baseY}"></line>`);
  parts.push(`<line class="today" x1="${X(spotCents)}" x2="${X(spotCents)}" y1="${top}" y2="${baseY}"></line>`);
  parts.push(`<text class="todaylabel" x="${X(spotCents)}" y="${top - 6}" text-anchor="middle">Today</text>`);
  parts.push(`<line class="strike" x1="${X(strikeCents)}" x2="${X(strikeCents)}" y1="${top}" y2="${baseY}"></line>`);
  parts.push(`<line class="limit" x1="${X(limitCents)}" x2="${X(limitCents)}" y1="${top}" y2="${baseY}"></line>`);

  const path = (key: "with" | "without") => points.map((p, i) => `${i ? "L" : "M"}${X(p.x)} ${Y(p[key])}`).join(" ");
  parts.push(`<path class="unprot" d="${path("without")}"></path>`);
  parts.push(`<path class="prot" d="${path("with")}"></path>`);

  if (input.fixCents !== undefined) {
    const fx = X(Math.min(x1, Math.max(x0, input.fixCents)));
    const fy = Y(evalAt(input.fixCents).with);
    parts.push(`<line class="fix" x1="${fx}" x2="${fx}" y1="${fy}" y2="${baseY}"></line>`);
    parts.push(`<circle class="fixdot" cx="${fx}" cy="${fy}" r="6"></circle>`);
    parts.push(`<text class="fixlabel" x="${fx}" y="${Math.max(12, fy - 14)}" text-anchor="middle">Fixed ${k(input.fixCents / 100)}</text>`);
  }

  const labels: Array<{ cents: number; text: string; cls: string }> = [
    { cents: strikeCents, text: k(strikeCents / 100), cls: "tick t" },
    { cents: limitCents, text: k(limitCents / 100), cls: "tick t" },
    { cents: spotCents, text: k(spotCents / 100), cls: "tick" },
  ];
  const placed: number[] = [];
  for (const label of labels) {
    const at = X(label.cents);
    if (placed.some((p) => Math.abs(p - at) < 48)) continue;
    placed.push(at);
    parts.push(`<text class="${label.cls}" x="${at}" y="${baseY + 18}" text-anchor="middle">${label.text}</text>`);
  }
  const desc = `${kind === 2 ? "Protect revenue" : "Buy exposure"} ${token.toUpperCase()} token payoff by Bitcoin's price`;
  return `<svg class="ch" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${desc}">${parts.join("")}</svg>`;
}
