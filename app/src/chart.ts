import {
  hashpriceLegPayoffs,
  type HashpriceBundleSide,
  type PoolTradeAction,
} from "../../protocol/hashprice.ts";
import { isBoughtCall, valueAt, type OptionTerms } from "./terms.ts";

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
  /** BTC price in cents used to value the upfront BTC premium once in dollars. Defaults to `spotCents`. */
  premiumSpotCents?: number;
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
  const premSpot = options.premiumSpotCents ?? spotCents;
  const [x0, x1] = range(terms, spotCents);
  const xs = Array.from({ length: SAMPLES + 1 }, (_, i) => x0 + ((x1 - x0) * i) / SAMPLES);
  for (const knot of [terms.strike, terms.floor, spotCents]) if (knot > x0 && knot < x1) xs.push(knot);
  xs.sort((a, b) => a - b);
  const points = xs.map((x) => ({ x, ...valueAt(terms, premium, x, premSpot) }));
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
  // The scrubber (main.ts attachScrub) moves these to the price under the pointer.
  parts.push(`<g class="scrub" visibility="hidden"><line class="scrub-x" y1="${top}" y2="${baseY}"></line>${isBoughtCall(terms) ? "" : `<circle class="scrub-without" r="3.5"></circle>`}<circle class="scrub-with" r="4.5"></circle></g>`);

  if (options.fixCents !== undefined) {
    const fx = X(Math.min(x1, Math.max(x0, options.fixCents)));
    const fy = Y(valueAt(terms, premium, options.fixCents, premSpot).with);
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
    ? "Dollar value on the date, holding only and selling your upside"
    : terms.side === 0
    ? "Dollar value on the date, holding only and selling downside protection"
    : terms.kind === 3
      ? "Your result in dollars on the date, after the cost"
      : "Dollar value on the date, holding only and with protection";
  const frame = `data-x0="${x0}" data-x1="${x1}" data-left="${left}" data-right="${right}" data-top="${top}" data-bottom="${bottom}" data-ymin="${yMin}" data-ymax="${yMax}"`;
  return `<svg class="ch" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${what}, by Bitcoin's price" ${frame}>${parts.join("")}</svg>`;
}

export type PoolChartInput = {
  side: HashpriceBundleSide;
  action: PoolTradeAction;
  strikeSats: bigint;
  collateralSats: bigint;
  estimatedHashprice: bigint;
  quantity: number;
  unitPriceSats: bigint;
  width: number;
  height: number;
  settledHashprice?: bigint;
};

