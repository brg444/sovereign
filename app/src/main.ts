import { DESK_SPREAD_BPS } from "../../protocol/constants.ts";
import { btcUsdCents, fetchSurface, type SurfacePoint } from "../../protocol/deribit.ts";
import type { OptionPosition } from "../../protocol/messages.ts";
import { valueChart } from "./chart.ts";
import { rfqReady } from "./config.ts";
import { explainError } from "./explain.ts";
import { btc, btcShort, clock, day, dayTime, esc, pct, price, shortAddress, usd, usdOf } from "./format.ts";
import {
  ACTIVE_PROFILE,
  EXPLORER_TX_URL,
  WALLET_URL,
  cancelIntent,
  clearAddress,
  paymentUri,
  readAddress,
  readPubkey,
  reboardVault,
  refundVault,
  registerExecutorDelegations,
  registerIntent,
  saveAddress,
} from "./fund.ts";
import { requestQuotes, watchMyPositions, type FirmQuote } from "./rfq.ts";
import {
  LAPSE_WATCH_S,
  RANK,
  TERMINAL,
  fromAnnouncement,
  fromQuote,
  loadPositions,
  nextStatus,
  savePositions,
  shouldKeepBeforeForget,
  type Position,
  type Status,
} from "./store.ts";
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UP_CAPS,
  UP_STRIKES,
  UW_STRIKES,
  clientAt,
  clientBitcoinAt,
  earnTerms,
  indicativePremium,
  premiumRate,
  protectTerms,
  underwriteTerms,
  upsideTerms,
  valueAt,
  type OptionTerms,
} from "./terms.ts";
import { addressBalance, pkScriptOf, readPosition, refreshRows, watchRows, type ChainUpdate, type WatchRow } from "./watch.ts";
import {
  callbackAllowed,
  pageCallback,
  popupHandoffMessage,
  readWalletHandoff,
  readWalletHandoffMessage,
  stripWalletParams,
  walletAppUrl,
  walletMessageTarget,
  type WalletHandoff,
} from "./wallet-link.ts";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type Product = "earn" | "underwrite" | "protect" | "upside";
type RouteName = Product | "positions" | "how";
type Route = { name: RouteName; id?: string };

type Review = {
  product: Product;
  terms: OptionTerms;
  indicative: bigint | null;
  spotCents: number;
  agreed: boolean;
  quoting: boolean;
  quote: FirmQuote | null;
  note: string;
};

const state = {
  spot: null as number | null,
  points: null as SurfacePoint[] | null,
  feedNote: "",
  earn: { amount: 10_000_000n, days: 30, cap: 15 },
  underwrite: { amount: 10_000_000n, days: 30, strike: 10, limit: 50 },
  protect: { amount: 10_000_000n, days: 30, strike: 5, limit: 30 },
  upside: { amount: 10_000_000n, days: 30, strike: 5, cap: 30 },
  address: "",
  pubkey: "",
  balance: null as bigint | null,
  review: null as Review | null,
  connect: false,
  connectError: "",
  pasted: "",
  positions: loadPositions(),
  notice: "",
  status: {} as Record<string, string>,
};

const app = document.getElementById("app") ?? document.body.appendChild(document.createElement("div"));
const overlay = document.body.appendChild(document.createElement("div"));
overlay.id = "overlay";
const DUSTY = 0n; // clientAt already folds dust, so any payout above zero is real.
let quoteGen = 0;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function persist(): void {
  savePositions(state.positions);
}

function find(id: string): Position | undefined {
  return state.positions.find((p) => p.rfqId === id);
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const LOGO = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect width="24" height="24" fill="#0d5c4f"/><rect y="8.5" width="24" height="7" fill="#e2f0ec" opacity=".28"/><rect y="7.75" width="24" height="1.5" fill="#e2f0ec"/><rect y="14.75" width="24" height="1.5" fill="#e2f0ec"/></svg>`;
const THEME_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="4.5"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>`;
const BACK = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`;
const NAV_ICON: Record<string, string> = {
  "#/": `<path d="M4 17l5-5 3.5 3L20 7"/><path d="M4 7h7"/>`,
  "#/underwrite": `<path d="M4 6l6 6 3-3 7 8"/><path d="M14 17h6v-6"/><path d="M4 20h16" stroke-dasharray="2 2.5"/>`,
  "#/protect": `<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/>`,
  "#/upside": `<path d="M4 18l6-6 3 3 7-8"/><path d="M14 7h6v6"/><path d="M4 4h16" stroke-dasharray="2 2.5"/>`,
  "#/positions": `<path d="M4 6h16M4 12h16M4 18h10"/>`,
  "#/how": `<rect x="4" y="4" width="16" height="16"/><path d="M12 11v6M12 7.5v.5"/>`,
};

function route(): Route {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const head = parts[0] ?? "";
  if (head === "protect") return { name: "protect" };
  if (head === "underwrite") return { name: "underwrite" };
  if (head === "upside") return { name: "upside" };
  if (head === "positions") return { name: "positions", id: parts[1] };
  if (head === "how") return { name: "how", id: parts[1] };
  return { name: "earn" };
}

function navLink(href: string, label: string, on: boolean, extra = "", short = ""): string {
  const icon = `<svg class="ti" viewBox="0 0 24 24" aria-hidden="true">${NAV_ICON[href] ?? ""}</svg>`;
  const text = short ? `<span class="tl">${label}</span><span class="ts">${short}</span>` : label;
  return `<a href="${href}"${on ? ' aria-current="page"' : ""}${short ? ` aria-label="${label}"` : ""}>${icon}<span>${text}</span>${extra}</a>`;
}

function walletHtml(): string {
  if (!state.address) return `<button type="button" class="connect" data-act="connect">Connect</button>`;
  const balance = state.balance === null ? "" : `<span class="bal">${btcShort(state.balance)}</span>`;
  return `<button type="button" class="wallet mono" data-act="connect" title="${esc(state.address)}"><span class="dot" aria-hidden="true"></span>${balance}<span>${esc(shortAddress(state.address))}</span></button>`;
}

function openCount(): number {
  return state.positions.filter((p) => !["returned", "lapsed", "checking"].includes(p.status) && (!state.address || p.userAddress === state.address)).length;
}

function shell(r: Route, content: string): string {
  const count = openCount();
  return `
<div class="bar"><header class="top">
  <a class="brand" href="#/">${LOGO}<span class="b1">Sovereign</span><span class="b2">Bitcoin</span></a>
  <nav class="nav" aria-label="Main">
    ${navLink("#/", "Earn", r.name === "earn")}
    ${navLink("#/underwrite", "Underwrite", r.name === "underwrite")}
    ${navLink("#/protect", "Protect", r.name === "protect")}
    ${navLink("#/upside", "Upside", r.name === "upside")}
    ${navLink("#/positions", "Positions", r.name === "positions", count ? `<span class="count">${count}</span>` : "")}
    ${navLink("#/how", "How it works", r.name === "how", "", "Guide")}
  </nav>
  <button type="button" class="theme" data-act="theme" aria-label="Switch between light and dark">${THEME_ICON}</button>
  ${walletHtml()}
</header></div>
${state.notice ? `<p class="notice" role="status">${esc(state.notice)} <button type="button" class="textbtn" data-act="dismiss">Dismiss</button></p>` : ""}
<main class="page" id="main">${content}</main>`;
}

function seg<T>(name: string, values: T[], current: T, label: (v: T) => string, aria: string): string {
  return `<span class="seg" role="radiogroup" aria-label="${aria}">${values
    .map((v) => `<button type="button" role="radio" class="mono" aria-checked="${v === current}" data-act="${name}" data-v="${String(v)}">${label(v)}</button>`)
    .join("")}</span>`;
}

function row(label: string, value: string, cls = ""): string {
  const kind = /\d/.test(value) ? "mono" : "txt";
  return `<div class="kv ${cls}"><span>${label}</span><span class="${kind}">${value}</span></div>`;
}

function sheetRow(label: string, body: string, cls = ""): string {
  return `<div class="ts-row ${cls}"><span class="ts-k">${label}</span><div class="ts-v">${body}</div></div>`;
}

function spotHtml(): string {
  if (state.spot === null) return `<p class="spot mono"><span class="muted">${esc(state.feedNote || "Reading Bitcoin’s price")}</span></p>`;
  return `<p class="spot mono" title="Deribit BTC/USD index"><span>Bitcoin</span><b>${price(state.spot)}</b></p>`;
}

const amountLabel = (sats: bigint) => btcShort(sats);
const tenorLabel = (d: number) => `${d} days`;

// ---------------------------------------------------------------------------
// Live terms
// ---------------------------------------------------------------------------

type Live = { terms: OptionTerms; premium: bigint | null; spot: number };

function earnLive(): Live | null {
  if (state.spot === null) return null;
  const t = now();
  const terms = earnTerms({ collateral: state.earn.amount, days: state.earn.days, capPct: state.earn.cap, spotCents: state.spot, now: t });
  const ind = state.points ? indicativePremium(terms, state.spot, state.points, t) : null;
  return { terms, premium: ind?.premium ?? null, spot: state.spot };
}

function protectLive(): Live | null {
  if (state.spot === null) return null;
  const t = now();
  const p = state.protect;
  const terms = protectTerms({ notional: p.amount, days: p.days, strikePct: p.strike, limitPct: p.limit, spotCents: state.spot, now: t });
  const ind = state.points ? indicativePremium(terms, state.spot, state.points, t) : null;
  return { terms, premium: ind?.premium ?? null, spot: state.spot };
}

function upsideLive(): Live | null {
  if (state.spot === null) return null;
  const t = now();
  const u = state.upside;
  const terms = upsideTerms({ notional: u.amount, days: u.days, strikePct: u.strike, capPct: u.cap, spotCents: state.spot, now: t });
  const ind = state.points ? indicativePremium(terms, state.spot, state.points, t) : null;
  return { terms, premium: ind?.premium ?? null, spot: state.spot };
}

function underwriteLive(): Live | null {
  if (state.spot === null) return null;
  const t = now();
  const w = state.underwrite;
  const terms = underwriteTerms({ collateral: w.amount, days: w.days, strikePct: w.strike, limitPct: w.limit, spotCents: state.spot, now: t });
  const ind = state.points ? indicativePremium(terms, state.spot, state.points, t) : null;
  return { terms, premium: ind?.premium ?? null, spot: state.spot };
}

function liveFor(product: Product): Live | null {
  if (product === "earn") return earnLive();
  if (product === "underwrite") return underwriteLive();
  return product === "protect" ? protectLive() : upsideLive();
}

function daysTo(expiry: number): number {
  return Math.max(1, Math.round((expiry - now()) / 86_400));
}

/** Why these terms can't go to the desk, or "" when they can. */
function unquotable(live: Live | null): string {
  if (!live) return "Waiting for Bitcoin’s price.";
  const c = live.terms.collateral;
  if (c < ACTIVE_PROFILE.collateralMin) return `Too small to quote: the contract needs at least ${btc(ACTIVE_PROFILE.collateralMin)} locked.`;
  if (c > ACTIVE_PROFILE.collateralMax) return `Too large to quote: at most ${btc(ACTIVE_PROFILE.collateralMax)} can be locked in one contract.`;
  if (state.points && live.premium === null) return "The premium would be too small to quote. Choose a larger amount or another term.";
  return "";
}

function reviewButtons(product: Product, live: Live | null): { desk: string; phone: string; note: string; why: string } {
  const why = unquotable(live);
  const off = why ? " disabled" : "";
  return {
    desk: `<button type="button" class="btn wide act-desk" data-act="review" data-v="${product}"${off}>Review terms</button>`,
    phone: `<button type="button" class="btn" data-act="review" data-v="${product}"${off}>Review terms</button>`,
    note: `<p class="fine center act-desk${why ? " warn-note" : ""}">${why || "The desk confirms a firm price when you review. It holds for 60 seconds."}</p>`,
    why,
  };
}

function phoneBar(summary: string, buttons: { phone: string; why: string }): string {
  const line = buttons.why ? `<p class="act-sum warn-note">${buttons.why}</p>` : `<p class="act-sum">${summary}</p>`;
  return `<div class="act home-act">${line}${buttons.phone}</div>`;
}

/** Four settlement prices side by side, as the term sheet's last row. */
function scenarioCard(heading: string, rows: Array<{ cents: number; label: string; value: string; sub: string }>): string {
  if (!rows.length) return "";
  return `<div class="ts-row sc-row" role="group" aria-label="${heading}"><span class="ts-k">If Bitcoin settles at<small>${heading}</small></span><div class="ts-v"><div class="sc-grid">${rows
    .map((r) => `<div class="sc"><p class="sc-at"><b class="mono">${price(r.cents)}</b><span>${r.label}</span></p><p class="sc-v"><b class="mono">${r.value}</b> <span>${r.sub}</span></p></div>`)
    .join("")}</div></div></div>`;
}

/** 1 Jan 2027, 08:00 UTC */
function shortDate(unix: number): string {
  const d = new Date(unix * 1000);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${date}, ${time} UTC`;
}

