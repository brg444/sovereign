import { btcShort, dayTime, esc, price, shortAddress } from "./format.ts";
import type { Position, Status } from "./store.ts";
import type { OptionTerms } from "./terms.ts";

export type EarnMode = "cap" | "carry";
export type HashpriceMode = "protect" | "exposure";
export type Product = "earn" | "underwrite" | "protect" | "upside";
export type RouteName = "earn" | "protect" | "hashprice" | "upside" | "positions" | "how";
/** One question of a staged flow, its closing "deal" step, or the full term sheet behind it. */
export type Step = "amount" | "date" | "cap" | "start" | "stop" | "hashrate" | "range" | "deal" | "terms";
/** The three staged flows: Earn with capped upside, Earn with downside risk, Protect. */
export type Flow = "cap" | "carry" | "protect";
export type Route = { name: RouteName; mode?: EarnMode; hpMode?: HashpriceMode; id?: string; step?: Step };

/** The questions each flow asks, in order, ending on the deal. */
export const FLOW_STEPS: Record<Flow, Step[]> = {
  cap: ["amount", "date", "cap", "deal"],
  carry: ["amount", "date", "start", "stop", "deal"],
  protect: ["amount", "date", "start", "stop", "deal"],
};

const FLOW_BASE: Record<Flow, string> = { cap: "#/earn/capped", carry: "#/earn/downside", protect: "#/protect" };

/** #/earn/capped/date · #/protect/stop · #/earn/downside/terms */
export function flowHref(flow: Flow, step: Step): string {
  return `${FLOW_BASE[flow]}/${step}`;
}

export function flowOf(r: Route): Flow | null {
  if (r.name === "protect") return "protect";
  if (r.name === "earn" && r.mode) return r.mode;
  return null;
}

/** Hashprice asks the same two questions for either position, then shows the deal. */
export const HP_STEPS: Step[] = ["hashrate", "range", "deal"];

/** #/hashprice/protect/range · #/hashprice/exposure/terms */
export function hpHref(mode: HashpriceMode, step: Step): string {
  return `#/hashprice/${mode}/${step}`;
}

function stepOf(flow: Flow, raw: string | undefined): Step {
  if (raw === "terms") return "terms";
  return FLOW_STEPS[flow].find((s) => s === raw) ?? "amount";
}

export const NAV_ICON: Record<string, string> = {
  "#/": `<path d="M4 17l5-5 3.5 3L20 7"/><path d="M4 7h7"/>`,
  "#/underwrite": `<path d="M4 6l6 6 3-3 7 8"/><path d="M14 17h6v-6"/><path d="M4 20h16" stroke-dasharray="2 2.5"/>`,
  "#/protect": `<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/>`,
  "#/hashprice": `<path d="M9 4L7 20M17 4l-2 16M4 9h16M3 15h16"/>`,
  "#/upside": `<path d="M4 18l6-6 3 3 7-8"/><path d="M14 7h6v6"/><path d="M4 4h16" stroke-dasharray="2 2.5"/>`,
  "#/positions": `<path d="M4 6h16M4 12h16M4 18h10"/>`,
  "#/how": `<rect x="4" y="4" width="16" height="16"/><path d="M12 11v6M12 7.5v.5"/>`,
};

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const head = parts[0] ?? "";
  if (head === "protect") return { name: "protect", step: stepOf("protect", parts[1]) };
  if (head === "hashprice") {
    // Hashprice opens on the choice between its two positions.
    if (parts[1] !== "protect" && parts[1] !== "exposure") return { name: "hashprice" };
    const step = parts[2] === "terms" ? "terms" : (HP_STEPS.find((s) => s === parts[2]) ?? "hashrate");
    return { name: "hashprice", hpMode: parts[1], step };
  }
  // The old address of the written put's term sheet.
  if (head === "underwrite") return { name: "earn", mode: "carry", step: "terms" };
  if (head === "upside") return parts[1] === "deal" ? { name: "upside", step: "deal" } : { name: "upside" };
  if (head === "positions") return { name: "positions", id: parts[1] };
  if (head === "how") return { name: "how", id: parts[1] };
  if (head === "earn" && parts[1] === "capped") return { name: "earn", mode: "cap", step: stepOf("cap", parts[2]) };
  if (head === "earn" && parts[1] === "downside") return { name: "earn", mode: "carry", step: stepOf("carry", parts[2]) };
  // Earn opens on the choice between its two trade-offs.
  return { name: "earn" };
}

export type NavItem = {
  href: string;
  label: string;
  active: boolean;
  extra?: string;
  short?: string;
};

/** Main navigation items: Earn, Protect, Positions, How it works. Hashprice is for miners and is linked beside them. */
export function navItems(r: Route, count: number): NavItem[] {
  return [
    { href: "#/", label: "Earn", active: r.name === "earn" || r.name === "upside" },
    { href: "#/protect", label: "Protect", active: r.name === "protect" },
    { href: "#/positions", label: "Positions", active: r.name === "positions", extra: count ? `<span class="count">${count}</span>` : "" },
    { href: "#/how", label: "How it works", active: r.name === "how", short: "Guide" },
  ];
}