function btcTick(btcVal: number): string {
  const sign = btcVal < 0 ? "−" : "";
  const a = Math.abs(btcVal);
  if (a === 0) return "₿0";
  if (a >= 10) return `${sign}₿${a.toFixed(1)}`;
  if (a >= 1) return `${sign}₿${a.toFixed(2).replace(/\.?0+$/, "")}`;
  if (a >= 0.01) return `${sign}₿${a.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `${sign}₿${a.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/**
 * Bitcoin-denominated payoff chart for Marco's 4-leg `HashpricePosition` bundles:
 * - X-axis: realized hashprice over the block range (`₿/PH` earned over `[startBlock, endBlock]`).
 * - Y-axis: Bitcoin (`₿`) outcome.
 * - Protect revenue (`short` bundle, Buy): compares flat protected mining BTC vs unhedged mining BTC.
 * - Buy exposure (`long` bundle, Buy): compares net BTC result after cost vs not trading (`₿0`).
 * - Sell: compares holding the bundle to the end block vs taking today's BTC bid.
 */
export function poolValueChart(input: PoolChartInput): string {
  const { side, action, strikeSats, collateralSats, estimatedHashprice, quantity, unitPriceSats, width, height } = input;
  const colN = Number(collateralSats);
  const strikeN = Number(strikeSats);
  const estN = Number(estimatedHashprice);
  const x0 = 0;
  const x1 = Math.max(colN * 1.15, estN * 1.1, 1);

  const xs = Array.from({ length: SAMPLES + 1 }, (_, i) => x0 + ((x1 - x0) * i) / SAMPLES);
  for (const knot of [strikeN, colN, estN]) if (knot > x0 && knot < x1) xs.push(knot);
  xs.sort((a, b) => a - b);

  const qty = BigInt(quantity);
  const costSats = unitPriceSats * qty;
  const costBtc = Number(costSats) / 1e8;

  const evalAt = (hpSatsNum: number): { with: number; without: number } => {
    const h = BigInt(Math.max(0, Math.round(hpSatsNum)));
    const { longPair, shortPair } = hashpriceLegPayoffs({
      collateral: collateralSats,
      strike: strikeSats,
      hashprice: h,
    });
    const paySats = qty * (side === "long" ? longPair : shortPair);
    const payBtc = Number(paySats) / 1e8;
    if (action === "sell") {
      return { with: payBtc, without: costBtc };
    }
    if (side === "short") {
      const minedBtc = Number(qty * h) / 1e8;
      return { with: minedBtc + payBtc - costBtc, without: minedBtc };
    }
    return { with: payBtc - costBtc, without: 0 };
  };

  const points = xs.map((x) => ({ x, ...evalAt(x) }));
  const ys = points.flatMap((p) => [p.with, p.without]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const room = Math.max(2, Math.min(5, Math.floor((height - 48) / 30)));
  let step = niceStep(hi - lo || 0.001, room);
  while (Math.ceil(hi / step) - Math.floor(lo / step) > room) step *= 2;
  const yMin = Math.floor(lo / step) * step;
  const yMax = Math.ceil(hi / step) * step;

  const left = width < 420 ? 54 : 62;
  const right = 14;
  const top = 18;
  const bottom = 30;
  const X = (sats: number) => +(left + ((sats - x0) / (x1 - x0)) * (width - left - right)).toFixed(1);
  const Y = (v: number) => +(top + ((yMax - v) / (yMax - yMin || 1)) * (height - top - bottom)).toFixed(1);
  const baseY = height - bottom;
  const parts: string[] = [];

  // Shaded active range from 0 up to the collateral cap.
  const capX = X(Math.min(x1, colN));
  parts.push(`<rect class="band" x="${left}" y="${top}" width="${(capX - left).toFixed(1)}" height="${baseY - top}"></rect>`);

  for (let v = yMin; v <= yMax + step / 2; v += step) {
    const clean = Math.abs(v) < step * 1e-6 ? 0 : v;
    parts.push(`<line class="grid" x1="${left}" x2="${width - right}" y1="${Y(clean)}" y2="${Y(clean)}"></line>`);
    parts.push(`<text class="tick" x="${left - 8}" y="${Y(clean) + 4}" text-anchor="end">${btcTick(clean)}</text>`);
  }
  parts.push(`<line class="axis" x1="${left}" x2="${width - right}" y1="${baseY}" y2="${baseY}"></line>`);
  const estX = X(Math.min(x1, Math.max(x0, estN)));
  parts.push(`<line class="today" x1="${estX}" x2="${estX}" y1="${top}" y2="${baseY}"></line>`);
  parts.push(`<text class="todaylabel" x="${estX}" y="${top - 6}" text-anchor="middle">Est.</text>`);
  parts.push(`<line class="strike" x1="${X(strikeN)}" x2="${X(strikeN)}" y1="${top}" y2="${baseY}"></line>`);
  parts.push(`<line class="limit" x1="${capX}" x2="${capX}" y1="${top}" y2="${baseY}"></line>`);

  const path = (key: "with" | "without") => points.map((p, i) => `${i ? "L" : "M"}${X(p.x)} ${Y(p[key])}`).join(" ");
  parts.push(`<path class="unprot" d="${path("without")}"></path>`);
  parts.push(`<path class="prot" d="${path("with")}"></path>`);

  if (input.settledHashprice !== undefined) {
    const sN = Number(input.settledHashprice);
    const fx = X(Math.min(x1, Math.max(x0, sN)));
    const fy = Y(evalAt(sN).with);
    parts.push(`<line class="fix" x1="${fx}" x2="${fx}" y1="${fy}" y2="${baseY}"></line>`);
    parts.push(`<circle class="fixdot" cx="${fx}" cy="${fy}" r="6"></circle>`);
    parts.push(`<text class="fixlabel" x="${fx}" y="${Math.max(12, fy - 14)}" text-anchor="middle">Settled ${btcTick(sN / 1e8)}</text>`);
  }

  const labels: Array<{ sats: number; text: string; cls: string }> = [
    { sats: strikeN, text: btcTick(strikeN / 1e8), cls: "tick t" },
    { sats: colN, text: btcTick(colN / 1e8), cls: "tick t" },
    { sats: estN, text: btcTick(estN / 1e8), cls: "tick" },
  ];
  const placed: number[] = [];
  for (const label of labels) {
    const at = X(label.sats);
    if (placed.some((p) => Math.abs(p - at) < 52)) continue;
    placed.push(at);
    parts.push(`<text class="${label.cls}" x="${at}" y="${baseY + 18}" text-anchor="middle">${label.text}</text>`);
  }
  const desc = `${side === "short" ? "Protect revenue" : "Buy exposure"} Bitcoin payoff by realized block-range hashprice`;
  return `<svg class="ch" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${desc}">${parts.join("")}</svg>`;
}