const HELP: Record<string, { text: string; anchor: string; link: string }> = {
  earn: { text: "Earn is a covered call, sold in Switzerland as a Bitcoin Discount Certificate. You lock Bitcoin in a contract until the date and the desk pays you a premium today. If Bitcoin settles at or below the cap, all of it comes back; above the cap you receive the cap’s dollar value in Bitcoin, so the rise beyond it goes to the desk.", anchor: "how-earn", link: "How Earn works" },
  underwrite: { text: "Underwrite is a put you write, backed by your Bitcoin. The desk pays you today for carrying a fall below the strike: at or above it all your Bitcoin comes back, and below it the desk takes Bitcoin from the contract as the price falls, all of it at the limit. Nothing beyond what you lock can ever be taken.", anchor: "how-underwrite", link: "How Underwrite works" },
  protect: { text: "Protect is a put you buy from the desk. You pay once today and your Bitcoin stays in your wallet. If Bitcoin settles below the strike, the contract pays you in Bitcoin, more the further it falls, until the Protection Limit. The desk locks that maximum in the contract in the same transaction that takes your payment.", anchor: "how-protect", link: "How Protect works" },
  upside: { text: "Upside is a call spread you buy from the desk. You pay once today, and if Bitcoin settles above the strike the contract pays you in Bitcoin, more the higher it settles, until the cap. The desk locks the most it can owe when you pay, and the most you can lose is the premium.", anchor: "how-upside", link: "How Upside works" },
  positions: { text: "Each position is a contract on Arkade, not a balance in this browser. Your deposit stays yours until the desk fills it. After the date the vault settles on the oracle’s price, or refunds both sides if no price arrives within 24 hours.", anchor: "how-settles", link: "How a position settles" },
};

/** A small button beside a page title that opens a short explanation and a link into How it works. */
function helpButton(key: string): string {
  const h = HELP[key];
  if (!h) return "";
  return `<span class="help-wrap"><button type="button" class="help" data-act="help" aria-expanded="false" aria-controls="help-${key}" aria-label="What is this?"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.6"/><path d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.4"/><path d="M8 11.3v.2"/></svg></button><span class="help-pop" id="help-${key}" role="note" hidden><span>${h.text}</span><a href="#/how/${h.anchor.replace(/^how-/, "")}">${h.link}</a></span></span>`;
}

function premiumText(premium: bigint | null): string {
  return premium === null ? "—" : btc(premium);
}

// ---------------------------------------------------------------------------
// Earn: the Bitcoin Discount Certificate term sheet
// ---------------------------------------------------------------------------