export function navLink(item: NavItem): string {
  const icon = `<svg class="ti" viewBox="0 0 24 24" aria-hidden="true">${NAV_ICON[item.href] ?? ""}</svg>`;
  const text = item.short ? `<span class="tl">${item.label}</span><span class="ts">${item.short}</span>` : item.label;
  return `<a href="${item.href}"${item.active ? ' aria-current="page"' : ""}${item.short ? ` aria-label="${item.label}"` : ""}>${icon}<span>${text}</span>${item.extra ?? ""}</a>`;
}

export function navHtml(r: Route, count: number): string {
  return `<nav class="nav" aria-label="Main">${navItems(r, count).map(navLink).join("")}</nav>`;
}

export const PILL: Record<Status, [string, string]> = {
  sending: ["Waiting for your deposit", "line"],
  deposited: ["Desk filling", "plain"],
  missed: ["Not filled", "line"],
  lapsed: ["Price lapsed", "plain"],
  returned: ["Deposit returned", "plain"],
  active: ["Active", "on"],
  fixing: ["Awaiting fixing", "plain"],
  settled: ["Settled", "plain"],
  refunded: ["Refunded", "plain"],
  closed: ["Closed early", "plain"],
  checking: ["Checking", "plain"],
};

export function pill(s: Status): string {
  const [label, cls] = PILL[s];
  return `<span class="pill ${cls} mono">${label}</span>`;
}

/** Bitcoin a bought position is about: its collateral for the limited put, sized back from the limit for spreads and capped inverse puts. */
export function notionalOf(p: Position): bigint {
  if (p.side === 0 || (p.kind !== 2 && p.kind !== 3 && p.kind !== 4)) return BigInt(p.collateral);
  const strike = BigInt(p.strike);
  const limit = BigInt(p.limit);
  const width = strike > limit ? strike - limit : limit - strike;
  const collateral = BigInt(p.collateral);
  // The page sized collateral as ceil(notional × width / limit), so several notionals
  // give the same collateral: take the roundest one among them.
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

export function termsOf(p: Position): OptionTerms {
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

export function positionTitle(p: Position): string {
  const t = termsOf(p);
  if (p.side === 0 && p.kind === 0) return `Sell your upside · ${btcShort(t.collateral)} up to ${price(t.strike)}`;
  if (p.side === 0 && p.kind === 3) return `Sell upside spread · ${btcShort(t.collateral)} from ${price(t.strike)} to ${price(t.floor)}`;
  if (p.side === 0) return `Sell downside protection · ${btcShort(t.collateral)} below ${price(t.strike)}`;
  if (p.kind === 0) return `Upside call · ${btcShort(t.collateral)} above ${price(t.strike)}`;
  if (p.kind === 3) return `Upside · ${btcShort(t.notional)} from ${price(t.strike)} to ${price(t.floor)}`;
  return `Protection · ${btcShort(t.notional)} below ${price(t.strike)}`;
}

export function positionsListHtml(positions: Position[], address: string, helpHtml = ""): string {
  const rows = positions.filter((p) => p.status !== "checking" && (!address || p.userAddress === address));
  const body = rows.length
    ? rows
        .map(
          (p) => `<a class="prow" href="#/positions/${p.rfqId}">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75">${p.side === 0 ? (p.kind === 0 || p.kind === 3 ? NAV_ICON["#/"] : NAV_ICON["#/underwrite"]) : p.kind === 0 || p.kind === 3 ? NAV_ICON["#/upside"] : NAV_ICON["#/protect"]}</svg></span>
  <span><b>${positionTitle(p)}</b><span class="sub">${dayTime(p.expiry)}</span></span>
  <span class="pr">${pill(p.status)}<small class="mono">${p.side === 0 ? `Paid ${btcShort(BigInt(p.premium))}` : `Cost ${btcShort(BigInt(p.premium))}`}</small></span>
</a>`,
        )
        .join("")
    : `<p class="empty">No positions yet. <a href="#/">Earn on your Bitcoin</a> or <a href="#/protect">protect it</a> to open one.</p>`;
  const who = address
    ? `Your positions are held in Bitcoin contracts, not in this browser. Ones the desk announced for <span class="mono">${esc(shortAddress(address))}</span> come back on any device.`
    : `Your positions are held in Bitcoin contracts, not in this browser. <button type="button" class="textbtn" data-act="connect">Connect your wallet</button> to bring back ones opened elsewhere.`;
  return `
<header class="ph">
  <h1 id="ptitle" class="h1 small">Your positions${helpHtml}</h1>
  <p class="lede">${who}</p>
</header>
<section class="card pad list" aria-labelledby="ptitle">
  ${body}
</section>`;
}