function earnView(): string {
  const live = earnLive();
  const e = state.earn;
  const t = live?.terms;
  const buttons = reviewButtons("earn", live);
  const spot = live?.spot ?? 0;
  const premium = live?.premium ?? null;
  const rate = t && premium !== null ? premiumRate(t, premium, now()) : null;
  const cap = t ? price(t.strike) : "—";
  const outcomes = t
    ? ([
        [spot * 0.8, "20% below today"],
        [spot, "Today’s price"],
        [t.strike, "The cap"],
        [t.strike * 1.15, "15% above the cap"],
      ] as Array<[number, string]>)
    : [];
  const pay = premium ?? 0n;
  const scenarios = scenarioCard(
    "You end with",
    outcomes.map(([cents, label]) => {
      const end = t ? clientBitcoinAt(t, pay, cents) : 0n;
      return { cents, label, value: btcShort(end), sub: usd(usdOf(end, cents)) };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Be paid today on Bitcoin you hold${helpButton("earn")}</h1>
    <p class="lede">A Bitcoin Discount Certificate: lock Bitcoin until a date, receive the premium now, and give up the rise above a cap. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${sheetRow("Bitcoin locked", `<div class="ts-inline">${seg("earnAmount", AMOUNTS, e.amount, amountLabel, "Bitcoin locked")}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">Held by the contract until the date, never by the desk.</p>`, "first")}
    ${sheetRow("Date", `<div class="ts-inline">${seg("earnDays", TENORS, e.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Cap", `<div class="ts-inline">${seg("earnCap", CAPS, e.cap, (v) => `+${v}%`, "Cap above today")}<span class="term">${cap}</span></div><p class="ts-d">Above the cap you receive its dollar value in Bitcoin, not the full ${btcShort(e.amount)}.</p>`)}
    ${sheetRow("Paid to you", `<span class="term">${premiumText(premium)} today</span><p class="ts-d">From the desk, in the transaction that opens the contract. Yours whatever the price does next.</p>`, "dup")}
    ${sheetRow("Settled", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. With no fixing within 24 hours, the contract refunds both sides</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What you receive">
    <p class="label">Paid to you today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${rate && t ? `${usd(usdOf(pay, spot))} · ${pct(rate.term)} for ${rate.days} days · about ${pct(rate.year, 1)} a year` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">At or below <b class="mono">${cap}</b>, all <b class="mono">${btcShort(e.amount)}</b> comes back too.</p>
    <div class="chart" data-chart="earn"></div>
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>With the certificate</span></p>
    ${buttons.desk}
    ${buttons.note}
  </aside>
</div>
${phoneBar(`Paid to you today: <b class="mono">${premiumText(premium)}</b> · cap ${cap}`, buttons)}`;
}

// ---------------------------------------------------------------------------
// Protect: the put term sheet
// ---------------------------------------------------------------------------

/** The position's value falls to the strike and rises above it, so its least value down to the floor sits at one of the two. */
function heldAtLeast(t: OptionTerms, premium: bigint): number {
  return Math.min(valueAt(t, premium, t.floor).with, valueAt(t, premium, t.strike).with);
}

function protectView(): string {
  const live = protectLive();
  const p = state.protect;
  const t = live?.terms;
  const buttons = reviewButtons("protect", live);
  const spot = live?.spot ?? 0;
  const premium = live?.premium ?? null;
  const pay = premium ?? 0n;
  const share = t && premium !== null ? (Number(premium) / Number(t.notional)) * 100 : null;
  const limitLabel = (v: number) => (v >= 50 ? "Half" : `−${v}%`);
  const stopsNote = t
    ? t.kind === 1
      ? "Half the strike. Down to here you are paid the exact dollar fall on each Bitcoin protected."
      : "The Protection Limit. Below it the payout stops growing."
    : "";
  const outcomes = t
    ? ([
        [t.strike * 1.08, "Above the strike", "The cost is not returned"],
        [(t.strike + t.floor) / 2, "Midway", ""],
        [t.floor, t.kind === 1 ? "Half the strike" : "The Protection Limit", "The most it pays"],
        [t.floor * 0.8, "Further below", "Nothing more is paid"],
      ] as Array<[number, string, string]>)
    : [];
  const scenarios = scenarioCard(
    "The contract pays",
    outcomes.map(([cents, label, sub]) => {
      const paid = t ? clientAt(t, cents) : 0n;
      return { cents, label, value: btcShort(paid), sub: paid > DUSTY ? usd(usdOf(paid, cents)) : sub };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Protect the dollar value of your Bitcoin${helpButton("protect")}</h1>
    <p class="lede">Pay once today. If Bitcoin settles below your strike on the date, the contract pays you in Bitcoin, down to the Protection Limit. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${sheetRow("Bitcoin protected", `<div class="ts-inline">${seg("protAmount", AMOUNTS, p.amount, amountLabel, "Bitcoin protected")}<span class="ts-d">${t ? `${usd(usdOf(t.notional, spot))} today` : ""}</span></div><p class="ts-d">It stays in your wallet. You send only the premium.</p>`, "first")}
    ${sheetRow("Date", `<div class="ts-inline">${seg("protDays", TENORS, p.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Protection starts", `<div class="ts-inline">${seg("protStrike", STRIKES, p.strike, (v) => (v === 0 ? "Today" : `−${v}%`), "Strike below today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">The strike. Nothing is paid at or above it.</p>`)}
    ${sheetRow("Protection stops", `<div class="ts-inline">${seg("protLimit", LIMITS, p.limit, limitLabel, "Protection Limit below the strike")}<span class="term">${t ? price(t.floor) : "—"}</span></div><p class="ts-d">${stopsNote}</p>`)}
    ${sheetRow("Most you can receive", `<span class="term">${t ? btc(t.collateral) : "—"}</span><p class="ts-d">${t ? `${usd(usdOf(t.collateral, t.floor))} at ${price(t.floor)}. The desk locks it in the contract in the same transaction that takes your payment.` : ""}</p>`)}
    ${sheetRow("Paid", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Once and automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. A fall that recovers before the date pays nothing</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What it costs">
    <p class="label">You pay once, today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${t && share !== null ? `${usd(usdOf(pay, spot))} · ${pct(share)} of the Bitcoin protected · no margin` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${t && premium !== null ? `Down to <b class="mono">${price(t.floor)}</b>, ${btcShort(t.notional)} is worth at least <b class="mono">${usd(heldAtLeast(t, pay))}</b> after the cost.` : "&nbsp;"}</p>
    <div class="chart" data-chart="protect"></div>
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>With protection</span></p>
    ${buttons.desk}
    ${buttons.note}
  </aside>
</div>
${phoneBar(`You pay once, today: <b class="mono">${premiumText(premium)}</b> · no margin`, buttons)}`;
}

// ---------------------------------------------------------------------------
// Underwrite: the written put term sheet
// ---------------------------------------------------------------------------

function underwriteView(): string {
  const live = underwriteLive();
  const w = state.underwrite;
  const t = live?.terms;
  const buttons = reviewButtons("underwrite", live);
  const spot = live?.spot ?? 0;
  const premium = live?.premium ?? null;
  const pay = premium ?? 0n;
  const rate = t && premium !== null ? premiumRate(t, premium, now()) : null;
  const limitLabel = (v: number) => (v >= 50 ? "Half" : `−${v}%`);
  const stopsNote = t
    ? t.kind === 1
      ? "Half the strike. Down to it, you lose dollars twice as fast as holding."
      : "The limit. Down to it, you lose Bitcoin in a straight line."
    : "";
  const outcomes = t
    ? ([
        [spot, "Today’s price"],
        [t.strike, "The strike"],
        [(t.strike + t.floor) / 2, "Midway"],
        [t.floor, t.kind === 1 ? "Half the strike" : "The limit"],
      ] as Array<[number, string]>)
    : [];
  const scenarios = scenarioCard(
    "You end with",
    outcomes.map(([cents, label]) => {
      const end = t ? clientBitcoinAt(t, pay, cents) : 0n;
      return { cents, label, value: btcShort(end), sub: usd(usdOf(end, cents)) };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Be paid today to carry a fall in Bitcoin${helpButton("underwrite")}</h1>
    <p class="lede">Lock Bitcoin until a date and be paid now. Below your strike the desk takes Bitcoin from the contract as the price falls, all of it at your limit. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${sheetRow("Bitcoin locked", `<div class="ts-inline">${seg("uwAmount", AMOUNTS, w.amount, amountLabel, "Bitcoin locked")}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">All of it is at risk below the strike. Held by the contract, never by the desk.</p>`, "first")}
    ${sheetRow("Date", `<div class="ts-inline">${seg("uwDays", TENORS, w.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Starts losing", `<div class="ts-inline">${seg("uwStrike", UW_STRIKES, w.strike, (v) => `−${v}%`, "Strike below today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">The strike. At or above it, all your Bitcoin comes back.</p>`)}
    ${sheetRow("Loses everything at", `<div class="ts-inline">${seg("uwLimit", LIMITS, w.limit, limitLabel, "Limit below the strike")}<span class="term">${t ? price(t.floor) : "—"}</span></div><p class="ts-d">${stopsNote}</p>`)}
    ${sheetRow("Paid to you", `<span class="term">${premiumText(premium)} today</span><p class="ts-d">Yours whatever the price does next.</p>`, "dup")}
    ${sheetRow("Settled", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. Nothing beyond what you lock can be taken: no margin calls</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What you receive">
    <p class="label">Paid to you today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${rate && t ? `${usd(usdOf(pay, spot))} · ${pct(rate.term)} for ${rate.days} days · about ${pct(rate.year, 1)} a year` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${t ? `At or above <b class="mono">${price(t.strike)}</b>, all <b class="mono">${btcShort(t.collateral)}</b> comes back too.` : "&nbsp;"}</p>
    <div class="chart" data-chart="underwrite"></div>
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>Underwriting</span></p>
    ${buttons.desk}
    ${buttons.note}
  </aside>
</div>
${phoneBar(`Paid to you today: <b class="mono">${premiumText(premium)}</b> · strike ${t ? price(t.strike) : "—"}`, buttons)}`;
}

// ---------------------------------------------------------------------------
// Upside: the call spread term sheet
// ---------------------------------------------------------------------------

function upsideView(): string {
  const live = upsideLive();
  const u = state.upside;
  const t = live?.terms;
  const buttons = reviewButtons("upside", live);
  const spot = live?.spot ?? 0;
  const premium = live?.premium ?? null;
  const pay = premium ?? 0n;
  const share = t && premium !== null ? (Number(premium) / Number(t.collateral)) * 100 : null;
  const breakEven = t && premium !== null ? t.strike + ((t.floor - t.strike) * Number(premium)) / Number(t.collateral) : null;
  const outcomes = t
    ? ([
        [t.strike * 0.92, "Below the strike", "The cost is not returned"],
        [(t.strike + t.floor) / 2, "Midway", ""],
        [t.floor, "The cap", "The most it pays"],
        [t.floor * 1.2, "Above the cap", "Still the most it pays"],
      ] as Array<[number, string, string]>)
    : [];
  const scenarios = scenarioCard(
    "The contract pays",
    outcomes.map(([cents, label, sub]) => {
      const paid = t ? clientAt(t, cents) : 0n;
      return { cents, label, value: btcShort(paid), sub: paid > DUSTY ? usd(usdOf(paid, cents)) : sub };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Take part in a Bitcoin rise, for a known cost${helpButton("upside")}</h1>
    <p class="lede">Pay once today. If Bitcoin settles above your strike on the date, the contract pays you in Bitcoin, up to a cap. The most you can lose is what you pay. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${sheetRow("Bitcoin exposure", `<div class="ts-inline">${seg("upAmount", AMOUNTS, u.amount, amountLabel, "Bitcoin exposure")}<span class="ts-d">${t ? `${usd(usdOf(t.notional, spot))} today` : ""}</span></div><p class="ts-d">The rise you take part in is the rise on this much Bitcoin. You send only the premium.</p>`, "first")}
    ${sheetRow("Date", `<div class="ts-inline">${seg("upDays", TENORS, u.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Starts paying", `<div class="ts-inline">${seg("upStrike", UP_STRIKES, u.strike, (v) => (v === 0 ? "Today" : `+${v}%`), "Strike above today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">The strike. Nothing is paid at or below it.</p>`)}
    ${sheetRow("Stops growing", `<div class="ts-inline">${seg("upCap", UP_CAPS, u.cap, (v) => `+${v}%`, "Cap above the strike")}<span class="term">${t ? price(t.floor) : "—"}</span></div><p class="ts-d">The cap. Between the strike and the cap the payout grows in a straight line, in Bitcoin.</p>`)}
    ${sheetRow("Most you can receive", `<span class="term">${t ? btc(t.collateral) : "—"}</span><p class="ts-d">${t ? `${usd(usdOf(t.collateral, t.floor))} at ${price(t.floor)}, and worth more if Bitcoin settles higher. The desk locks it in the contract in the same transaction that takes your payment.` : ""}</p>`)}
    ${sheetRow("Paid", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Once and automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. A rise that fades before the date pays nothing</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What it costs">
    <p class="label">You pay once, today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${t && share !== null ? `${usd(usdOf(pay, spot))} · ${pct(share)} of the most it can pay · the most you can lose` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${t && breakEven !== null ? `You are ahead in Bitcoin if it settles above <b class="mono">${price(breakEven)}</b>.` : "&nbsp;"}</p>
    <div class="chart" data-chart="upside"></div>
    <p class="legend mono"><span><i class="l-prot"></i>Your result, after the cost</span><span><i class="l-unprot"></i>Not trading</span></p>
    ${buttons.desk}
    ${buttons.note}
  </aside>
</div>
${phoneBar(`You pay today: <b class="mono">${premiumText(premium)}</b>, the most you can lose`, buttons)}`;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

const PILL: Record<Status, [string, string]> = {
  sending: ["Waiting for your deposit", "line"],
  deposited: ["Desk filling", "plain"],
  missed: ["Not filled", "line"],
  lapsed: ["Price lapsed", "plain"],
  returned: ["Deposit returned", "plain"],
  active: ["Active", "on"],
  fixing: ["Awaiting fixing", "plain"],
  settled: ["Settled", "plain"],
  refunded: ["Refunded", "plain"],
  checking: ["Checking", "plain"],
};

function pill(s: Status): string {
  const [label, cls] = PILL[s];
  return `<span class="pill ${cls} mono">${label}</span>`;
}

function termsOf(p: Position): OptionTerms {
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

/** Bitcoin a bought position is about: its collateral for the limited put, sized back from the limit for the spreads. */
function notionalOf(p: Position): bigint {
  if (p.side === 0 || (p.kind !== 2 && p.kind !== 3)) return BigInt(p.collateral);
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

function title(p: Position): string {
  const t = termsOf(p);
  if (p.side === 0 && p.kind === 0) return `Certificate · ${btcShort(t.collateral)} capped at ${price(t.strike)}`;
  if (p.side === 0) return `Underwriting · ${btcShort(t.collateral)} below ${price(t.strike)}`;
  if (p.kind === 3) return `Upside · ${btcShort(t.notional)} from ${price(t.strike)} to ${price(t.floor)}`;
  return `Protection · ${btcShort(t.notional)} below ${price(t.strike)}`;
}

function sentence(p: Position): string {
  const t = termsOf(p);
  if (p.side === 0 && p.kind !== 0) {
    return `You locked <span class="term">${btc(t.collateral)}</span> to carry a fall below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`;
  }
  if (p.kind === 3) {
    return `You took part in a rise on <span class="term">${btc(t.notional)}</span> from <span class="term">${price(t.strike)}</span> up to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
  }
  return p.side === 0
    ? `You locked <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span> with a cap at <span class="term">${price(t.strike)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`
    : `You protected <span class="term">${btc(t.notional)}</span> below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
}

function positionsList(): string {
  const rows = state.positions.filter((p) => p.status !== "checking" && (!state.address || p.userAddress === state.address));
  const body = rows.length
    ? rows
        .map(
          (p) => `<a class="prow" href="#/positions/${p.rfqId}">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75">${p.side === 0 ? (p.kind === 0 ? NAV_ICON["#/"] : NAV_ICON["#/underwrite"]) : p.kind === 3 ? NAV_ICON["#/upside"] : NAV_ICON["#/protect"]}</svg></span>
  <span><b>${title(p)}</b><span class="sub">${dayTime(p.expiry)}</span></span>
  <span class="pr">${pill(p.status)}<small class="mono">${p.side === 0 ? `Paid ${btcShort(BigInt(p.premium))}` : `Cost ${btcShort(BigInt(p.premium))}`}</small></span>
</a>`,
        )
        .join("")
    : `<p class="empty">No positions yet. <a href="#/">Earn</a>, <a href="#/underwrite">underwrite</a>, <a href="#/protect">protect</a> or <a href="#/upside">take part in a rise</a> to open one.</p>`;
  const who = state.address
    ? `Your positions are held in Arkade contracts, not in this browser. Ones the desk announced for <span class="mono">${esc(shortAddress(state.address))}</span> come back on any device.`
    : `Your positions are held in Arkade contracts, not in this browser. <button type="button" class="textbtn" data-act="connect">Connect your wallet</button> to bring back ones opened elsewhere.`;
  return `
<p class="lede">${who}</p>
<section class="card pad list" aria-labelledby="ptitle">
  <h2 id="ptitle" class="h2">Your positions${helpButton("positions")}</h2>
  ${body}
</section>`;
}

function stepsHtml(labels: string[], reached: number, fixedIndex = -1): string {
  return `<ol class="steps mono">${labels
    .map((label, i) => {
      const cls = i < reached ? (i === fixedIndex ? "done fixed" : "done") : i === reached ? "now" : "";
      return `<li class="${cls}">${label}</li>`;
    })
    .join("")}</ol>`;
}

function txLink(txid: string): string {
  if (!txid) return "—";
  const short = `${txid.slice(0, 10)}…${txid.slice(-6)}`;
  return EXPLORER_TX_URL ? `<a href="${esc(EXPLORER_TX_URL + txid)}" target="_blank" rel="noopener">${short}</a>` : short;
}

function positionLine(p: Position): string {
  const t = now();
  const send = btc(BigInt(p.sendSats));
  switch (p.status) {
    case "sending":
      if (p.walletTxid) return "Your wallet sent the deposit. Waiting for it to arrive on Arkade.";
      return t < p.deadline
        ? `Send ${send} from your wallet within <span class="mono" data-until="${p.deadline}">${clock(p.deadline - t)}</span>. Until the desk fills it, the deposit stays yours.`
        : "Checking whether your deposit arrived in time.";
    case "deposited":
      return "Your deposit arrived. The desk is filling it now.";
    case "missed":
      return `The desk did not fill in time, so the ${send} you sent is still yours. Take it back to your wallet.`;
    case "lapsed":
      return t > p.deadline + LAPSE_WATCH_S
        ? "Nothing arrived at the deposit address, and the price has lapsed."
        : "Nothing has arrived at the deposit address, and the price has lapsed. This page keeps checking for a day in case a late deposit lands.";
    case "returned":
      return `Your ${send} went back to your wallet.`;
    case "active": {
      const extra = p.refundable ? " A second deposit is still on the deposit address: take it back below." : "";
      return p.side === 0
        ? `Your Bitcoin is locked until ${dayTime(p.expiry)}. The premium is in your wallet.${extra}`
        : `${p.kind === 3 ? "Upside" : "Protection"} is active until ${dayTime(p.expiry)}. The desk’s ${btc(BigInt(p.collateral))} is locked in the contract.${extra}`;
    }
    case "fixing": {
      const window = `${Math.round(p.voidAfter / 3600)} hours`;
      return t >= p.expiry + p.voidAfter
        ? `No settlement arrived within ${window} of the date. The contract can now refund both sides.`
        : `The date has passed. The vault settles as soon as the oracle’s fixing is published. If none arrives within ${window}, it can refund both sides in <span class="mono" data-until="${p.expiry + p.voidAfter}">${clock(p.expiry + p.voidAfter - t)}</span>.`;
    }
    case "settled":
      return `Settled at ${p.fixCents ? price(Number(p.fixCents)) : "the fixing"}. ${btc(BigInt(p.received || "0"))} was paid to your wallet.`;
    case "refunded":
      return `No fixing arrived, so the contract refunded both sides. ${btc(BigInt(p.received || "0"))} came back to your wallet.`;
    case "checking":
      return "Checking this position on Arkade.";
  }
}

function positionSheet(p: Position): string {
  const t = termsOf(p);
  const premium = BigInt(p.premium);
  const spot = state.spot ?? Number(p.spotCents || p.strike);
  const fix = p.fixCents ? Number(p.fixCents) : null;
  const reached: Record<Status, number> = { sending: 1, deposited: 2, missed: 1, lapsed: 1, returned: 1, active: 3, fixing: 4, settled: 5, refunded: 5, checking: 3 };
  const at = fix ?? spot;
  const paid = p.status === "settled" && p.received ? BigInt(p.received) : null;
  const fromVault = paid ?? clientAt(t, at);
  const end = p.side === 0 ? fromVault + premium : clientBitcoinAt(t, premium, at);
  const boxLabel = fix !== null
    ? p.side === 0 ? "You ended with" : "The contract paid"
    : p.side === 0 ? "If it settled at today’s price, you would end with" : "If it settled at today’s price, the contract would pay";
  const boxValue = p.side === 0 ? btc(end) : btc(fromVault);
  const boxSub = p.side === 0
    ? `${usd(usdOf(end, at))}, counting the ${btcShort(premium)} premium`
    : fromVault > 0n ? `${usd(usdOf(fromVault, at))} at ${price(at)}` : `Nothing at ${price(at)}, ${p.kind === 3 ? "below" : "above"} the strike`;
  const opened = RANK[p.status] >= RANK.active;
  const ledger = p.side === 0
    ? row("Bitcoin locked", btc(t.collateral)) + (p.kind === 0 ? row("Cap", price(t.strike)) : row("Strike", price(t.strike)) + row("Loses everything at", price(t.floor))) + row(opened ? "Paid to you" : "Premium", btc(premium)) + row("Date", dayTime(t.expiry))
    : row(p.kind === 3 ? "Bitcoin exposure" : "Bitcoin protected", btc(t.notional)) + row("Strike", price(t.strike)) + row(t.kind === 1 ? "Protection stops" : t.kind === 3 ? "Cap" : "Protection Limit", price(t.floor)) + row("Most you can receive", btc(t.collateral)) + row(opened ? "You paid" : "Premium", btc(premium)) + row("Date", dayTime(t.expiry));
  const nowS = now();
  const actions: string[] = [];
  if (p.status === "sending" && nowS < p.deadline && !p.walletTxid) actions.push(`<button type="button" class="btn wide" data-act="send" data-id="${p.rfqId}">Send ${btc(BigInt(p.sendSats))} from your wallet</button>`);
  if (p.refundable && p.intentAddress) actions.push(`<button type="button" class="btn wide" data-act="takeback" data-id="${p.rfqId}">Take it back</button>`);
  if (p.status === "fixing" && nowS >= p.expiry + p.voidAfter) actions.push(`<button type="button" class="btn quiet wide" data-act="voidrefund" data-id="${p.rfqId}">Refund both sides</button>`);
  if (p.status === "returned" || (p.status === "lapsed" && nowS > p.deadline + LAPSE_WATCH_S)) actions.push(`<button type="button" class="btn quiet wide" data-act="forget" data-id="${p.rfqId}">Remove from this list</button>`);
  const note = state.status[p.rfqId] ?? "";
  return `
<a class="scrim" href="#/positions" tabindex="-1" aria-hidden="true"></a>
<section class="sheet" role="dialog" aria-modal="true" aria-labelledby="psent">
  <a class="back" href="#/positions">${BACK}All positions</a>
  <h1 id="psent" class="said-big">${sentence(p)}</h1>
  <div class="split">
    <section class="card pad split-half">
      <div class="sheet-head">${pill(p.status)}<span class="mono fine">${p.desk ? `Desk ${esc(p.desk)}` : ""}</span></div>
      <p class="status">${positionLine(p)}</p>
      ${stepsHtml(["Price fixed", "Deposit sent", "Desk filled", "Date", "Settled"], reached[p.status], 4)}
      ${["active", "fixing", "settled"].includes(p.status) ? `<div class="ifnow"><p>${boxLabel}</p><p class="mono big2">${boxValue}</p><p class="sub">${boxSub}</p></div>` : ""}
      <div class="rows">${ledger}</div>
      ${actions.join("")}
      <p class="status note" role="status">${esc(note)}</p>
      <details class="more"><summary>Contract details</summary>
        <dl class="dl mono">
          <dt>Vault</dt><dd>${esc(p.vaultAddress)}</dd>
          ${p.intentAddress ? `<dt>Deposit to</dt><dd>${esc(p.intentAddress)}</dd>` : ""}
          <dt>Product</dt><dd>${["Covered call", "Limited inverse put", "Put spread", "Call spread"][p.kind]}, kind ${p.kind}, ${p.side === 0 ? "written by you" : "bought by you"}</dd>
          <dt>Desk key</dt><dd>${esc(p.deskPubkey)}</dd>
          <dt>Oracle key</dt><dd>${esc(p.oraclePubkey)}</dd>
          <dt>Deposit</dt><dd>${txLink(p.fundingTxid || p.walletTxid)}</dd>
          <dt>Fill</dt><dd>${txLink(p.fillTxid)}</dd>
          <dt>Settlement</dt><dd>${txLink(p.settleTxid)}</dd>
        </dl>
      </details>
    </section>
    <section class="card pad split-half">
      <h3 class="h3">${p.kind === 3 ? "Your result on the date" : "Dollar value on the date"}, by Bitcoin’s price</h3>
      <p class="sub">${p.side === 0 ? "What comes back and the premium, against simply holding." : p.kind === 3 ? "The payout less the cost, against not trading." : "Your Bitcoin and the payout, after the cost, against simply holding."} One fixing decides it.</p>
      <div class="chart" data-chart="sheet" data-id="${p.rfqId}"></div>
      <p class="legend mono"><span><i class="l-unprot"></i>${p.kind === 3 ? "Not trading" : "Holding only"}</span><span><i class="l-prot"></i>${p.side === 0 ? (p.kind === 0 ? "With the certificate" : "Underwriting") : p.kind === 3 ? "Your result" : "With protection"}</span>${fix !== null ? `<span><i class="l-fix"></i>Fixing</span>` : ""}</p>
    </section>
  </div>
</section>`;
}

// ---------------------------------------------------------------------------
// How it works
// ---------------------------------------------------------------------------

function howView(): string {
  return `
<section class="how-sec how-one" aria-labelledby="how-what">
  <h1 id="how-what" class="how-title">Bitcoin contracts settled on one signed price</h1>
  <p class="how-lede">Each position is a contract between you and a market-making desk on Arkade. The desk quotes a price from Deribit’s Bitcoin options, everything either side could owe is locked before the contract opens, and on the date the oracle’s signed BTC/USD price decides who receives what.</p>
  <div class="how-money" aria-label="What the contract fixes in advance">
    <div><p>Locked before it opens</p><p class="mono">Everything owed</p></div>
    <div><p>Measured on</p><p class="mono">One fixing</p></div>
    <div><p>Settled in</p><p class="mono">Bitcoin</p></div>
    <div><p>Margin calls</p><p class="mono">None</p></div>
  </div>
  <p class="how-note">The desk’s price includes a spread of ${DESK_SPREAD_BPS / 100}% of the option’s fair value. Nobody can owe more than is locked, so there are no margin calls and no liquidations.</p>
  <button type="button" class="how-next" data-act="how-next" data-v="how-products">The four contracts<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5.5l4 4 4-4"/></svg></button>
</section>
<section class="how-sec how-two how-products" id="how-products" aria-labelledby="how-products-title">
  <h2 id="how-products-title" class="how-title">Four contracts, two directions</h2>
  <p class="how-lede">With Earn and Underwrite you lock Bitcoin and the desk pays you today. With Protect and Upside you pay the desk today and it locks what it could owe you.</p>
  <div class="how-roles">
    <section class="card" id="how-earn"><h2>Earn</h2><p>For Bitcoin holders who would sell higher anyway. Lock Bitcoin until a date and the desk pays you a premium today. At or below the cap all your Bitcoin comes back; above it, you receive the cap’s dollar value in Bitcoin. Known in Switzerland as a Bitcoin Discount Certificate.</p></section>
    <section class="card" id="how-underwrite"><h2>Underwrite</h2><p>For holders who expect Bitcoin to hold a level. Lock Bitcoin and be paid more than Earn pays. Below your strike the desk takes Bitcoin from the contract as the price falls, all of it at the limit you choose, and never more than you locked.</p></section>
    <section class="card" id="how-protect"><h2>Protect</h2><p>For holders and treasuries that need a floor in dollars. Pay once today and keep your Bitcoin in your wallet. If the price settles below your strike, the contract pays you in Bitcoin, down to the Protection Limit you chose.</p></section>
    <section class="card" id="how-upside"><h2>Upside</h2><p>For clients who want part of a rise without buying Bitcoin now. Pay once today. If the price settles above your strike, the contract pays you in Bitcoin, up to the cap you chose. The most you can lose is what you paid.</p></section>
  </div>
  <button type="button" class="how-next" data-act="how-next" data-v="how-settles">How it settles<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5.5l4 4 4-4"/></svg></button>
</section>
<section class="how-sec how-two" id="how-settles" aria-labelledby="how-settle-title">
  <h2 id="how-settle-title" class="how-title">How it settles</h2>
  <ol class="how-steps">
    <li><div class="pic" aria-hidden="true"><span class="tag">You</span><span class="arr">⇄</span><span class="tag">Desk</span></div><strong>The desk quotes, the page checks</strong><p>Your terms go to the desk as an encrypted request. Before showing a price, this page rebuilds both contracts from its own copy of the terms and drops any quote whose addresses, oracle or keys differ.</p></li>
    <li><div class="pic" aria-hidden="true"><span class="tag">Your deposit</span><span class="arr">+</span><span class="tag">Desk</span><span class="arr">→</span><span class="tag k">Vault</span></div><strong>One transaction opens it</strong><p>You send to a deposit contract that stays yours. The desk fills it in one transaction: for Earn and Underwrite it pays your premium and your Bitcoin enters the vault; for Protect and Upside it takes your premium and locks the most you can receive.</p></li>
    <li><div class="pic" aria-hidden="true"><span class="tag f">Oracle fixing</span><span class="arr">→</span><span class="outs"><span class="tag">You</span><span class="tag">Desk</span></span></div><strong>The fixing settles it</strong><p>At 08:00 UTC on the date, DIA’s signed BTC/USD price, countersigned by the oracle, goes into the vault. The vault checks both signatures and pays each side by the formula it was opened with. Anyone can submit it.</p></li>
  </ol>
  <div class="how-facts">
    <section><h3>If the desk doesn’t fill in time</h3><p>A firm price holds for 60 seconds. If the desk has not filled your deposit by then, it is still yours: take it back from Positions, or let Arkade’s executor return it automatically.</p></section>
    <section><h3>If no fixing arrives</h3><p>If the vault has not settled 24 hours after the date, anyone can refund it: Earn and Underwrite return your Bitcoin less the premium you already received, and Protect and Upside return your premium.</p></section>
    <section><h3>For market makers</h3><p>Any desk can quote by running Sovereign’s open-source desk with its own key and Bitcoin. A page lists only the desks its operator pins, and every fill is announced in the clear so independent settlers can finish it.</p></section>
  </div>
  <p class="how-note">Offered only to professional clients within Sovereign’s Swiss perimeter. Arkade provides the settlement infrastructure only and never acts as issuer, counterparty or custodian.</p>
</section>`;
}

// ---------------------------------------------------------------------------
// Review drawer: firm price, then the wallet
// ---------------------------------------------------------------------------

function reviewHtml(r: Review): string {
  const t = r.terms;
  const earn = r.product === "earn";
  const uw = r.product === "underwrite";
  const writes = earn || uw;
  const up = r.product === "upside";
  const q = r.quote;
  const premium = q ? BigInt(q.premium) : r.indicative;
  const pay = premium ?? 0n;
  const firm = q !== null && q.validUntil > now() && q.deadline > now();
  const said = uw
    ? `Lock <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span> to carry a fall below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, and be paid today.`
    : up
    ? `Take part in a rise on <span class="term">${btc(t.notional)}</span> from <span class="term">${price(t.strike)}</span> up to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`
    : earn
    ? `Lock <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span> with a cap at <span class="term">${price(t.strike)}</span>, and be paid today.`
    : `Protect <span class="term">${btc(t.notional)}</span> below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
  const ledger = uw
    ? [
        row("You send now", `${btc(t.collateral)} to the contract`),
        row("Strike", price(t.strike)),
        row("Loses everything at", price(t.floor)),
        row("Date", dayTime(t.expiry)),
        row("At or above the strike", `${btc(t.collateral)} comes back`),
        row(`At or below ${price(t.floor)}`, "Nothing comes back"),
        row("Paid to you today", premium === null ? "—" : btc(premium), "tot"),
        row("Margin calls", "None"),
      ].join("")
    : earn
    ? [
        row("You send now", `${btc(t.collateral)} to the contract`),
        row("Cap", price(t.strike)),
        row("Date", dayTime(t.expiry)),
        row("At or below the cap", `${btc(t.collateral)} comes back`),
        row("Above the cap", `${btc(t.collateral)} × ${price(t.strike)} ÷ the fixing`),
        row("Paid to you today", premium === null ? "—" : btc(premium), "tot"),
        row("Settlement", "Automatic, after the fixing"),
      ].join("")
    : up
    ? [
        row("Bitcoin exposure", btc(t.notional)),
        row("Strike", price(t.strike)),
        row("Cap", price(t.floor)),
        row("Most you can receive", `${btc(t.collateral)}, locked by the desk`),
        row("Date", dayTime(t.expiry)),
        row("You pay now", premium === null ? "—" : btc(premium), "tot"),
        row("Most you can lose", premium === null ? "—" : btc(premium)),
      ].join("")
    : [
        row("Bitcoin protected", `${btc(t.notional)}, stays in your wallet`),
        row("Strike", price(t.strike)),
        row(t.kind === 1 ? "Protection stops" : "Protection Limit", price(t.floor)),
        row("Most you can receive", `${btc(t.collateral)}, locked by the desk`),
        row("Date", dayTime(t.expiry)),
        row("You pay now", premium === null ? "—" : btc(premium), "tot"),
        row("Margin required", "None"),
      ].join("");
  const risk = uw
    ? `Your ${btcShort(t.collateral)} is locked until the fixing and cannot be withdrawn early, and all of it is at risk. Below ${price(t.strike)} the desk takes Bitcoin from the contract as the price falls${t.kind === 1 ? ", so your position loses dollars twice as fast as simply holding Bitcoin" : ", in a straight line"}; at or below ${price(t.floor)} nothing comes back. A fall that recovers by the date costs nothing. The premium is yours once the contract settles; if no fixing ever arrives, the refund returns your original ${btcShort(t.collateral)} instead.`
    : up
    ? `Settlement follows the oracle’s price at 08:00 UTC on the date, not the price on any other day, so a rise that fades by then pays nothing and the premium is lost. Between the strike and the cap the payout grows in a straight line, in Bitcoin; above ${price(t.floor)} it stays at ${btc(t.collateral)}.`
    : earn
    ? `Your ${btcShort(t.collateral)} is locked until the fixing and cannot be sold or withdrawn early, so a fall in Bitcoin’s price before then is yours in full, as it would be holding. If Bitcoin settles above ${price(t.strike)}, you receive the cap’s dollar value in Bitcoin, which is less Bitcoin than you locked; the further above, the less. The premium is yours once the contract settles; if no fixing ever arrives, the refund returns your original ${btcShort(t.collateral)} instead.`
    : `Settlement follows the oracle’s price at 08:00 UTC on the date, not the price on any other day, so a fall that recovers by then pays nothing. ${t.kind === 1 ? "Between the strike and half of it, the payout matches the dollar fall on the Bitcoin protected." : "Between the strike and the Protection Limit the payout grows in a straight line, in Bitcoin."} Below ${price(t.floor)} nothing further is paid. The premium is not returned.`;
  const ack = uw
    ? `I understand I can lose all ${btcShort(t.collateral)} if Bitcoin settles at or below ${price(t.floor)} on ${day(t.expiry)}, and that below ${price(t.strike)} I lose Bitcoin as the price falls.`
    : up
    ? `I understand this pays only if Bitcoin settles above ${price(t.strike)} on the date’s fixing, that the payout stops growing at ${price(t.floor)}, and that I can lose the whole premium.`
    : earn
    ? `I understand my ${btcShort(t.collateral)} is locked until ${day(t.expiry)} with its full exposure to a fall in price, and that above ${price(t.strike)} I receive the cap’s dollar value in Bitcoin instead of all of it.`
    : `I understand protection pays nothing at or above ${price(t.strike)} on the date’s fixing, that the payout stops growing at ${price(t.floor)} and leaves me exposed to any further fall, and that the premium is not returned.`;
  let price_line = "";
  if (!rfqReady()) price_line = "No desk is pinned for this page, so it shows indicative prices only.";
  else if (r.quoting) price_line = "Asking the desk for a firm price…";
  else if (firm && q) {
    const paid = writes ? "paid to you" : "you pay";
    price_line = `Firm from ${esc(q.desk)}: <b class="mono">${btc(BigInt(q.premium))}</b> ${paid} · holds for <span class="mono" data-until="${Math.min(q.validUntil, q.deadline)}">${clock(Math.min(q.validUntil, q.deadline) - now())}</span>`;
    const moved = r.indicative !== null && r.indicative > 0n ? Number(BigInt(q.premium) - r.indicative) / Number(r.indicative) : 0;
    const worse = writes ? moved < -0.2 : moved > 0.2;
    if (worse) price_line += `<span class="warn-note">This is ${Math.round(Math.abs(moved) * 100)}% ${writes ? "below" : "above"} the indicative price. Check it before you send.</span>`;
    if (state.pubkey && q.userPubkey !== state.pubkey) {
      price_line += `<span class="warn-note">Your wallet’s signing key does not produce this address, so recovery on Bitcoin without Arkade is not bound to your key for this position.</span>`;
    }
  }
  else if (r.note) price_line = esc(r.note);
  else if (q) price_line = "That price lapsed. Ask again for a new one.";
  else price_line = r.agreed ? "" : "Tick the box to ask the desk for a firm price.";
  let button = "";
  if (!rfqReady()) button = `<button type="button" class="btn grow" disabled>Firm prices unavailable</button>`;
  else if (!state.address) button = `<button type="button" class="btn grow" data-act="connect">Connect wallet</button>`;
  else if (firm && q && r.agreed) button = `<button type="button" class="btn grow" data-act="place">Send ${btc(BigInt(q.sendSats))} from your wallet</button>`;
  else if (r.agreed && !r.quoting && rfqReady()) button = `<button type="button" class="btn grow" data-act="ask">Ask for a firm price</button>`;
  else button = `<button type="button" class="btn grow" disabled>${writes ? "Confirm and lock" : "Confirm and pay"}</button>`;
  const delta = q && r.indicative !== null ? ` · indicative was ${btc(r.indicative)}` : "";
  return `
<div class="scrim" data-act="close"></div>
<aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="said">
  <button type="button" class="back" data-act="close">${BACK}Change</button>
  <div class="scroll">
    <p id="said" class="said">${said}</p>
    <h2 class="h2">${writes ? "Paid to you today" : "You pay today"} <span class="mono accent">${premium === null ? "—" : btc(premium)}</span></h2>
    <p class="sub">${premium === null ? "The desk prices it when you ask." : `${usd(usdOf(pay, r.spotCents))} at ${price(r.spotCents)}. ${q ? "Firm price" : "Indicative until the desk confirms"}${delta}.`}</p>
    <div class="rows">${ledger}</div>
    <p class="riskbox">${risk}</p>
  </div>
  <div class="stick">
    <label class="check"><input type="checkbox" data-act="agree"${r.agreed ? " checked" : ""}><span>${ack}</span></label>
    <div class="foot">${button}</div>
    <p class="firm-line" role="status">${price_line}</p>
  </div>
</aside>`;
}

function connectHtml(): string {
  const current = state.address
    ? `<p class="sub">Connected: <span class="mono">${esc(shortAddress(state.address))}</span>. <button type="button" class="textbtn" data-act="disconnect">Disconnect</button></p>`
    : "";
  return `
<div class="scrim" data-act="close"></div>
<aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="ctitle">
  <button type="button" class="back" data-act="close">${BACK}Back</button>
  <div class="scroll">
    <h2 id="ctitle" class="h2">Connect your Arkade wallet</h2>
    <p class="sub">Premiums, payouts and returned deposits go to this wallet. Nothing is shared until you agree there.</p>
    ${current}
    <button type="button" class="btn wide" data-act="wallet-connect">Open Arkade wallet</button>
    <label class="paste">Or paste your Arkade address
      <span class="field"><input class="mono" autocomplete="off" spellcheck="false" placeholder="${ACTIVE_PROFILE.hrp}1…" value="${esc(state.pasted)}" data-input="pasted"></span>
    </label>
    <p class="fine">A pasted address receives payouts and settles automatically. Recovery on Bitcoin without Arkade needs the wallet connected.</p>
    <p class="error" role="status">${esc(state.connectError)}</p>
    <button type="button" class="btn quiet sm" data-act="paste">Use this address</button>
    <p class="fine">No wallet yet? <a href="${esc(WALLET_URL)}" target="_blank" rel="noopener">Get one at ${esc(WALLET_URL.replace(/^https:\/\//, ""))}</a></p>
  </div>
</aside>`;
}

function renderOverlay(): void {
  overlay.innerHTML = state.connect ? connectHtml() : state.review ? reviewHtml(state.review) : "";
  const id = route().id;
  document.body.classList.toggle("locked", state.review !== null || state.connect || Boolean(route().name === "positions" && id && find(id)));
}

function openReview(product: Product): void {
  const live = liveFor(product);
  if (!live || unquotable(live)) return;
  state.review = { product, terms: live.terms, indicative: live.premium, spotCents: live.spot, agreed: false, quoting: false, quote: null, note: "" };
  state.connect = false;
  renderOverlay();
  overlay.querySelector<HTMLElement>(".back")?.focus();
}

/** Back from the connect drawer to the review it was opened from, or close the review. */
function closeOverlay(): void {
  if (state.connect) {
    state.connect = false;
    state.connectError = "";
  } else {
    quoteGen++;
    state.review = null;
  }
  renderOverlay();
}

async function askQuote(): Promise<void> {
  const r = state.review;
  if (!r || !r.agreed || r.quoting || !state.address || !rfqReady()) return;
  const gen = ++quoteGen;
  r.quoting = true;
  r.quote = null;
  r.note = "";
  renderOverlay();
  try {
    const got = await requestQuotes({ terms: r.terms, userAddress: state.address, userPubkey: state.pubkey || undefined });
    if (gen !== quoteGen) return;
    r.quote = got.quotes[0] ?? null;
    r.note = got.note;
  } catch (err) {
    if (gen !== quoteGen) return;
    r.note = explainError("quote", err);
  }
  r.quoting = false;
  renderOverlay();
}

/** Synchronous from the click to window.open, so the wallet popup is not blocked. */
function place(): void {
  const r = state.review;
  const q = r?.quote;
  if (!r || !q || q.validUntil <= now() || q.deadline <= now()) return;
  let p = find(q.rfqId);
  if (!p) {
    p = fromQuote(q, r.spotCents, paymentUri(q.intentAddress, BigInt(q.sendSats)), r.terms.notional);
    state.positions.unshift(p);
    persist();
  }
  const placed = p;
  quoteGen++;
  state.review = null;
  renderOverlay();
  location.hash = `#/positions/${placed.rfqId}`;
  startWatch(true);
  void registerExecutorDelegations(placed);
  openWallet(placed);
}

// ---------------------------------------------------------------------------
// Wallet: connect and send, through the Arkade wallet's app links
// ---------------------------------------------------------------------------

const WALLET_ASK = "sovereign-wallet-ask";
let walletWindow: Window | null = null;

/**
 * What this page asked the wallet for, kept for ten minutes. localStorage, not
 * sessionStorage, so a return that lands in a fresh tab (a mobile browser, or a
 * wallet that severs the opener) can still match it.
 */
function remember(value: string): boolean {
  try {
    localStorage.setItem(WALLET_ASK, JSON.stringify({ value, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

function recall(): string {
  try {
    const raw = localStorage.getItem(WALLET_ASK);
    localStorage.removeItem(WALLET_ASK);
    const ask = raw ? (JSON.parse(raw) as { value?: unknown; at?: unknown }) : null;
    if (!ask || typeof ask.value !== "string" || typeof ask.at !== "number") return "";
    return Date.now() - ask.at < 10 * 60_000 ? ask.value : "";
  } catch {
    return "";
  }
}

function openWallet(p?: Position): void {
  const params: Record<string, string> = p ? { flow: "send", position: p.rfqId } : { flow: "connect" };
  const back = pageCallback(location.href, { ...params, popup: "1" });
  if (!callbackAllowed(back)) {
    say(p, "The wallet only returns to an https page, or to localhost.");
    return;
  }
  const request = p ? p.uri || paymentUri(p.intentAddress, BigInt(p.sendSats)) : undefined;
  const url = walletAppUrl(WALLET_URL, p ? "send" : "connect", back, request);
  if (!remember(p ? p.rfqId : "connect")) {
    say(p, "This browser is not keeping the wallet’s return. Try again in a moment.");
    return;
  }
  try {
    walletWindow?.close();
  } catch {
    // Already closed.
  }
  // No `noopener`: the callback window posts its result back to this page.
  walletWindow = window.open(url, "_blank");
  if (!walletWindow) {
    // A blocked popup: go to the wallet in this window, and it returns here.
    location.assign(walletAppUrl(WALLET_URL, p ? "send" : "connect", pageCallback(location.href, params), request));
  }
}

function say(p: Position | undefined, text: string): void {
  if (p) {
    state.status[p.rfqId] = text;
    render();
  } else if (state.connect) {
    state.connectError = text;
    renderOverlay();
  } else {
    state.notice = text;
    render();
  }
}

function applyHandoff(handoff: WalletHandoff, pending: string): void {
  if (!pending) return;
  if (handoff.kind === "connect" && pending === "connect") {
    try {
      setAddress(saveAddress(handoff.address, handoff.pubkey), handoff.pubkey);
      state.connect = false;
      state.connectError = "";
      if (state.review) void askQuote();
      render();
    } catch (err) {
      say(undefined, err instanceof Error ? err.message : "That address was not saved.");
    }
    return;
  }
  if (handoff.kind === "connect-error" && pending === "connect") {
    say(undefined, "Your wallet didn’t connect. Try again in a moment.");
    return;
  }
  if (handoff.kind === "send-error" && handoff.positionId === pending) {
    say(find(pending), "Your wallet didn’t send the Bitcoin. Try again while the price holds.");
    return;
  }
  if (handoff.kind === "sent" && handoff.positionId === pending) {
    const p = find(pending);
    if (p && handoff.txid) {
      p.walletTxid = handoff.txid;
      persist();
    }
    if (p) void registerExecutorDelegations(p);
    startWatch(true);
    render();
  }
}

window.addEventListener("message", (event) => {
  const target = walletMessageTarget(location.origin);
  if (!target || event.origin !== target || !walletWindow || event.source !== walletWindow) return;
  const handoff = readWalletHandoffMessage(event.data);
  if (handoff) applyHandoff(handoff, recall());
});

/** A wallet return, in the popup this page opened or in this window. True when this window is the popup. */
function consumeHandoff(): boolean {
  let opener: Window | null = null;
  try {
    opener = window.opener && window.opener !== window ? (window.opener as Window) : null;
  } catch {
    opener = null;
  }
  const message = popupHandoffMessage(location.search, opener !== null);
  if (opener && message) {
    const target = walletMessageTarget(location.origin);
    history.replaceState(null, "", stripWalletParams(location.href));
    if (target) {
      try {
        opener.postMessage(message, target);
      } catch {
        // The opener is gone.
      }
    }
    window.close();
    return true;
  }
  const handoff = readWalletHandoff(location.search);
  if (handoff.kind !== "none") {
    history.replaceState(null, "", stripWalletParams(location.href));
    applyHandoff(handoff, recall());
  }
  return false;
}

let recovery: { close(): void } | null = null;

function setAddress(address: string, pubkey: string): void {
  state.address = address;
  state.pubkey = pubkey;
  state.balance = null;
  recovery?.close();
  recovery = null;
  if (!address) return;
  void refreshBalance();
  try {
    const script = pkScriptOf(address);
    recovery = watchMyPositions(script, (a) => recover(a, { address, pubkey, pkScript: script }));
  } catch {
    recovery = null;
  }
}

function recover(a: OptionPosition, user: { address: string; pubkey: string; pkScript: string }): void {
  const known = find(a.rfq_id);
  if (known) {
    if (!known.fillTxid) {
      known.fillTxid = a.fill_txid;
      persist();
    }
    return;
  }
  state.positions.push(fromAnnouncement(a, user));
  state.positions.sort((x, y) => y.expiry - x.expiry);
  persist();
  startWatch(true);
}

async function refreshBalance(): Promise<void> {
  const address = state.address;
  if (!address) return;
  try {
    const sats = await addressBalance(address);
    if (state.address !== address) return;
    state.balance = sats;
    const el = document.querySelector(".wallet");
    if (el) el.outerHTML = walletHtml();
  } catch {
    // Keep the last balance.
  }
}

// ---------------------------------------------------------------------------
// Following positions on Arkade
// ---------------------------------------------------------------------------

const rowsById = new Map<WatchRow, string>();
const checkMisses = new Map<string, number>();
let watchAbort: AbortController | null = null;
let watchKey = "";
const reboarding = new Set<string>();

function watchRow(p: Position): WatchRow {
  return {
    side: p.side,
    intentAddress: p.intentAddress,
    vaultAddress: p.vaultAddress,
    userPkScript: p.userPkScript,
    writerPkScript: p.writerPkScript,
    holderPkScript: p.holderPkScript,
    collateral: BigInt(p.collateral),
    premium: BigInt(p.premium),
    deadline: p.deadline,
    register: p.intentAddress ? () => registerIntent(p) : undefined,
  };
}

function apply(p: Position, u: ChainUpdate): void {
  if (p.status === "checking" && !p.intentAddress && u.vault === "none") {
    // An announcement with no vault behind it is not a position, but the indexer
    // can trail the announcement by a few seconds: drop it only after three reads.
    const misses = (checkMisses.get(p.rfqId) ?? 0) + 1;
    checkMisses.set(p.rfqId, misses);
    if (misses < 3) return;
    state.positions = state.positions.filter((x) => x !== p);
    persist();
    render();
    return;
  }
  const status = nextStatus(p, u, now());
  // A read can lag what this page already saw; a position never moves back.
  if (RANK[status] < RANK[p.status]) return;
  if (status === "lapsed" && p.status !== "sending") return;
  const before = JSON.stringify([p.status, p.refundable, p.fundingTxid, p.fillTxid, p.settleTxid, p.received, p.fixCents]);
  p.status = status;
  p.refundable = u.refundable;
  p.fundingTxid = u.fundingTxid || p.fundingTxid;
  p.fillTxid = u.closeTxid || p.fillTxid;
  p.settleTxid = u.settleTxid || p.settleTxid;
  p.received = u.received || p.received;
  p.fixCents = u.fixCents || p.fixCents;
  p.unrolled = u.unrolled;
  if (u.unrolled && !reboarding.has(p.rfqId)) {
    reboarding.add(p.rfqId);
    void reboardVault(p).catch(() => reboarding.delete(p.rfqId));
  }
  if (JSON.stringify([p.status, p.refundable, p.fundingTxid, p.fillTxid, p.settleTxid, p.received, p.fixCents]) !== before) {
    persist();
    render();
  }
}

function onUpdate(row: WatchRow, update: ChainUpdate): void {
  const id = rowsById.get(row);
  const p = id ? find(id) : undefined;
  if (p) apply(p, update);
}

function openRows(): Position[] {
  const t = now();
  return state.positions.filter((p) => {
    if (TERMINAL.includes(p.status) && !(p.refundable && p.intentAddress)) return false;
    if (p.status === "lapsed" && t > p.deadline + LAPSE_WATCH_S) return false;
    return Boolean(p.vaultAddress && p.userPkScript);
  });
}

function startWatch(force = false): void {
  const rows = openRows();
  const key = rows.map((p) => p.rfqId).sort().join("|");
  if (key === watchKey && !force) return;
  watchAbort?.abort();
  watchKey = key;
  rowsById.clear();
  if (!rows.length) return;
  const ctrl = new AbortController();
  watchAbort = ctrl;
  const watched = rows.map((p) => {
    const row = watchRow(p);
    rowsById.set(row, p.rfqId);
    return row;
  });
  void watchRows(watched, onUpdate, ctrl.signal).catch(() => {
    if (!ctrl.signal.aborted) watchKey = "";
  });
}

let pollAt = 0;
function poll(): void {
  // Events cover deposits and fills; settlements are read on a slower beat.
  if (Date.now() - pollAt < 15_000 || document.visibilityState !== "visible") return;
  pollAt = Date.now();
  const open = openRows();
  const byRow = new Map(open.map((p) => [watchRow(p), p] as const));
  if (byRow.size) {
    void refreshRows([...byRow.keys()], (row, update) => {
      const p = byRow.get(row);
      if (p && state.positions.includes(p)) apply(p, update);
    });
  }
  void refreshBalance();
}

async function takeBack(p: Position, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Checking";
  try {
    const before = await readPosition(watchRow(p));
    if (!before.refundable) {
      apply(p, before);
      state.status[p.rfqId] = ["active", "fixing"].includes(p.status) ? "The desk filled it after all, so the position is active." : "There’s nothing to take back yet. Checking again in a moment.";
      render();
      return;
    }
    button.textContent = "Taking it back";
    await cancelIntent(p);
    apply(p, await readPosition(watchRow(p)));
    state.status[p.rfqId] = "";
  } catch (err) {
    state.status[p.rfqId] = explainError("cancel", err);
  }
  render();
}

/** Remove a row only after one more read finds nothing unreturned on its deposit address. */
async function forget(p: Position, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  try {
    if (p.intentAddress) {
      const latest = await readPosition(watchRow(p));
      if (shouldKeepBeforeForget(p.status, latest)) {
        apply(p, latest);
        state.status[p.rfqId] = latest.phase === "refunded" && !latest.refundable
          ? "A late deposit arrived and was already returned to your wallet."
          : "A deposit is on this position after all, so it stays.";
        render();
        return;
      }
    }
  } catch {
    state.status[p.rfqId] = "Could not check the deposit address. Try again in a moment.";
    render();
    return;
  }
  state.positions = state.positions.filter((x) => x !== p);
  persist();
  location.hash = "#/positions";
}

async function voidRefund(p: Position, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Refunding";
  try {
    const out = await refundVault(p);
    state.status[p.rfqId] = out.result === "waiting" ? "Too early to refund. Try again after the void window." : "";
    apply(p, await readPosition(watchRow(p)));
  } catch (err) {
    state.status[p.rfqId] = explainError("refund", err);
  }
  render();
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

async function refreshFeeds(): Promise<void> {
  const [spot, points] = await Promise.allSettled([btcUsdCents(AbortSignal.timeout(8_000)), fetchSurface()]);
  let changed = false;
  if (spot.status === "fulfilled" && spot.value) {
    const cents = Number(spot.value);
    if (state.spot === null || Math.abs(cents - state.spot) / state.spot > 0.0005) {
      state.spot = cents;
      changed = true;
    }
  }
  if (points.status === "fulfilled") {
    if (!state.points) changed = true;
    state.points = points.value;
  }
  const note = state.spot === null ? "Bitcoin’s price is unavailable right now" : state.points ? "" : "Deribit’s option prices are unavailable right now";
  if (note !== state.feedNote) changed = true;
  state.feedNote = note;
  const r = route();
  if (changed && r.name !== "how" && (r.name !== "positions" || r.id)) render();
}

// ---------------------------------------------------------------------------
// Render and events
// ---------------------------------------------------------------------------

/** Charts are drawn at their real size: beside the term sheet the card grows
 *  until it ends level with the sheet or the bottom of the screen. */
function chartHeight(host: HTMLElement, W: number): number {
  const vh = window.innerHeight;
  if (host.dataset.chart === "sheet") return Math.round(Math.max(190, Math.min(W * 0.58, vh * 0.38, 300)));
  const card = host.closest<HTMLElement>(".fit");
  if (card && matchMedia("(min-width: 1101px)").matches) {
    const rest = card.offsetHeight - host.offsetHeight;
    const bar = document.querySelector<HTMLElement>(".bar")?.offsetHeight ?? 70;
    const main = card.parentElement?.querySelector<HTMLElement>(".split-main");
    const level = main ? main.offsetHeight - rest : 260;
    const onScreen = vh - bar - 24 - rest;
    // Level with the term sheet and its scenarios, never past the screen, never a sliver.
    return Math.round(Math.max(vh < 760 ? 90 : 120, Math.min(level, onScreen, W * 0.9)));
  }
  if (W < 520) return Math.round(Math.max(150, Math.min(W * 0.55, vh * 0.28)));
  return Math.round(Math.max(170, Math.min(W * 0.36, vh * 0.3, 260)));
}

/**
 * On desktop the term sheets must fit the screen. After layout, if the page
 * still runs past the bottom, secondary lines give way one step at a time:
 * first the row that repeats the premium and the first row's description,
 * then the dollar values under the scenarios and the chart's legend.
 */
function fitTermSheet(): void {
  const main = document.getElementById("main");
  if (!main || !document.querySelector(".ts-col") || !matchMedia("(min-width: 1101px)").matches) return;
  main.classList.remove("tight-1", "tight-2");
  drawChartsOnce();
  for (const level of ["tight-1", "tight-2"]) {
    if (document.documentElement.scrollHeight <= window.innerHeight) return;
    main.classList.add(level);
    drawChartsOnce();
  }
}

function drawCharts(): void {
  if (document.querySelector(".ts-col") && matchMedia("(min-width: 1101px)").matches) fitTermSheet();
  else drawChartsOnce();
}

function drawChartsOnce(): void {
  for (const host of document.querySelectorAll<HTMLElement>(".chart[data-chart]")) {
    host.innerHTML = "";
    const W = Math.max(260, Math.floor(host.clientWidth));
    const H = chartHeight(host, W);
    const kind = host.dataset.chart;
    if (kind === "earn" || kind === "underwrite" || kind === "protect" || kind === "upside") {
      const live = liveFor(kind);
      if (live) host.innerHTML = valueChart(live.terms, live.premium ?? 0n, { width: W, height: H, spotCents: live.spot });
    } else if (kind === "sheet") {
      const p = host.dataset.id ? find(host.dataset.id) : undefined;
      if (!p) continue;
      const spot = state.spot ?? Number(p.spotCents || p.strike);
      host.innerHTML = valueChart(termsOf(p), BigInt(p.premium), { width: W, height: H, spotCents: spot, fixCents: p.fixCents ? Number(p.fixCents) : undefined });
    }
  }
}

function render(): void {
  const r = route();
  let content = "";
  if (r.name === "earn") content = earnView();
  else if (r.name === "underwrite") content = underwriteView();
  else if (r.name === "protect") content = protectView();
  else if (r.name === "upside") content = upsideView();
  else if (r.name === "how") content = howView();
  else {
    content = positionsList();
    const p = r.id ? find(r.id) : undefined;
    if (p) content += positionSheet(p);
  }
  app.innerHTML = shell(r, content);
  renderOverlay();
  drawCharts();
}

let resizeFrame = 0;
window.addEventListener("resize", () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(drawCharts);
});
void document.fonts?.ready.then(drawCharts);

function toggleTheme(): void {
  const root = document.documentElement;
  const current = root.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const next = current === "dark" ? "light" : "dark";
  root.dataset.theme = next;
  try {
    localStorage.setItem("sovereign-theme", next);
  } catch {
    // Not persisted.
  }
}

function closeHelp(except?: Element | null): void {
  document.querySelectorAll<HTMLElement>(".help-pop:not([hidden])").forEach((pop) => {
    if (except && pop.parentElement === except) return;
    pop.hidden = true;
    pop.parentElement?.querySelector(".help")?.setAttribute("aria-expanded", "false");
  });
}

document.addEventListener("click", (event) => {
  const inside = (event.target as Element | null)?.closest(".help-wrap") ?? null;
  closeHelp(inside);
  const el = (event.target as Element | null)?.closest<HTMLElement>("[data-act]");
  if (!el) return;
  const v = el.dataset.v ?? "";
  const id = el.dataset.id ?? "";
  switch (el.dataset.act) {
    case "theme":
      toggleTheme();
      return;
    case "connect":
      state.connect = true;
      renderOverlay();
      return;
    case "wallet-connect":
      openWallet();
      return;
    case "paste":
      try {
        setAddress(saveAddress(state.pasted), "");
        state.pasted = "";
        state.connect = false;
        state.connectError = "";
        render();
        if (state.review?.agreed) void askQuote();
      } catch (err) {
        state.connectError = err instanceof Error ? err.message : "That address was not saved.";
        renderOverlay();
      }
      return;
    case "disconnect":
      clearAddress();
      setAddress("", "");
      state.connect = false;
      render();
      return;
    case "dismiss":
      state.notice = "";
      render();
      return;
    case "help": {
      const pop = el.parentElement?.querySelector<HTMLElement>(".help-pop");
      if (!pop) return;
      pop.hidden = !pop.hidden;
      el.setAttribute("aria-expanded", String(!pop.hidden));
      return;
    }
    case "how-next":
      document.getElementById(v || "how-settles")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      return;
    case "earnAmount":
      state.earn.amount = BigInt(v);
      break;
    case "earnDays":
      state.earn.days = Number(v);
      break;
    case "earnCap":
      state.earn.cap = Number(v);
      break;
    case "uwAmount":
      state.underwrite.amount = BigInt(v);
      break;
    case "uwDays":
      state.underwrite.days = Number(v);
      break;
    case "uwStrike":
      state.underwrite.strike = Number(v);
      break;
    case "uwLimit":
      state.underwrite.limit = Number(v);
      break;
    case "protAmount":
      state.protect.amount = BigInt(v);
      break;
    case "protDays":
      state.protect.days = Number(v);
      break;
    case "protStrike":
      state.protect.strike = Number(v);
      break;
    case "protLimit":
      state.protect.limit = Number(v);
      break;
    case "upAmount":
      state.upside.amount = BigInt(v);
      break;
    case "upDays":
      state.upside.days = Number(v);
      break;
    case "upStrike":
      state.upside.strike = Number(v);
      break;
    case "upCap":
      state.upside.cap = Number(v);
      break;
    case "review":
      openReview(v === "underwrite" || v === "protect" || v === "upside" ? v : "earn");
      return;
    case "close":
      closeOverlay();
      return;
    case "agree":
      if (state.review) {
        state.review.agreed = (el as HTMLInputElement).checked;
        if (!state.review.agreed) {
          quoteGen++;
          state.review.quoting = false;
        }
        renderOverlay();
        overlay.querySelector<HTMLInputElement>('[data-act="agree"]')?.focus();
        if (state.review.agreed) void askQuote();
      }
      return;
    case "ask":
      void askQuote();
      return;
    case "place":
      place();
      return;
    case "send": {
      const p = find(id);
      if (p) openWallet(p);
      return;
    }
    case "takeback": {
      const p = find(id);
      if (p) void takeBack(p, el as HTMLButtonElement);
      return;
    }
    case "voidrefund": {
      const p = find(id);
      if (p) void voidRefund(p, el as HTMLButtonElement);
      return;
    }
    case "forget": {
      const p = find(id);
      if (p) void forget(p, el as HTMLButtonElement);
      return;
    }
    default:
      return;
  }
  render();
});

document.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement | null;
  if (el?.dataset.input === "pasted") state.pasted = el.value;
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (document.querySelector(".help-pop:not([hidden])")) {
    closeHelp();
    return;
  }
  if (state.review || state.connect) closeOverlay();
  else if (route().id && find(route().id ?? "")) location.hash = "#/positions";
});

window.addEventListener("hashchange", () => {
  if (state.review || state.connect) {
    quoteGen++;
    state.review = null;
    state.connect = false;
  }
  render();
  const r = route();
  const target = r.name === "how" && r.id ? document.getElementById(`how-${r.id}`) : null;
  if (target) {
    target.scrollIntoView({ block: r.id === "settles" ? "start" : "center" });
    // Mark the card the helper pointed to, briefly.
    target.classList.add("lit");
    window.setTimeout(() => target.classList.remove("lit"), 2400);
  }
  else window.scrollTo(0, 0);
});

/** Countdowns tick in place; a lapsed price or a passed deadline re-renders. */
function tick(): void {
  const t = now();
  let lapsed = false;
  document.querySelectorAll<HTMLElement>("[data-until]").forEach((node) => {
    const until = Number(node.dataset.until);
    node.textContent = clock(until - t);
    if (until <= t) lapsed = true;
  });
  if (lapsed) {
    if (state.review) renderOverlay();
    else render();
  }
  poll();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function boot(): void {
  try {
    const theme = localStorage.getItem("sovereign-theme");
    if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  } catch {
    // Default theme.
  }
  if (consumeHandoff()) return;
  if (!state.address) {
    const address = readAddress();
    if (address) setAddress(address, readPubkey() || "");
  }
  render();
  startWatch();
  void refreshFeeds();
  setInterval(() => void refreshFeeds(), 30_000);
  setInterval(tick, 1000);
}

boot();
