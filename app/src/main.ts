import { DESK_SPREAD_BPS } from "../../protocol/constants.ts";
import { btcUsdCents, fetchSurface, type SurfacePoint } from "../../protocol/deribit.ts";
import { FIX_EXPIRY_LAG } from "../../protocol/fixing.ts";
import { usdPerPhDayAt, type HashpriceBundleSide, type NetworkHashprice, type PoolTradeAction } from "../../protocol/hashprice.ts";
import type { OptionPosition } from "../../protocol/messages.ts";
import { poolValueChart, valueChart } from "./chart.ts";
import { CONFIG, rfqReady } from "./config.ts";
import { explainError } from "./explain.ts";
import { btc, btcShort, clock, day, dayTime, esc, parseBtc, pct, price, shortAddress, usd, usdOf } from "./format.ts";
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
  sessionKeys,
  settleVault,
} from "./fund.ts";
import {
  bundlePayoutAt,
  fetchOracleHashprice,
  fetchPoolCatalog,
  fetchPoolOrders,
  fetchWalletPoolHoldings,
  HASHPRICE_TENORS,
  HASHRATE_SIZES,
  indicativePoolCatalog,
  requestPoolOrder,
  verifyPoolContract,
  type ClientPool,
  type ClientPoolCatalog,
  type ClientPoolOrder,
  type WalletTokenHolding,
} from "./hashprice.ts";
import { requestQuotes, watchMyPositions, type FirmQuote } from "./rfq.ts";
import {
  flowHref,
  hpHref,
  navHtml,
  parseRoute,
  positionsListHtml,
  termsOf,
  type EarnMode,
  type Flow,
  type HashpriceMode,
  type Product,
  type Route,
} from "./routes.ts";
import { hpDealView, hpStartView, hpStepView, type HpCtx } from "./hashstaged.ts";
import { simpleDrawerHtml, simpleView, viewModeToggleHtml, type SimpleChip, type ViewMode } from "./simple.ts";
import { FLOW_PRODUCT, dealView, type Ctx, type Deal, type Picks } from "./staged.ts";
import { applyUpdate, isWatched, recoverAnnouncement, watchRowFor } from "../../client/lifecycle.ts";
import {
  LAPSE_WATCH_S,
  RANK,
  TERMINAL,
  fromQuote,
  loadPositions,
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
  isBoughtCall,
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

type PoolReview = {
  pool: ClientPool;
  side: HashpriceBundleSide;
  action: PoolTradeAction;
  quantity: number;
  agreed: boolean;
  quoting: boolean;
  order: ClientPoolOrder | null;
  note: string;
  noteTone?: "warn" | "info";
  verified: boolean | null;
  verifyNote: string;
};

const state = {
  spot: null as number | null,
  points: null as SurfacePoint[] | null,
  feedNote: "",
  earn: { amount: 10_000_000n, days: 30, cap: 15 },
  underwrite: { amount: 10_000_000n, days: 30, strike: 10, limit: 50 },
  protect: { amount: 10_000_000n, days: 30, strike: 5, limit: 30 },
  upside: { amount: 10_000_000n, days: 30, strike: 5, cap: 30 },
  hashprice: { days: 30, ph: 10, action: "buy" as PoolTradeAction },
  pools: null as ClientPoolCatalog | null,
  networkHashprice: null as NetworkHashprice | null,
  poolHoldings: [] as WalletTokenHolding[],
  poolOrders: [] as ClientPoolOrder[],
  address: "",
  pubkey: "",
  balance: null as bigint | null,
  /** Simple chip-sentence composer (default) vs Expanded full term sheet. */
  viewMode: "simple" as ViewMode,
  /** Last selected Earn trade-off, preserved across tab and mode switches. */
  earnMode: "cap" as EarnMode,
  /** Active inline term popover in Simple mode, or null when closed. */
  simpleChip: null as SimpleChip | null,
  /** True when the Simple slide-over checkout drawer is mounted in #overlay. */
  reviewDrawer: false,
  review: null as Review | null,
  poolReview: null as PoolReview | null,
  connect: false,
  connectError: "",
  pasted: "",
  /** Why the amount being typed cannot be used, or "". */
  amountError: "",
  /** Which half of a deal page a phone is showing: the outcomes, or the checks and the price. */
  dealPart: 1 as 1 | 2,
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

const LOGO = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect width="24" height="24" style="fill: var(--logo)"/><path d="M2 7h20M2 17.5h20" stroke="#ffffff" stroke-width="1" opacity=".55"/><path d="M2.5 21l4-3.5h3.5l3.5-6.75L16 7h5.5" fill="none" style="stroke: var(--accent)" stroke-width="2.25"/></svg>`;
const THEME_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="4.5"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>`;
const BACK = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`;

function route(): Route {
  return parseRoute(location.hash);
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
  ${networkBadge()}
  ${navHtml(r, count)}
  <a class="miners" href="#/hashprice"${r.name === "hashprice" ? ' aria-current="page"' : ""}>For miners</a>
  <button type="button" class="theme" data-act="theme" aria-label="Switch between light and dark">${THEME_ICON}</button>
  ${walletHtml()}
</header></div>
${state.notice ? `<p class="notice" role="status">${esc(state.notice)} <button type="button" class="textbtn" data-act="dismiss">Dismiss</button></p>` : ""}
<main class="page" id="main">${content}</main>`;
}

/** The network's name in a sentence, for anything that is not Bitcoin's main network. */
function testNetwork(): string | null {
  if (ACTIVE_PROFILE.isMainnet) return null;
  const names: Record<string, string> = { mutinynet: "Mutinynet", signet: "Signet", testnet: "Testnet", regtest: "a local regtest network" };
  return names[CONFIG.network] ?? CONFIG.network;
}

function networkBadge(): string {
  const net = testNetwork();
  return net ? `<span class="net" title="This page runs on ${esc(net)}, where the Bitcoin has no value.">Test network</span>` : "";
}

/**
 * The footer closes How it works, inside its last screen: every other page fits the
 * window on its own, so a footer below them would make each one scroll.
 */
function footerHtml(): string {
  const net = testNetwork();
  return `
<footer class="site-foot">
  <div class="foot-in">
    <a class="foot-brand" href="#/">${LOGO}<span>Sovereign</span></a>
    <nav class="foot-nav" aria-label="Footer">
      <a href="#/">Earn</a><a href="#/protect">Protect</a><a href="#/positions">Positions</a><a href="#/how">How it works</a><a href="#/hashprice">For miners</a>
    </nav>
    <p class="foot-note">You can lose all of what you pay or lock, and a contract runs until its date. Figures shown before a firm price are estimates from Deribit’s Bitcoin options market, not offers from the desk.</p>
    ${net ? `<p class="foot-net">${networkBadge()}<span>This page runs on ${esc(net)}, where the Bitcoin has no value.</span></p>` : ""}
  </div>
</footer>`;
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

const VIEW_MODE_KEY = "sovereign-view";

function readViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "expanded" ? "expanded" : "simple";
  } catch {
    return "simple";
  }
}

function saveViewMode(mode: ViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {
    // Not persisted.
  }
}

function simpleHref(flow: Flow): string {
  return flow === "cap" ? "#/earn/capped" : flow === "carry" ? "#/earn/downside" : "#/protect";
}

function activeFlow(r: Route): Flow | null {
  if (r.name === "protect") return "protect";
  if (r.name === "earn") return r.mode ?? state.earnMode;
  return null;
}

function expandedHeadMeta(): string {
  return `<div class="head-meta">${spotHtml()}${viewModeToggleHtml("expanded")}</div>`;
}

/** Shows a typed custom BTC amount when switching from Simple to Expanded mode. */
function customAmountTag(amount: bigint): string {
  return AMOUNTS.includes(amount) ? "" : `<span class="term">${btcShort(amount)}</span>`;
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
  const terms = underwriteTerms({ collateral: w.amount, days: w.days, strikePct: w.strike, limitPct: 50, spotCents: state.spot, now: t });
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
  const pasted = Boolean(state.address && !state.pubkey);
  const noteText = why
    || (pasted
      ? "Pasted address: payouts settle automatically, but recovering on your own without any service requires connecting your wallet."
      : "Your deal comes next, where you can ask the desk for a firm price that holds for 60 seconds.");
  return {
    desk: `<button type="button" class="btn wide act-desk" data-act="review" data-v="${product}"${off}>See your deal</button>`,
    phone: `<button type="button" class="btn" data-act="review" data-v="${product}"${off}>See your deal</button>`,
    note: `<p class="fine center act-desk${why || pasted ? " warn-note" : ""}">${noteText}</p>`,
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
  earn: { text: "Sell your upside is a covered call. You lock Bitcoin in a contract until the date and the desk pays you a premium today. If Bitcoin settles at or below the cap, all of it comes back; above the cap you receive the cap’s dollar value in Bitcoin, so the rise beyond it goes to the desk.", anchor: "how-earn", link: "How Sell your upside works" },
  underwrite: { text: "Sell downside protection is the second way to earn: a limited put you write, backed 1:1 by your Bitcoin. The desk pays you today for taking on a fall below the price you choose. At or above that price all your Bitcoin comes back; below it the desk takes Bitcoin from the contract as the price falls, all of it at half that price. Nothing beyond what you lock can ever be taken.", anchor: "how-underwrite", link: "How Sell downside protection works" },
  protect: { text: "Protect is a put you buy from the desk. You pay once today and your Bitcoin stays in your wallet. If Bitcoin settles below the strike, the contract pays you in Bitcoin, more the further it falls, until the Protection Limit. The desk locks that maximum in the contract in the same transaction that takes your payment.", anchor: "how-protect", link: "How Protect works" },
  hashprice: { text: "Hashprice positions are Bitcoin-denominated contracts over a Bitcoin block range, backed 100% by Bitcoin locked in a contract. Each unit is 1 PH/s split into four leg tokens: Protect revenue holds shortCall + longPut (locking your Bitcoin revenue up to the cap); Buy exposure holds longCall + shortPut (receiving what 1 PH/s mines over the block range, up to the cap). Both settle in Bitcoin on realized sats per PH/s across difficulty, subsidy, and fees.", anchor: "how-hashprice", link: "How Hashprice positions work" },
  upside: { text: "Upside is a call spread you buy from the desk. You pay once today, and if Bitcoin settles above the strike the contract pays you in Bitcoin, more the higher it settles, until the cap. The desk locks the most it can owe when you pay, and the most you can lose is the premium.", anchor: "how-settles", link: "How a contract settles" },
  positions: { text: "Each position is a contract on Bitcoin, not a balance in this browser. Your deposit stays yours until the desk fills it. After the date the vault settles on the oracle’s price, or refunds both sides if no price arrives within 24 hours.", anchor: "how-settles", link: "How a position settles" },
};

function earnModeRow(mode: EarnMode): string {
  return sheetRow(
    "Strategy",
    `<nav class="seg mode-seg" aria-label="Strategy">
      <a href="${flowHref("cap", "terms")}"${mode === "cap" ? ' aria-current="page"' : ""}><b>Sell your upside</b><span>You keep every Bitcoin in a fall. Gains stop at your cap.</span></a>
      <a href="${flowHref("carry", "terms")}"${mode === "carry" ? ' aria-current="page"' : ""}><b>Sell downside protection</b><span>Every gain is yours. Below your price you lose Bitcoin, up to all of it.</span></a>
    </nav>`,
    "first mode-row",
  );
}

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
// Earn: the covered call term sheet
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
      return { cents, label, value: btcShort(end), sub: t ? usd(valueAt(t, pay, cents, spot).with) : "" };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Get paid today on the Bitcoin you hold${helpButton("earn")}</h1>
    <p class="lede">Lock Bitcoin until a date and be paid now. In return, your gains stop at the cap you choose. Terms in green are enforced by the contract.</p>
  </div>
  ${expandedHeadMeta()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${earnModeRow("cap")}
    ${sheetRow("BTC locked", `<div class="ts-inline">${seg("earnAmount", AMOUNTS, e.amount, amountLabel, "BTC locked")}${customAmountTag(e.amount)}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">Held by the contract until the date, never by the desk.</p>`)}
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
    <p class="sub">${rate && t ? `${usd(usdOf(pay, spot))} · ${pct(rate.term)} of your BTC locked for ${rate.days} days` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">At or below <b class="mono">${cap}</b>, all <b class="mono">${btcShort(e.amount)}</b> comes back too.</p>
    <div class="chart" data-chart="earn"></div>
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>Sell your upside</span></p>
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
function heldAtLeast(t: OptionTerms, premium: bigint, spotCents: number): number {
  return Math.min(valueAt(t, premium, t.floor, spotCents).with, valueAt(t, premium, t.strike, spotCents).with);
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
      ? "Half the strike. Down to here you are paid the exact dollar fall on each BTC hedged; below it you still receive the full Bitcoin payout."
      : t.kind === 4
        ? "The Protection Limit. Down to here you are paid the exact dollar fall on each BTC hedged; below it you still receive the full Bitcoin payout, which does not grow any further."
        : "The Protection Limit. Below it you still receive the full Bitcoin payout, which does not grow any further."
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
  ${expandedHeadMeta()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${sheetRow("BTC hedged", `<div class="ts-inline">${seg("protAmount", AMOUNTS, p.amount, amountLabel, "BTC hedged")}${customAmountTag(p.amount)}<span class="ts-d">${t ? `${usd(usdOf(t.notional, spot))} today` : ""}</span></div><p class="ts-d">It stays in your wallet. You send only the premium.</p>`, "first")}
    ${sheetRow("Date", `<div class="ts-inline">${seg("protDays", TENORS, p.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Protection starts", `<div class="ts-inline">${seg("protStrike", STRIKES, p.strike, (v) => (v === 0 ? "Today" : `−${v}%`), "Strike below today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">The strike. Nothing is paid at or above it.</p>`)}
    ${sheetRow("Payout caps at", `<div class="ts-inline">${seg("protLimit", LIMITS, p.limit, limitLabel, "Protection Limit below the strike")}<span class="term">${t ? price(t.floor) : "—"}</span></div><p class="ts-d">${stopsNote}</p>`)}
    ${sheetRow("Most you can receive", `<span class="term">${t ? btc(t.collateral) : "—"}</span><p class="ts-d">${t ? `${usd(usdOf(t.collateral, t.floor))} at ${price(t.floor)}. The desk locks it in the contract in the same transaction that takes your payment.` : ""}</p>`)}
    ${sheetRow("Paid", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Once and automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. A fall that recovers before the date pays nothing</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What it costs">
    <p class="label">You pay once, today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${t && share !== null ? `${usd(usdOf(pay, spot))} · ${pct(share)} of the BTC hedged · no margin` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${t && premium !== null ? `Down to <b class="mono">${price(t.floor)}</b>, ${btcShort(t.notional)} is worth at least <b class="mono">${usd(heldAtLeast(t, pay, spot))}</b> after the cost.` : "&nbsp;"}</p>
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
  const stopsNote = "Half the price where losses start. Down to it, you lose dollars twice as fast as holding; at or below it, none comes back.";
  const outcomes = t
    ? ([
        [spot, "Today’s price"],
        [t.strike, "Losses start"],
        [(t.strike + t.floor) / 2, "Midway"],
        [t.floor, "Loses everything"],
      ] as Array<[number, string]>)
    : [];
  const scenarios = scenarioCard(
    "You end with",
    outcomes.map(([cents, label]) => {
      const end = t ? clientBitcoinAt(t, pay, cents) : 0n;
      return { cents, label, value: btcShort(end), sub: t ? usd(valueAt(t, pay, cents, spot).with) : "" };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Get paid today on the Bitcoin you hold${helpButton("underwrite")}</h1>
    <p class="lede">Lock Bitcoin until a date and be paid now. In return, below the price you choose you lose Bitcoin as the price falls, up to all you lock. Terms in green are enforced by the contract.</p>
  </div>
  ${expandedHeadMeta()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${earnModeRow("carry")}
    ${sheetRow("BTC locked", `<div class="ts-inline">${seg("uwAmount", AMOUNTS, w.amount, amountLabel, "BTC locked")}${customAmountTag(w.amount)}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">All of it is at risk below your price. Held by the contract, never by the desk.</p>`)}
    ${sheetRow("Date", `<div class="ts-inline">${seg("uwDays", TENORS, w.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Starts losing", `<div class="ts-inline">${seg("uwStrike", UW_STRIKES, w.strike, (v) => `−${v}%`, "Where losses start, below today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">At or above this price, all your Bitcoin comes back.</p>`)}
    ${sheetRow("Loses everything at", `<div class="ts-inline"><span class="term">${t ? price(t.floor) : "—"}</span><span class="ts-d">${t ? `Half of ${price(t.strike)}` : "Half the start price"}</span></div><p class="ts-d">${stopsNote}</p>`)}
    ${sheetRow("Paid to you", `<span class="term">${premiumText(premium)} today</span><p class="ts-d">Yours whatever the price does next.</p>`, "dup")}
    ${sheetRow("Settled", `<p class="ts-p">In Bitcoin, on the 08:00 UTC price that day</p><p class="ts-d">Automatically, to your wallet, on DIA’s signed BTC/USD price countersigned by the oracle. Nothing beyond what you lock can be taken: no margin calls</p>`)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="What you receive">
    <p class="label">Paid to you today</p>
    <p class="mono hero">${premiumText(premium)}</p>
    <p class="sub">${rate && t ? `${usd(usdOf(pay, spot))} · ${pct(rate.term)} of your BTC locked for ${rate.days} days` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${t ? `At or above <b class="mono">${price(t.strike)}</b>, all <b class="mono">${btcShort(t.collateral)}</b> comes back too.` : "&nbsp;"}</p>
    <div class="chart" data-chart="underwrite"></div>
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>Sell downside protection</span></p>
    ${buttons.desk}
    ${buttons.note}
  </aside>
</div>
${phoneBar(`Paid to you today: <b class="mono">${premiumText(premium)}</b> · risk below ${t ? price(t.strike) : "—"}`, buttons)}`;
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
// Hashprice: Marco's BTC-denominated 4-leg HashpricePosition for Bitcoin miners
// ---------------------------------------------------------------------------

function activePoolCatalog(): ClientPoolCatalog {
  if (state.pools && state.pools.pools.length > 0) return state.pools;
  return indicativePoolCatalog(state.networkHashprice, state.spot);
}

function selectedPool(): ClientPool | null {
  const catalog = activePoolCatalog();
  return catalog.pools.find((p) => p.days === state.hashprice.days)
    ?? catalog.pools[0]
    ?? null;
}

function bundleSideFor(mode: HashpriceMode): HashpriceBundleSide {
  return mode === "exposure" ? "long" : "short";
}

function unitBundlePrice(pool: ClientPool, side: HashpriceBundleSide, action: PoolTradeAction): bigint | null {
  if (!pool.quote) return null;
  const raw = side === "long"
    ? (action === "buy" ? pool.quote.longAsk : pool.quote.longBid)
    : (action === "buy" ? pool.quote.shortAsk : pool.quote.shortBid);
  return BigInt(raw);
}

function bundleName(side: HashpriceBundleSide): string {
  return side === "short" ? "Protect revenue" : "Buy exposure";
}

function bundleLegsLabel(side: HashpriceBundleSide): string {
  return side === "short" ? "shortCall + longPut" : "longCall + shortPut";
}

function satsText(sats: bigint | number): string {
  return `${Number(sats).toLocaleString("en-US")} sats`;
}

function blockNum(n: number): string {
  return `#${n.toLocaleString("en-US")}`;
}

function hashpriceSpotHtml(pool: ClientPool | null): string {
  const hp = state.pools?.hashprice ?? state.networkHashprice;
  const spotCents = state.spot ?? state.pools?.spotCents ?? null;
  const satsPerPhDay = hp?.satsPerPhDay ?? pool?.satsPerPhDay ?? 44_000;
  const height = hp?.blockHeight ?? pool?.currentBlock ?? 0;
  const usdDay = spotCents ? usdPerPhDayAt(satsPerPhDay, spotCents) : null;
  const tipParts = [
    hp ? `Mainnet ${hp.networkHashrateEh.toFixed(0)} EH/s` : "Bitcoin network hashprice",
    `${Math.round(satsPerPhDay).toLocaleString("en-US")} sats/PH/day`,
    usdDay !== null && spotCents ? `~$${usdDay.toFixed(2)}/PH/d at ${price(spotCents)}` : "",
  ].filter(Boolean);
  return `<p class="spot mono" title="${esc(tipParts.join(" · "))}"><span>Hashprice</span><b>${Math.round(satsPerPhDay).toLocaleString("en-US")} sats/PH/d</b>${height > 0 ? `<span class="spot-sep">·</span><span>Block ${blockNum(height)}</span>` : ""}</p>`;
}

/** What the Hashprice views read from the page's state. */
function hpCtx(): HpCtx {
  const pool = selectedPool();
  const net = state.pools?.hashprice ?? state.networkHashprice;
  return {
    pools: activePoolCatalog().pools,
    ph: state.hashprice.ph,
    days: state.hashprice.days,
    satsPerPhDay: net?.satsPerPhDay ?? pool?.satsPerPhDay ?? 44_000,
    spotHtml: hashpriceSpotHtml(pool),
    feedNote: state.feedNote,
  };
}

function hashpriceModeRow(mode: HashpriceMode): string {
  return sheetRow(
    "Position",
    `<nav class="seg mode-seg" aria-label="Hashprice position">
      <a href="${hpHref("protect", "terms")}"${mode === "protect" ? ' aria-current="page"' : ""}><b>Protect revenue</b><span>Lock in the Bitcoin your PH/s earns. Pays more if difficulty rises or fees fall.</span></a>
      <a href="${hpHref("exposure", "terms")}"${mode === "exposure" ? ' aria-current="page"' : ""}><b>Buy exposure</b><span>Receive the Bitcoin 1 PH/s mines over the block range, up to the cap.</span></a>
    </nav>`,
    "first mode-row",
  );
}

function hashpriceScenarioCard(
  heading: string,
  rows: Array<{ hpSats: bigint; label: string; value: string; sub: string }>,
): string {
  if (!rows.length) return "";
  return `<div class="ts-row sc-row" role="group" aria-label="${heading}"><span class="ts-k">If hashprice settles at<small>${heading}</small></span><div class="ts-v"><div class="sc-grid">${rows
    .map((r) => `<div class="sc"><p class="sc-at"><b class="mono">${btcShort(r.hpSats)}/PH</b><span>${r.label}</span></p><p class="sc-v"><b class="mono">${r.value}</b> <span>${r.sub}</span></p></div>`)
    .join("")}</div></div></div>`;
}

function hashpriceView(mode: HashpriceMode): string {
  const hp = state.hashprice;
  const side = bundleSideFor(mode);
  const pool = selectedPool();
  const spot = state.spot ?? state.pools?.spotCents ?? 0;
  const unitPrice = pool ? unitBundlePrice(pool, side, hp.action) : null;
  const totalSats = unitPrice !== null ? unitPrice * BigInt(hp.ph) : null;
  const strikeSats = pool ? BigInt(pool.strikeSats) : 0n;
  const collateralSats = pool ? BigInt(pool.collateralSats) : 0n;
  const estSats = pool ? BigInt(pool.estimatedHashprice) : 0n;
  const maxPoolPayout = collateralSats * BigInt(hp.ph);
  const qty = BigInt(hp.ph);

  const sideNote = side === "short"
    ? hp.action === "buy"
      ? "Holds shortCall + longPut (1 unit = 1 PH/s). Combined with mining output, locks in a flat Bitcoin total up to the cap."
      : "Sell your shortCall + longPut bundle back to the desk for Bitcoin today instead of waiting for the end block."
    : hp.action === "buy"
      ? "Holds longCall + shortPut (1 unit = 1 PH/s). Pays the exact Bitcoin 1 PH/s earns across the block range, up to the cap."
      : "Sell your longCall + shortPut bundle back to the desk for Bitcoin today instead of waiting for the end block.";

  const netInfo = state.pools?.hashprice ?? state.networkHashprice;
  const poolStatusNote = pool
    ? pool.live
      ? `Live 4-leg contract · ${Number(pool.issuedUnits).toLocaleString("en-US")} PH/s locked (${btcShort(BigInt(pool.potSats))}) · ${pool.blockCount.toLocaleString("en-US")} blocks${netInfo ? ` · ${netInfo.networkHashrateEh.toFixed(0)} EH/s network` : ""}`
      : `Indicative 4-leg series · awaiting the desk’s float · ${pool.blockCount.toLocaleString("en-US")} blocks${netInfo ? ` · ${netInfo.networkHashrateEh.toFixed(0)} EH/s network` : ""}`
    : "Reading Bitcoin block height and network difficulty";

  const strikeCapBody = pool
    ? `<div class="ts-inline"><span class="term">Strike ${btcShort(strikeSats)}/PH · Cap ${btcShort(collateralSats)}/PH</span><span class="ts-d">${satsText(strikeSats)}/PH${spot > 0 ? ` (~${usd(usdOf(strikeSats, spot))})` : ""}</span></div><p class="ts-d">Settles in Bitcoin on total sats mined per PH/s across the block range—difficulty, subsidy, and fees.</p>`
    : `<span class="term">—</span>`;

  const outcomes: Array<[bigint, string]> = pool
    ? [
        [(strikeSats * 7n) / 10n, "Difficulty up −30%"],
        [strikeSats, "At the strike"],
        [(strikeSats * 13n) / 10n, "Fees up +30%"],
        [collateralSats, "Collateral cap"],
      ]
    : [];

  const scenarioHeading = hp.action === "sell"
    ? "Holding would pay"
    : side === "short"
      ? "Locked Bitcoin (mined + contract)"
      : "Contract pays";

  const scenarios = hashpriceScenarioCard(
    scenarioHeading,
    outcomes.map(([hpVal, label]) => {
      const paid = pool ? bundlePayoutAt(pool, side, hp.ph, hpVal) : 0n;
      if (hp.action === "buy" && side === "short" && totalSats !== null) {
        const netMined = qty * hpVal + paid - totalSats;
        return {
          hpSats: hpVal,
          label,
          value: btcShort(netMined),
          sub: `contract ${btcShort(paid)}`,
        };
      }
      return {
        hpSats: hpVal,
        label,
        value: btcShort(paid),
        sub: spot > 0 ? usd(usdOf(paid, spot)) : satsText(paid),
      };
    }),
  );

  const actionLabel = hp.action === "buy"
    ? side === "short"
      ? `You pay today · Protect ${hp.ph} PH/s`
      : `You pay today · ${hp.ph} PH/s exposure`
    : `You receive today · Sell ${hp.ph} PH/s`;

  let keepLine = "&nbsp;";
  if (pool && totalSats !== null) {
    if (hp.action === "sell") {
      keepLine = `Selling <b class="mono">${hp.ph} PH/s</b> locks in <b class="mono">${btc(totalSats)}</b> now instead of waiting for block <b class="mono">${blockNum(pool.endBlock)}</b>.`;
    } else if (side === "short") {
      const lockedTotal = maxPoolPayout - totalSats;
      keepLine = `Locks in <b class="mono">${btcShort(lockedTotal)}</b> total Bitcoin mined across <b class="mono">${hp.ph} PH/s</b> up to the cap (after cost).`;
    } else {
      keepLine = `Pays up to <b class="mono">${btcShort(maxPoolPayout)}</b> at the cap; ahead in Bitcoin above <b class="mono">${btcShort(unitPrice!)}/PH</b>.`;
    }
  }

  const legend = hp.action === "sell"
    ? `<span><i class="l-prot"></i>Hold to end block</span><span><i class="l-unprot"></i>Sell today</span>`
    : side === "short"
      ? `<span><i class="l-unprot"></i>Unhedged mining</span><span><i class="l-prot"></i>Protected mining</span>`
      : `<span><i class="l-prot"></i>Your Bitcoin result, after cost</span><span><i class="l-unprot"></i>Not trading</span>`;

  const disabled = !pool || totalSats === null ? " disabled" : "";
  const note = !pool
    ? "Waiting for Bitcoin network data."
    : pool.live
      ? "The desk confirms a firm price when you review, and it holds for 60 seconds. All four legs settle in Bitcoin."
      : "Preview mode while the desk awaits float. Review to inspect the 4-leg contract terms.";

  const holding = state.poolHoldings.find((h) => pool && h.poolId === pool.id);
  const holdingsLine = holding
    ? `<span class="ts-d">In your wallet: <b class="mono">${holding.shortBundles} Protect · ${holding.longBundles} Exposure</b></span>`
    : "";

  const spreadPct = ((state.pools?.spreadBps ?? 150) / 100).toFixed(1).replace(/\.0$/, "");
  const subParts = totalSats !== null && unitPrice !== null
    ? [
        spot > 0 ? `${usd(usdOf(totalSats, spot))} today` : "",
        `${btcShort(unitPrice)}/PH`,
        `${spreadPct}% desk spread`,
        "no margin",
      ].filter(Boolean).join(" · ")
    : esc(state.feedNote || "Bitcoin-denominated hashprice pricing");

  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Hashprice contracts for Bitcoin miners${helpButton("hashprice")}</h1>
    <p class="lede">Settle in advance what your hashrate earns over a block range, or buy what a machine would mine, in a four-leg contract fully funded in Bitcoin. Terms in green are enforced by the contract.</p>
  </div>
  ${hashpriceSpotHtml(pool)}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Hashprice contract term sheet">
    ${hashpriceModeRow(mode)}
    ${sheetRow("Order", `<div class="ts-inline">${seg("hpAction", ["buy", "sell"] as PoolTradeAction[], hp.action, (v) => (v === "buy" ? "Buy" : "Sell"), "Order action")}<span class="ts-d mono">${bundleLegsLabel(side)}</span>${holdingsLine}</div><p class="ts-d">${sideNote}</p>`)}
    ${sheetRow("Hashrate", `<div class="ts-inline">${seg("hpPh", HASHRATE_SIZES, hp.ph, (v) => `${v} PH/s`, "Hashrate")}<span class="ts-d">${hp.ph} unit${hp.ph === 1 ? "" : "s"}${maxPoolPayout > 0n ? ` · pool cap ${btcShort(maxPoolPayout)}` : ""}</span></div>`)}
    ${sheetRow("Block range", `<div class="ts-inline">${seg("hpDays", HASHPRICE_TENORS, hp.days, tenorLabel, "Block range term")}<span class="term">${pool ? `${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)}` : "—"}</span></div><p class="ts-d">${poolStatusNote}</p>`)}
    ${sheetRow("Strike & cap", strikeCapBody)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="Hashprice quote">
    <p class="label">${actionLabel}</p>
    <p class="mono hero">${premiumText(totalSats)}</p>
    <p class="sub">${subParts}</p>
    <p class="ts-keep">${keepLine}</p>
    <div class="chart" data-chart="hashprice" data-mode="${mode}"></div>
    <p class="legend mono">${legend}</p>
    <button type="button" class="btn wide act-desk" data-act="hpReview" data-v="${mode}"${disabled}>Review hashprice trade</button>
    <p class="fine center act-desk">${note}</p>
  </aside>
</div>
<div class="act home-act"><p class="act-sum">${actionLabel}: <b class="mono">${premiumText(totalSats)}</b> · est. ${pool ? `${btcShort(estSats)}/PH` : "—"}</p><button type="button" class="btn" data-act="hpReview" data-v="${mode}"${disabled}>Review trade</button></div>`;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

function sentence(p: Position): string {
  const t = termsOf(p);
  if (p.side === 0 && p.kind === 3) {
    return `You locked <span class="term">${btc(t.collateral)}</span> and capped upside from <span class="term">${price(t.strike)}</span> up to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`;
  }
  if (p.side === 0 && p.kind !== 0) {
    return `You locked <span class="term">${btc(t.collateral)}</span> and took on the fall below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`;
  }
  if (p.side === 1 && p.kind === 0) {
    return `You bought upside on <span class="term">${btc(t.collateral)}</span> above <span class="term">${price(t.strike)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
  }
  if (p.kind === 3) {
    return `You took part in a rise on <span class="term">${btc(t.notional)}</span> from <span class="term">${price(t.strike)}</span> up to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
  }
  return p.side === 0
    ? `You locked <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span> and gave up gains above <span class="term">${price(t.strike)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`
    : `You protected <span class="term">${btc(t.notional)}</span> below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
}

function poolHoldingsHtml(): string {
  if (!state.poolHoldings.length && !state.poolOrders.length) return "";
  const holdingRows = state.poolHoldings.map((h) => {
    const title = `Hashprice ${h.days}d · Blocks ${blockNum(h.startBlock)} → ${blockNum(h.endBlock)}`;
    const bal = [
      h.shortBundles > 0n ? `${h.shortBundles} Protect` : "",
      h.longBundles > 0n ? `${h.longBundles} Exposure` : "",
    ].filter(Boolean).join(" · ") || `${h.longCallUnits} LC · ${h.shortCallUnits} SC · ${h.longPutUnits} LP · ${h.shortPutUnits} SP`;
    const sub = h.settledHashprice !== null
      ? `Settled at ${btcShort(h.settledHashprice)}/PH · claimable ${btc(h.claimableSats ?? 0n)}`
      : `Strike ${btcShort(h.strikeSats)}/PH · Cap ${btcShort(h.collateralSats)}/PH`;
    const href = h.longBundles > 0n && h.shortBundles === 0n ? "#/hashprice/exposure" : "#/hashprice";
    return `<a class="prow" href="${href}">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M9 4L7 20M17 4l-2 16M4 9h16M3 15h16"/></svg></span>
  <span><b>${title}</b><span class="sub">${sub}</span></span>
  <span class="pr"><span class="pill ${h.status === "open" ? "on" : "plain"} mono">${h.status === "settled" ? "Settled" : "Held"}</span><small class="mono">${bal}</small></span>
</a>`;
  }).join("");

  const orderRows = state.poolOrders.slice(0, 10).map((o) => {
    const verb = o.action === "buy" ? "Buy" : "Sell";
    const title = `${verb} ${o.quantity} PH/s · ${bundleName(o.side)} (${o.days}d)`;
    const pillText = o.status === "filled" ? "Filled" : o.status === "minting" ? "Minting" : o.status === "refunded" ? "Refunded" : o.status === "expired" ? "Expired" : "Waiting";
    const pillCls = o.status === "filled" ? "on" : o.status === "waiting" || o.status === "minting" ? "line" : "plain";
    const sub = o.fillTxid
      ? `Fill ${txLink(o.fillTxid)}`
      : o.refundTxid
        ? `Refund ${txLink(o.refundTxid)}`
        : o.status === "waiting"
          ? `Send to ${shortAddress(o.payAddress)} · expires ${dayTime(o.deadline)}`
          : o.note ? esc(o.note) : `Blocks ${blockNum(o.startBlock)} → ${blockNum(o.endBlock)}`;
    return `<div class="prow">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M9 4L7 20M17 4l-2 16M4 9h16M3 15h16"/></svg></span>
  <span><b>${title}</b><span class="sub">${sub}</span></span>
  <span class="pr"><span class="pill ${pillCls} mono">${pillText}</span><small class="mono">${btcShort(BigInt(o.totalSats))}</small></span>
</div>`;
  }).join("");

  return `<section class="card pad list pool-list" aria-labelledby="hptitle">
  <h2 id="hptitle" class="h2">Hashprice positions</h2>
  ${holdingRows}${orderRows}
</section>`;
}

function positionsList(): string {
  return positionsListHtml(state.positions, state.address, helpButton("positions")) + poolHoldingsHtml();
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
      if (p.walletTxid) return "Your wallet sent the deposit. Waiting for it to arrive in the contract.";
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
        ? `Your Bitcoin is locked in the contract and the premium is in your wallet. Whatever comes back arrives in your wallet automatically on the date.${extra}`
        : `The desk’s ${btc(BigInt(p.collateral))} is locked in the contract, and any payout arrives in your wallet automatically on the date.${extra}`;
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
    case "closed":
      return `Closed early with the desk. ${btc(BigInt(p.received || "0"))} was paid to your wallet.`;
    case "checking":
      return "Checking this position.";
  }
}

const ICON_OK = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const ICON_WAIT = `<svg class="st-wait" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M2.5 21l4-3.5h3.5l3.5-6.75L16 7h5.5" fill="none" stroke="currentColor" stroke-width="2"/></svg>`;
const ICON_CLOCK = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`;
const ICON_INFO = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8v.2"/></svg>`;

/** Days from now to a time, in words: "today", "tomorrow", "in 29 days". */
function inDays(unix: number): string {
  const days = Math.round((unix - now()) / 86_400);
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
}

/** The top of a position: where it stands, said once, with what happens next. */
function positionHero(p: Position): string {
  const date = dayTime(p.expiry);
  const [tone, icon, title] = ((): [string, string, string] => {
    switch (p.status) {
      case "sending":
        return p.walletTxid ? ["wait", ICON_WAIT, "Your deposit is on its way"] : ["wait", ICON_WAIT, "Send from your wallet to open the contract"];
      case "deposited":
        return ["wait", ICON_WAIT, "Your deposit arrived, and the desk is opening the contract"];
      case "checking":
        return ["wait", ICON_WAIT, "Checking this position"];
      case "active":
        return ["ok", ICON_OK, "Your contract is open"];
      case "fixing":
        return ["fix", ICON_CLOCK, "Waiting for the price on the date"];
      case "settled":
        return ["ok", ICON_OK, "Settled and paid to your wallet"];
      case "refunded":
        return ["plain", ICON_INFO, "Refunded to both sides"];
      case "closed":
        return ["ok", ICON_OK, "Closed early and paid to your wallet"];
      case "missed":
        return ["plain", ICON_INFO, "The desk did not fill in time"];
      case "lapsed":
        return ["plain", ICON_INFO, "The price lapsed before a deposit arrived"];
      case "returned":
        return ["plain", ICON_INFO, "Your deposit came back to your wallet"];
    }
  })();
  const when = p.status === "active" ? `<p class="pos-when mono">Settles ${date}, ${inDays(p.expiry)}</p>` : "";
  return `<div class="pos-hero ${tone}" role="status"><span class="pos-icon">${icon}</span><div><h2 class="pos-title">${title}</h2>${when}<p class="status">${positionLine(p)}</p></div></div>`;
}

/** The life of a position, from the agreed price to the payout, with a time or a transaction for each step reached. */
function timelineHtml(p: Position): string {
  const reached: Record<Status, number> = { sending: 1, deposited: 2, missed: 1, lapsed: 1, returned: 1, active: 3, fixing: 4, settled: 5, refunded: 5, closed: 5, checking: 3 };
  const stopped = p.status === "missed" || p.status === "lapsed" || p.status === "returned";
  const at = reached[p.status];
  const fix = p.fixCents ? price(Number(p.fixCents)) : "";
  const received = p.received ? btc(BigInt(p.received)) : "";
  const steps: Array<[string, string]> = [
    ["Price agreed with the desk", p.createdAt ? dayTime(p.createdAt) : ""],
    ["Deposit sent from your wallet", p.fundingTxid || p.walletTxid ? txLink(p.fundingTxid || p.walletTxid) : p.status === "sending" ? "Waiting for your wallet" : ""],
    ["Contract opened", p.fillTxid ? txLink(p.fillTxid) : ""],
    [fix ? `Price fixed at ${fix}` : "Price fixed on the date", dayTime(p.expiry)],
    [p.status === "refunded" ? "Refunded to your wallet" : "Paid to your wallet", received ? `${received}${p.settleTxid ? ` · ${txLink(p.settleTxid)}` : ""}` : ""],
  ];
  return `<ol class="ptl" aria-label="Timeline">${steps
    .map(([label, detail], i) => {
      const cls = i < at ? (i === 3 ? "done fixed" : "done") : i === at && !stopped && !TERMINAL.includes(p.status) ? "now" : stopped && i >= at ? "off" : "";
      return `<li class="${cls}"><span class="ptl-dot" aria-hidden="true"></span><span class="ptl-label">${label}</span>${detail ? `<span class="ptl-detail mono">${detail}</span>` : ""}</li>`;
    })
    .join("")}</ol>`;
}

type PosTab = "value" | "progress" | "terms" | "chart";
/** The part of each position its drawer last showed, so a re-render keeps it. */
const posTab: Record<string, PosTab> = {};

function positionSheet(p: Position): string {
  const t = termsOf(p);
  const premium = BigInt(p.premium);
  const spot = state.spot ?? Number(p.spotCents || p.strike);
  const openSpot = Number(p.spotCents) || spot;
  const fix = p.fixCents ? Number(p.fixCents) : null;
  const at = fix ?? spot;
  const paid = p.status === "settled" && p.received ? BigInt(p.received) : null;
  const fromVault = paid ?? clientAt(t, at);
  const end = p.side === 0 ? fromVault + premium : clientBitcoinAt(t, premium, at);
  const boxLabel = fix !== null
    ? p.side === 0 ? "You ended with" : "The contract paid"
    : p.side === 0 ? "If it settled at today’s price, you would end with" : "If it settled at today’s price, the contract would pay";
  const boxValue = p.side === 0 ? btc(end) : btc(fromVault);
  const callBuyer = isBoughtCall(t);
  const earnNetUsd = usdOf(fromVault, at) + usdOf(premium, openSpot);
  const boxSub = p.side === 0
    ? `${usd(earnNetUsd)}, with the ${btcShort(premium)} premium valued at ${price(openSpot)}`
    : fromVault > 0n ? `${usd(usdOf(fromVault, at))} at ${price(at)}` : `Nothing at ${price(at)}, ${callBuyer ? "at or below" : "at or above"} the strike`;
  const opened = RANK[p.status] >= RANK.active;
  const ledger = p.side === 0
    ? row("BTC locked", btc(t.collateral)) + (p.kind === 0 ? row("Cap", price(t.strike)) : p.kind === 3 ? row("Strike", price(t.strike)) + row("Cap", price(t.floor)) : row("Strike", price(t.strike)) + row("Loses everything at", price(t.floor))) + row(opened ? "Paid to you" : "Premium", btc(premium)) + row("Date", dayTime(t.expiry))
    : p.kind === 0
      ? row("Bitcoin exposure", btc(t.collateral)) + row("Strike", price(t.strike)) + row("Most you can receive", btc(t.collateral)) + row(opened ? "You paid" : "Premium", btc(premium)) + row("Date", dayTime(t.expiry))
      : row(p.kind === 3 ? "Bitcoin exposure" : "BTC hedged", btc(t.notional)) + row("Strike", price(t.strike)) + row(t.kind === 1 ? "Protection stops" : t.kind === 3 ? "Cap" : "Protection Limit", price(t.floor)) + row("Most you can receive", btc(t.collateral)) + row(opened ? "You paid" : "Premium", btc(premium)) + row("Date", dayTime(t.expiry));
  const nowS = now();
  const actions: string[] = [];
  if (p.status === "sending" && nowS < p.deadline && !p.walletTxid) actions.push(`<button type="button" class="btn wide" data-act="send" data-id="${p.rfqId}">Send ${btc(BigInt(p.sendSats))} from your wallet</button>`);
  if (p.refundable && p.intentAddress) actions.push(`<button type="button" class="btn wide" data-act="takeback" data-id="${p.rfqId}">Take it back</button>`);
  if (p.status === "fixing" && nowS >= p.expiry + Number(FIX_EXPIRY_LAG)) actions.push(`<button type="button" class="btn wide" data-act="settle" data-id="${p.rfqId}">Settle now</button>`);
  if (p.status === "fixing" && nowS >= p.expiry + p.voidAfter) actions.push(`<button type="button" class="btn quiet wide" data-act="voidrefund" data-id="${p.rfqId}">Refund both sides</button>`);
  if (p.status === "returned" || (p.status === "lapsed" && nowS > p.deadline + LAPSE_WATCH_S)) actions.push(`<button type="button" class="btn quiet wide" data-act="forget" data-id="${p.rfqId}">Remove from this list</button>`);
  const note = state.status[p.rfqId] ?? "";
  // One part of the position at a time, so the drawer fits the window: what it is worth,
  // its progress, its terms, and on a phone the chart, which a wider window keeps beside them.
  const hasValue = ["active", "fixing", "settled"].includes(p.status);
  const tabs: Array<[PosTab, string]> = [
    ...(hasValue ? [["value", fix !== null ? "Outcome" : "Today"] as [PosTab, string]] : []),
    ["progress", "Progress"],
    ["terms", "Terms"],
    ["chart", "Chart"],
  ];
  const fallback: PosTab = hasValue ? "value" : "progress";
  const wanted = posTab[p.rfqId];
  const wide = matchMedia("(min-width: 701px)").matches;
  const tab: PosTab = wanted && tabs.some(([id]) => id === wanted) && !(wide && wanted === "chart") ? wanted : fallback;
  const panel = (id: PosTab, body: string) =>
    `<div class="ppanel" role="tabpanel" id="ppanel-${id}" aria-labelledby="ptab-${id}" data-panel="${id}"${id === tab ? "" : " hidden"}>${body}</div>`;
  return `
<a class="scrim" href="#/positions" tabindex="-1" aria-hidden="true"></a>
<section class="sheet psheet" role="dialog" aria-modal="true" aria-labelledby="psent" data-ptab="${tab}">
  <a class="back" href="#/positions">${BACK}All positions</a>
  <h1 id="psent" class="said-big">${sentence(p)}</h1>
  <div class="psheet-body">
    <section class="card pad psheet-main">
      ${positionHero(p)}
      <div class="ptabs" role="tablist" aria-label="This position">${tabs
        .map(([id, label]) => `<button type="button" role="tab" id="ptab-${id}" class="ptab${id === "chart" ? " ptab-chart" : ""}" aria-selected="${id === tab}" aria-controls="ppanel-${id}" data-act="ptab" data-v="${id}" data-id="${p.rfqId}">${label}</button>`)
        .join("")}</div>
      <div class="ppanels">
        ${hasValue ? panel("value", `<div class="ifnow"><p>${boxLabel}</p><p class="mono big2">${boxValue}</p><p class="sub">${boxSub}</p></div>`) : ""}
        ${panel("progress", timelineHtml(p))}
        ${panel("terms", `<div class="rows">${ledger}</div>
          <details class="more"><summary>Contract details</summary>
            <dl class="dl mono">
              <dt>Vault</dt><dd>${esc(p.vaultAddress)}</dd>
              ${p.intentAddress ? `<dt>Deposit to</dt><dd>${esc(p.intentAddress)}</dd>` : ""}
              ${p.desk ? `<dt>Desk</dt><dd>${esc(p.desk)}</dd>` : ""}
              <dt>Product</dt><dd>${["Covered call", "Limited inverse put", "Put spread", "Call spread", "Capped inverse put"][p.kind]}, kind ${p.kind}, ${p.side === 0 ? "written by you" : "bought by you"}</dd>
              <dt>Desk key</dt><dd>${esc(p.deskPubkey)}</dd>
              <dt>Oracle key</dt><dd>${esc(p.oraclePubkey)}</dd>
              <dt>Deposit</dt><dd>${txLink(p.fundingTxid || p.walletTxid)}</dd>
              <dt>Fill</dt><dd>${txLink(p.fillTxid)}</dd>
              <dt>Settlement</dt><dd>${txLink(p.settleTxid)}</dd>
            </dl>
          </details>`)}
      </div>
      <div class="psheet-foot">
        ${actions.join("")}
        <p class="status note" role="status">${esc(note)}</p>
      </div>
    </section>
    <section class="card pad psheet-chart" aria-label="Chart">
      <h3 class="h3">${callBuyer ? "Your result on the date" : "Dollar value on the date"}, by Bitcoin’s price</h3>
      <p class="sub">${p.side === 0 ? "What comes back and the upfront premium, against simply holding." : callBuyer ? "The payout less the upfront cost, against not trading." : "Your Bitcoin and the payout, less the upfront cost, against simply holding."} Premium valued at ${price(openSpot)}; paid in Bitcoin.</p>
      <div class="chart" data-chart="sheet" data-id="${p.rfqId}"></div>
      <p class="legend mono"><span><i class="l-unprot"></i>${callBuyer ? "Not trading" : "Holding only"}</span><span><i class="l-prot"></i>${p.side === 0 ? (p.kind === 0 ? "Sell your upside" : p.kind === 3 ? "Sell upside spread" : "Sell downside protection") : callBuyer ? "Your result" : "With protection"}</span>${fix !== null ? `<span><i class="l-fix"></i>Fixing</span>` : ""}</p>
    </section>
  </div>
</section>`;
}

// ---------------------------------------------------------------------------
// How it works
// ---------------------------------------------------------------------------

function howView(): string {
  const facts = `  <div class="how-facts">
    <section><h3>If the desk doesn’t fill in time</h3><p>A firm price holds for 60 seconds. If the desk has not filled your deposit by then, it is still yours: take it back from Positions, or it comes back to you automatically.</p></section>
    <section><h3>If no fixing arrives</h3><p>If the vault has not settled 24 hours after the date, anyone can refund it: Earn returns your Bitcoin less the premium you already received, and Protect returns your premium.</p></section>
    <section><h3>For market makers</h3><p>Any desk can quote by running Sovereign’s open-source desk with its own key and Bitcoin. A page lists only the desks its operator pins, and every fill is announced in the clear so independent settlers can finish it.</p></section>
  </div>
`;
  return `
<section class="how-sec how-one" aria-labelledby="how-what">
  <h1 id="how-what" class="how-title">Bitcoin contracts settled on one signed price</h1>
  <p class="how-lede">Each position is a contract between you and a market-making desk, written on Bitcoin and priced from Deribit’s Bitcoin options. The same four rules hold for every one of them.</p>
  <div class="how-money" aria-label="What holds for every contract">
    <div><h3>Held by a contract, not by us</h3><p>Whatever you lock sits in a Bitcoin contract until the date, never in the desk’s account or ours.</p></div>
    <div><h3>Every payout is locked up front</h3><p>Before a contract opens, each side locks the most it could ever owe, so the money is already there.</p></div>
    <div><h3>One price decides the outcome</h3><p>The last signed DIA Bitcoin price inside the 60-second window starting at 08:00 UTC on the date (published about 90 seconds after). Swings before then can’t trigger margin calls or liquidations.</p></div>
    <div><h3>Paid out in Bitcoin, automatically</h3><p>Straight to your wallet. If no price arrives within 24 hours, both sides get their Bitcoin back.</p></div>
  </div>
  <p class="how-note">The desk’s price includes a spread of ${DESK_SPREAD_BPS / 100}% of the option’s fair value.</p>
  <button type="button" class="how-next" data-act="how-next" data-v="how-products">The contracts<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5.5l4 4 4-4"/></svg></button>
</section>
<section class="how-sec how-two how-products" id="how-products" aria-labelledby="how-products-title">
  <h2 id="how-products-title" class="how-title">Earn, protect, or trade hashprice</h2>
  <p class="how-lede">With Earn you lock Bitcoin and get paid today. With Protect you buy a dollar floor for your Bitcoin. With Hashprice you lock in or buy Bitcoin mining revenue per PH/s over a block range.</p>
  <div class="how-roles">
    <section class="card" id="how-earn"><h2>Earn: Sell your upside</h2><p>For Bitcoin holders who would sell higher anyway. Lock Bitcoin until a date and the desk pays you a premium today. At or below the cap all your Bitcoin comes back; above it, you receive the cap’s dollar value in Bitcoin.</p></section>
    <section class="card" id="how-underwrite"><h2>Earn: Sell downside protection</h2><p>For holders who expect Bitcoin to hold a level. Lock Bitcoin and be paid today for taking on the fall below a price you choose. At or above that price all your Bitcoin comes back; below it the desk takes Bitcoin from the contract as the price falls, all of it at half that price.</p></section>
    <section class="card" id="how-protect"><h2>Protect</h2><p>For holders and treasuries that need a floor in dollars. Pay once today and keep your Bitcoin in your wallet. If the price settles below your strike, the contract pays you in Bitcoin, down to the Protection Limit you chose.</p></section>
    <section class="card" id="how-hashprice"><h2>Hashprice positions</h2><p>For Bitcoin miners and desks trading Bitcoin-denominated hashprice over a block range. Each PH/s mints four leg tokens backed 100% by Bitcoin in a HashpricePosition contract—bundled into Protect revenue (shortCall + longPut) and Buy exposure (longCall + shortPut)—settling on realized sats per PH/s across difficulty, subsidy, and fees.</p></section>
  </div>
  <button type="button" class="how-next" data-act="how-next" data-v="how-settles">How it settles<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5.5l4 4 4-4"/></svg></button>
</section>
<section class="how-sec how-two" id="how-settles" aria-labelledby="how-settle-title">
  <h2 id="how-settle-title" class="how-title">How it settles</h2>
  <ol class="how-steps">
    <li><div class="pic" aria-hidden="true"><span class="tag">You</span><span class="arr">⇄</span><span class="tag">Desk</span></div><strong>The desk quotes, the page checks</strong><p>Your terms go to the desk as an encrypted request. Before showing a price, this page rebuilds both contracts from its own copy of the terms and drops any quote whose addresses, oracle or keys differ.</p></li>
    <li><div class="pic" aria-hidden="true"><span class="tag">Your deposit</span><span class="arr">+</span><span class="tag">Desk</span><span class="arr">→</span><span class="tag k">Vault</span></div><strong>One transaction opens it</strong><p>You send to a deposit contract that stays yours. The desk fills it in one transaction: for Earn it pays your premium and your Bitcoin enters the vault; for Protect it takes your premium and locks the most you can receive.</p></li>
    <li><div class="pic" aria-hidden="true"><span class="tag f">Oracle fixing</span><span class="arr">→</span><span class="outs"><span class="tag">You</span><span class="tag">Desk</span></span></div><strong>The fixing settles it</strong><p>At 08:00 UTC on the date, DIA’s signed BTC/USD price, countersigned by the oracle, goes into the vault. The vault checks both signatures and pays each side by the formula it was opened with. Anyone can submit it.</p></li>
  </ol>
${facts.replace('class="how-facts"', 'class="how-facts how-dk"')}  ${footerHtml().replace('class="site-foot"', 'class="site-foot how-dk"')}
</section>
<section class="how-sec how-two how-ph" aria-labelledby="how-refunds-title">
  <h2 id="how-refunds-title" class="how-title">Refunds, and who can quote</h2>
${facts}  ${footerHtml()}
</section>`;
}

// ---------------------------------------------------------------------------
// Staged flows: one question per step, then the deal and its firm price
// ---------------------------------------------------------------------------

function flowCtx(): Ctx {
  return {
    spot: state.spot,
    points: state.points,
    now: now(),
    balance: state.address ? state.balance : null,
    min: ACTIVE_PROFILE.collateralMin,
    max: ACTIVE_PROFILE.collateralMax,
    feedNote: state.feedNote,
    spotHtml: spotHtml(),
  };
}

function picksOf(flow: Flow): Picks {
  if (flow === "cap") return { amount: state.earn.amount, days: state.earn.days, near: state.earn.cap, far: 0 };
  const picked = flow === "carry" ? state.underwrite : state.protect;
  return { amount: picked.amount, days: picked.days, near: picked.strike, far: picked.limit };
}

function setAmount(flow: Flow, sats: bigint): void {
  if (flow === "cap") state.earn.amount = sats;
  else if (flow === "carry") state.underwrite.amount = sats;
  else state.protect.amount = sats;
}

function amountRangeError(flow: Flow): string {
  const live = liveFor(FLOW_PRODUCT[flow]);
  if (!live) return "";
  const c = live.terms.collateral;
  if (c < ACTIVE_PROFILE.collateralMin) return `Too small to quote: needs at least ${btc(ACTIVE_PROFILE.collateralMin)} locked.`;
  if (c > ACTIVE_PROFILE.collateralMax) return `Too large to quote: at most ${btc(ACTIVE_PROFILE.collateralMax)} can be locked.`;
  return "";
}

function simpleHtml(flow: Flow): string {
  const product = FLOW_PRODUCT[flow];
  const why = state.amountError || unquotable(liveFor(product));
  return simpleView(flow, picksOf(flow), flowCtx(), {
    chip: state.simpleChip,
    why,
    amountError: state.amountError || amountRangeError(flow),
    pastedAddress: Boolean(state.address && !state.pubkey),
    helpHtml: helpButton(product),
  });
}

/** Anchors the inline term popover to its active chip on desktop; phones use a CSS bottom sheet. */
function positionPopover(): void {
  const pop = app.querySelector<HTMLElement>("#sm-pop");
  if (!pop) return;
  if (matchMedia("(max-width: 700px)").matches) {
    pop.style.removeProperty("left");
    pop.style.removeProperty("top");
    pop.style.removeProperty("max-height");
    return;
  }
  const stage = pop.closest<HTMLElement>(".sm-stage");
  const chip = app.querySelector<HTMLElement>(`.sm-chip[data-v="${pop.dataset.chip ?? ""}"]`);
  if (!stage || !chip) return;
  const sr = stage.getBoundingClientRect();
  const cr = chip.getBoundingClientRect();
  const bar = document.querySelector<HTMLElement>(".bar")?.getBoundingClientRect().bottom ?? 69;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 16;
  const gap = 10;
  pop.style.left = "0px";
  pop.style.top = "0px";
  pop.style.removeProperty("max-height");
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  const minLeft = pad - sr.left;
  const maxLeft = Math.max(minLeft, vw - pad - pw - sr.left);
  const left = Math.max(minLeft, Math.min(cr.left - sr.left, maxLeft));
  const below = vh - cr.bottom - gap - pad;
  const above = cr.top - bar - gap - pad;
  let top = cr.bottom - sr.top + gap;
  let maxH = below;
  if (ph > below && above > below) {
    maxH = above;
    top = Math.max(bar + pad, cr.top - gap - Math.min(ph, above)) - sr.top;
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  if (ph > maxH && maxH >= 160) pop.style.maxHeight = `${Math.floor(maxH)}px`;
}

/** Updates everything around the focused BTC input inside the Simple amount popover without disturbing the caret. */
function patchSimpleAmount(flow: Flow): void {
  const fresh = document.createElement("div");
  fresh.innerHTML = simpleHtml(flow);
  for (const selector of [".sm-sentence", ".sm-quote", ".sm-presets", "[data-amt-usd]", "[data-amt-err]"]) {
    const from = fresh.querySelector(selector);
    const to = app.querySelector(selector);
    if (from && to) to.innerHTML = from.innerHTML;
  }
  if (state.amountError) {
    const usdHint = app.querySelector("[data-amt-usd]");
    if (usdHint) usdHint.textContent = "";
  }
  positionPopover();
}

/** The deal page for a product: the last step of its flow, or Upside's own. */
function dealHref(product: Product): string {
  if (product === "upside") return "#/upside/deal";
  return flowHref(product === "earn" ? "cap" : product === "underwrite" ? "carry" : "protect", "deal");
}

function dealModel(r: Review, backHref?: string): Deal {
  const t = now();
  const q = r.quote;
  const firm = q !== null && q.validUntil > t && q.deadline > t;
  return {
    product: r.product,
    terms: r.terms,
    indicative: r.indicative,
    spotCents: r.spotCents,
    now: t,
    agreed: r.agreed,
    quoting: r.quoting,
    note: r.note,
    canQuote: rfqReady(),
    connected: Boolean(state.address),
    pastedAddress: Boolean(state.address && !state.pubkey),
    firm: firm && q
      ? {
          desk: q.desk,
          premium: BigInt(q.premium),
          sendSats: BigInt(q.sendSats),
          until: Math.min(q.validUntil, q.deadline),
          keyMismatch: Boolean(state.pubkey && (q.userPubkey !== state.pubkey || q.keyUnverified)),
        }
      : null,
    lapsed: q !== null && !firm,
    part: state.dealPart,
    backHref,
  };
}

/**
 * The deal keeps the terms it opened with, so a price that moves while the
 * person reads does not move the deal under them. Leaving the page drops it.
 */
function dealPage(product: Product, backHref: string): string {
  let r = state.review;
  if (!r || r.product !== product) {
    const live = liveFor(product);
    const why = unquotable(live);
    if (!live || why) {
      state.review = null;
      return `<div class="st st-deal"><p class="st-take">${why}</p><p><a class="textbtn" href="${backHref}">Change your choices</a></p></div>`;
    }
    r = state.review = { product, terms: live.terms, indicative: live.premium, spotCents: live.spot, agreed: false, quoting: false, quote: null, note: "" };
  }
  return dealView(dealModel(r, backHref));
}

// ---------------------------------------------------------------------------
// Drawers: connecting a wallet, and the hashprice pool review
// ---------------------------------------------------------------------------

function connectHtml(): string {
  const current = state.address
    ? `<p class="sub">Connected: <span class="mono">${esc(shortAddress(state.address))}</span>. <button type="button" class="textbtn" data-act="disconnect">Disconnect</button></p>`
    : "";
  return `
<div class="scrim" data-act="close"></div>
<aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="ctitle">
  <button type="button" class="back" data-act="close">${BACK}Back</button>
  <div class="scroll">
    <h2 id="ctitle" class="h2">Connect your wallet</h2>
    <p class="sub">Premiums, payouts and returned deposits go to this wallet. Nothing is shared until you agree there.</p>
    ${current}
    <button type="button" class="btn wide" data-act="wallet-connect">Open wallet</button>
    <label class="paste">Or paste your wallet address
      <span class="field"><input class="mono" autocomplete="off" spellcheck="false" placeholder="${ACTIVE_PROFILE.hrp}1…" value="${esc(state.pasted)}" data-input="pasted"></span>
    </label>
    <p class="fine">A pasted address receives payouts and settles automatically. Recovering a position on your own, without any service, needs the wallet connected.</p>
    <p class="error" role="status">${esc(state.connectError)}</p>
    <button type="button" class="btn quiet sm" data-act="paste">Use this address</button>
    <p class="fine">No wallet yet? <a href="${esc(WALLET_URL)}" target="_blank" rel="noopener">Get one at ${esc(WALLET_URL.replace(/^https:\/\//, ""))}</a></p>
  </div>
</aside>`;
}

function poolReviewHtml(r: PoolReview): string {
  const pool = r.pool;
  const order = r.order;
  const spot = state.spot ?? state.pools?.spotCents ?? 0;
  const indUnit = unitBundlePrice(pool, r.side, r.action);
  const unitSats = order ? BigInt(order.unitPriceSats) : indUnit;
  const totalSats = order ? BigInt(order.totalSats) : unitSats !== null ? unitSats * BigInt(r.quantity) : null;
  const strikeSats = BigInt(pool.strikeSats);
  const collateralSats = BigInt(pool.collateralSats);
  const maxPayout = collateralSats * BigInt(r.quantity);
  const verb = r.action === "buy" ? "Buy" : "Sell";
  const label = bundleName(r.side);
  const legs = bundleLegsLabel(r.side);
  const firm = order !== null && order.status === "waiting" && order.deadline > now();

  const said = `${verb} <span class="term">${r.quantity} PH/s</span> of <span class="term">${label}</span> (${legs}) for blocks <span class="term">${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)}</span>.`;

  const verifyLabel = !pool.live
    ? "Awaiting desk float"
    : r.verified === true
      ? "Verified locally"
      : r.verified === false
        ? "Verification failed"
        : "Checking pool…";

  const ledger = [
    row("Position", `${label} (${legs})`),
    row("Hashrate", `${r.quantity} PH/s (1 unit = 1 PH/s)`),
    row("Block range", `${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)} (${pool.blockCount.toLocaleString("en-US")} blocks)`),
    row("Strike", `${btcShort(strikeSats)}/PH (${satsText(strikeSats)})`),
    row("Collateral cap", `${btcShort(collateralSats)}/PH (${satsText(collateralSats)})`),
    row("Max pool payout", `${btc(maxPayout)}`),
    row("Contract", verifyLabel),
    row(r.action === "buy" ? "You pay today" : "You receive today", totalSats === null ? "—" : btc(totalSats), "tot"),
  ].join("");

  const risk = r.action === "sell"
    ? `Selling ${r.quantity} PH/s of ${label} (${legs}) exchanges both leg tokens for ${totalSats !== null ? btc(totalSats) : "the desk’s bid"} today instead of holding to block ${blockNum(pool.endBlock)}. Send the exact quantity of both legs to the deposit address shown after confirming; the desk sends Bitcoin directly to your wallet.`
    : r.side === "short"
      ? `Each Protect revenue bundle (shortCall + longPut) pays ${btcShort(collateralSats)} minus realized hashprice per PH/s over blocks ${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)}, floored at zero above ${btcShort(collateralSats)}/PH. If difficulty falls or fees surge above the strike, the bundle pays less than you paid while your real rigs earn more.`
      : `Each Buy exposure bundle (longCall + shortPut) pays the exact Bitcoin 1 PH/s mines over blocks ${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)}, capped at ${btcShort(collateralSats)}/PH. If network difficulty rises or fees fall below your entry price, you receive less Bitcoin than you paid.`;

  const ack = r.action === "sell"
    ? `I understand I am selling ${r.quantity} PH/s of ${label} (${legs}) at the desk’s live bid and giving up their settlement payout at block ${blockNum(pool.endBlock)}.`
    : `I understand this 4-leg contract settles in Bitcoin on realized sats per PH/s across blocks ${blockNum(pool.startBlock)} → ${blockNum(pool.endBlock)} (difficulty, subsidy, and fees), capped at ${btcShort(collateralSats)}/PH.`;

  let statusLine = "";
  if (!pool.live) statusLine = "Pool deployment waits for desk float. Indicative terms only.";
  else if (r.verified === false) statusLine = `<span class="warn-note">${esc(r.verifyNote || "Pool contract verification failed.")}</span>`;
  else if (r.quoting) statusLine = "Asking the desk for a firm 60-second hashprice quote…";
  else if (order?.status === "filled") statusLine = `Filled · ${order.fillTxid ? txLink(order.fillTxid) : "settled to your wallet"}`;
  else if (order?.status === "minting") statusLine = "Deposit arrived. Minting 4-leg tokens and delivering your bundle…";
  else if (order?.status === "refunded") statusLine = `Deposit returned · ${order.refundTxid ? txLink(order.refundTxid) : "back in your wallet"}`;
  else if (firm && order) {
    statusLine = r.action === "buy"
      ? `Firm quote: <b class="mono">${btc(BigInt(order.totalSats))}</b> · holds for <span class="mono" data-until="${order.deadline}">${clock(order.deadline - now())}</span>`
      : `Firm bid: <b class="mono">${btc(BigInt(order.totalSats))}</b> · send <b class="mono">${order.quantity}</b> of both legs to <span class="mono">${esc(shortAddress(order.payAddress))}</span> within <span class="mono" data-until="${order.deadline}">${clock(order.deadline - now())}</span>`;
  } else if (r.note) statusLine = r.noteTone === "info" ? esc(r.note) : `<span class="warn-note">${esc(r.note)}</span>`;
  else if (order) statusLine = "That quote lapsed. Ask again for a fresh 60-second price.";
  else statusLine = r.agreed ? "" : "Tick the box to ask the desk for a firm 60-second quote.";

  let button = "";
  if (!pool.live) button = `<button type="button" class="btn grow" disabled>Awaiting desk float</button>`;
  else if (r.verified === false) button = `<button type="button" class="btn grow" disabled>Pool verification failed</button>`;
  else if (!state.address) button = `<button type="button" class="btn grow" data-act="connect">Connect wallet</button>`;
  else if (order?.status === "filled") button = `<button type="button" class="btn grow" data-act="close">Done</button>`;
  else if (firm && order && r.agreed && r.action === "buy") button = `<button type="button" class="btn grow" data-act="hpSend">Send ${btc(BigInt(order.totalSats))} from your wallet</button>`;
  else if (firm && order && r.agreed && r.action === "sell") button = `<button type="button" class="btn grow" disabled>Waiting for ${order.quantity} PH/s bundle at deposit address</button>`;
  else if (r.agreed && !r.quoting) button = `<button type="button" class="btn grow" data-act="hpAsk">Ask for a firm price</button>`;
  else button = `<button type="button" class="btn grow" disabled>${r.action === "buy" ? "Confirm and buy bundle" : "Confirm and sell bundle"}</button>`;

  const sellDepositBlock = firm && order && r.action === "sell"
    ? `<div class="rows">${row("Send bundle to", esc(order.payAddress))}${row("Leg 1 ID", esc(order.assetIds[0]))}${row("Leg 2 ID", esc(order.assetIds[1]))}${row("Quantity each", `${order.quantity} unit${order.quantity === "1" ? "" : "s"}`)}</div>`
    : "";

  const details = pool.live
    ? `<details class="more"><summary>4-leg HashpricePosition details</summary>
        <dl class="dl mono">
          <dt>Pool</dt><dd>${esc(pool.poolAddress ?? "—")}</dd>
          <dt>Control ID</dt><dd>${esc(pool.ctrlId ?? "—")}</dd>
          <dt>Long Call</dt><dd>${esc(pool.longCallId ?? "—")}</dd>
          <dt>Short Call</dt><dd>${esc(pool.shortCallId ?? "—")}</dd>
          <dt>Long Put</dt><dd>${esc(pool.longPutId ?? "—")}</dd>
          <dt>Short Put</dt><dd>${esc(pool.shortPutId ?? "—")}</dd>
          <dt>Oracle key</dt><dd>${esc(pool.oraclePubkey ?? "—")}</dd>
          <dt>PULSE key</dt><dd>${esc(pool.pulseKey ?? "—")}</dd>
          <dt>Pool pot</dt><dd>${btc(BigInt(pool.potSats))} (${pool.issuedUnits} PH/s)</dd>
          <dt>Desk inventory</dt><dd>${pool.deskShortUnits} Protect · ${pool.deskLongUnits} Exposure</dd>
        </dl>
      </details>`
    : "";

  return `
<div class="scrim" data-act="close"></div>
<aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="hpsaid">
  <button type="button" class="back" data-act="close">${BACK}Change</button>
  <div class="scroll">
    <p id="hpsaid" class="said">${said}</p>
    <h2 class="h2">${r.action === "buy" ? "You pay today" : "You receive today"} <span class="mono accent">${totalSats === null ? "—" : btc(totalSats)}</span></h2>
    <p class="sub">${totalSats !== null && spot > 0 ? `${usd(usdOf(totalSats, spot))} at ${price(spot)}. ${order ? "Firm 60s desk quote" : "Indicative until the desk confirms"}.` : "Bitcoin-denominated hashprice quote."}</p>
    <div class="rows">${ledger}</div>
    ${sellDepositBlock}
    <p class="riskbox">${risk}</p>
    ${details}
  </div>
  <div class="stick">
    <label class="check"><input type="checkbox" data-act="hpAgree"${r.agreed ? " checked" : ""}><span>${ack}</span></label>
    <div class="foot">${button}</div>
    <p class="firm-line" role="status">${statusLine}</p>
  </div>
</aside>`;
}

type OverlayKind = "" | "connect" | "review" | "pool";
let lastOverlayKind: OverlayKind = "";

function renderOverlay(resetScroll = false): void {
  const kind: OverlayKind = state.connect ? "connect" : state.reviewDrawer && state.review ? "review" : state.poolReview ? "pool" : "";
  const same = kind !== "" && kind === lastOverlayKind;
  const prevScroll = same && !resetScroll ? (overlay.querySelector<HTMLElement>(".drawer .scroll")?.scrollTop ?? 0) : 0;
  const termsOpen = same && kind === "review" && Boolean(overlay.querySelector<HTMLDetailsElement>(".sm-drawer details.more")?.open);
  lastOverlayKind = kind;

  if (kind === "connect") overlay.innerHTML = connectHtml();
  else if (kind === "review" && state.review) overlay.innerHTML = simpleDrawerHtml(dealModel(state.review), { noAnim: same });
  else if (kind === "pool" && state.poolReview) overlay.innerHTML = poolReviewHtml(state.poolReview);
  else overlay.innerHTML = "";

  if (same && kind !== "review") {
    overlay.querySelector(".scrim")?.classList.add("no-anim");
    overlay.querySelector(".drawer")?.classList.add("no-anim");
  }
  if (termsOpen) {
    const det = overlay.querySelector<HTMLDetailsElement>(".sm-drawer details.more");
    if (det) det.open = true;
  }
  if (kind === "review") drawOverlayCharts();
  if (prevScroll > 0) {
    const scroller = overlay.querySelector<HTMLElement>(".drawer .scroll");
    if (scroller) scroller.scrollTop = prevScroll;
  }
  const id = route().id;
  document.body.classList.toggle("locked", kind !== "" || Boolean(route().name === "positions" && id && find(id)));
}

function refreshReviewUi(resetScroll = false): void {
  if (state.reviewDrawer && state.review) renderOverlay(resetScroll);
  else render();
}

/** From a term sheet to its deal. */
function openReview(product: Product): void {
  const live = liveFor(product);
  if (!live || unquotable(live)) return;
  state.reviewDrawer = false;
  location.hash = dealHref(product);
}

/** From Simple mode into its slide-over checkout drawer, keeping the composed sentence behind it. */
function openSimpleReview(flow: Flow): void {
  const product = FLOW_PRODUCT[flow];
  const live = liveFor(product);
  if (!live || state.amountError || unquotable(live)) return;
  quoteGen++;
  const hadChip = state.simpleChip !== null;
  state.simpleChip = null;
  state.amountError = "";
  state.review = { product, terms: live.terms, indicative: live.premium, spotCents: live.spot, agreed: false, quoting: false, quote: null, note: "" };
  state.reviewDrawer = true;
  state.poolReview = null;
  state.connect = false;
  if (hadChip) render();
  else renderOverlay(true);
  overlay.querySelector<HTMLElement>(".back")?.focus();
}

function openPoolReview(mode: HashpriceMode): void {
  const pool = selectedPool();
  if (!pool) return;
  const r: PoolReview = {
    pool,
    side: bundleSideFor(mode),
    action: state.hashprice.action,
    quantity: state.hashprice.ph,
    agreed: false,
    quoting: false,
    order: null,
    note: "",
    verified: pool.live ? null : false,
    verifyNote: pool.live ? "" : "Pool awaits desk float.",
  };
  state.poolReview = r;
  state.review = null;
  state.reviewDrawer = false;
  state.connect = false;
  renderOverlay();
  overlay.querySelector<HTMLElement>(".back")?.focus();
  if (pool.live) {
    void sessionKeys()
      .then((keys) => {
        if (state.poolReview !== r) return;
        const check = verifyPoolContract(pool, keys);
        r.verified = check.ok;
        r.verifyNote = check.reason ?? "";
        renderOverlay();
      })
      .catch(() => {
        if (state.poolReview !== r) return;
        r.verified = false;
        r.verifyNote = "Could not fetch server keys to verify the pool contract.";
        renderOverlay();
      });
  }
}

/** Close the connect drawer first, then the Simple checkout drawer or pool review under it. */
function closeOverlay(): void {
  let refocusSimple = false;
  if (state.connect) {
    state.connect = false;
    state.connectError = "";
  } else if (state.reviewDrawer) {
    quoteGen++;
    state.reviewDrawer = false;
    state.review = null;
    refocusSimple = true;
  } else {
    state.poolReview = null;
  }
  renderOverlay();
  if (refocusSimple) app.querySelector<HTMLElement>('[data-act="simpleReview"]')?.focus();
}

async function askPoolQuote(): Promise<void> {
  const r = state.poolReview;
  if (!r || !r.agreed || r.quoting || !state.address || !r.pool.live || r.verified === false) return;
  const gen = ++quoteGen;
  r.quoting = true;
  r.order = null;
  r.note = "";
  renderOverlay();
  const got = await requestPoolOrder({
    poolId: r.pool.id,
    side: r.side,
    action: r.action,
    quantity: r.quantity,
    userAddress: state.address,
  });
  if (gen !== quoteGen || state.poolReview !== r) return;
  if (got.ok) {
    r.order = got.order;
    state.poolOrders = [got.order, ...state.poolOrders.filter((o) => o.orderId !== got.order.orderId)];
  } else {
    r.note = got.error;
    r.noteTone = "warn";
  }
  r.quoting = false;
  renderOverlay();
}

function openPoolOrderWallet(order: ClientPoolOrder): void {
  const baseParams: Record<string, string> = { flow: "send", position: `pool:${order.orderId}` };
  if (!callbackAllowed(pageCallback(location.href, { ...baseParams, popup: "1" }))) {
    state.notice = "The wallet only returns to an https page, or to localhost.";
    render();
    return;
  }
  const nonce = remember(`pool:${order.orderId}`);
  if (!nonce) {
    state.notice = "This browser is not keeping the wallet’s return. Try again in a moment.";
    render();
    return;
  }
  const params: Record<string, string> = { ...baseParams, nonce };
  const back = pageCallback(location.href, { ...params, popup: "1" });
  const request = paymentUri(order.payAddress, BigInt(order.totalSats));
  const url = walletAppUrl(WALLET_URL, "send", back, request);
  try {
    walletWindow?.close();
  } catch {
    // Already closed.
  }
  walletWindow = window.open(url, "_blank");
  if (!walletWindow) {
    location.assign(walletAppUrl(WALLET_URL, "send", pageCallback(location.href, params), request));
  }
}

async function askQuote(): Promise<void> {
  const r = state.review;
  if (!r || !r.agreed || r.quoting || !state.address || !rfqReady()) return;
  const gen = ++quoteGen;
  r.quoting = true;
  r.quote = null;
  r.note = "";
  refreshReviewUi();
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
  refreshReviewUi(Boolean(r.quote));
  if (!state.reviewDrawer) window.scrollTo(0, 0);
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
  state.reviewDrawer = false;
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
 * What this page asked the wallet for, bound to a random 128-bit callback nonce
 * and kept for ten minutes. localStorage, not sessionStorage, so a return that
 * lands in a fresh tab (a mobile browser, or a wallet that severs the opener)
 * can still match it while rejecting unsolicited cross-site callback links.
 */
function remember(value: string): string {
  try {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(WALLET_ASK, JSON.stringify({ value, nonce, at: Date.now() }));
    return nonce;
  } catch {
    return "";
  }
}

function recall(nonce?: string): string {
  try {
    const raw = localStorage.getItem(WALLET_ASK);
    const ask = raw ? (JSON.parse(raw) as { value?: unknown; nonce?: unknown; at?: unknown }) : null;
    if (!ask || typeof ask.value !== "string" || typeof ask.at !== "number") {
      localStorage.removeItem(WALLET_ASK);
      return "";
    }
    if (Date.now() - ask.at >= 10 * 60_000) {
      localStorage.removeItem(WALLET_ASK);
      return "";
    }
    if (typeof ask.nonce !== "string" || !ask.nonce || nonce !== ask.nonce) {
      return "";
    }
    localStorage.removeItem(WALLET_ASK);
    return ask.value;
  } catch {
    return "";
  }
}

function openWallet(p?: Position): void {
  const baseParams: Record<string, string> = p ? { flow: "send", position: p.rfqId } : { flow: "connect" };
  if (!callbackAllowed(pageCallback(location.href, { ...baseParams, popup: "1" }))) {
    say(p, "The wallet only returns to an https page, or to localhost.");
    return;
  }
  const nonce = remember(p ? p.rfqId : "connect");
  if (!nonce) {
    say(p, "This browser is not keeping the wallet’s return. Try again in a moment.");
    return;
  }
  const params: Record<string, string> = { ...baseParams, nonce };
  const back = pageCallback(location.href, { ...params, popup: "1" });
  const request = p ? p.uri || paymentUri(p.intentAddress, BigInt(p.sendSats)) : undefined;
  const url = walletAppUrl(WALLET_URL, p ? "send" : "connect", back, request);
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
      if (state.poolReview?.agreed) void askPoolQuote();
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
    if (pending.startsWith("pool:")) {
      if (state.poolReview) {
        state.poolReview.note = "Your wallet didn’t send the Bitcoin. Try again while the quote holds.";
        state.poolReview.noteTone = "warn";
        renderOverlay();
      } else {
        say(undefined, "Your wallet didn’t send the Bitcoin. Try again while the quote holds.");
      }
      return;
    }
    say(find(pending), "Your wallet didn’t send the Bitcoin. Try again while the price holds.");
    return;
  }
  if (handoff.kind === "sent" && handoff.positionId === pending) {
    if (pending.startsWith("pool:")) {
      if (state.poolReview) {
        state.poolReview.note = "Payment sent from your wallet. Waiting for desk token delivery…";
        state.poolReview.noteTone = "info";
        renderOverlay();
      }
      void refreshPoolAccount();
      return;
    }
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
  if (handoff && handoff.kind !== "none") applyHandoff(handoff, recall(handoff.nonce));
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
    applyHandoff(handoff, recall(handoff.nonce));
  }
  return false;
}

let recovery: { close(): void } | null = null;

function setAddress(address: string, pubkey: string): void {
  state.address = address;
  state.pubkey = pubkey;
  state.balance = null;
  state.poolHoldings = [];
  state.poolOrders = [];
  recovery?.close();
  recovery = null;
  if (!address) return;
  void refreshBalance();
  void refreshPoolAccount();
  try {
    const script = pkScriptOf(address);
    recovery = watchMyPositions(script, (a) => recover(a, { address, pubkey, pkScript: script }), pubkey);
  } catch {
    recovery = null;
  }
}

function recover(a: OptionPosition, user: { address: string; pubkey: string; pkScript: string }): void {
  const res = recoverAnnouncement(state.positions, a, user);
  if (!res.updated) return;
  state.positions = res.positions;
  persist();
  if (res.added) startWatch(true);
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
  return watchRowFor(p, p.intentAddress ? () => registerIntent(p) : undefined);
}

function apply(p: Position, u: ChainUpdate): void {
  const res = applyUpdate(p, u, now(), checkMisses.get(p.rfqId) ?? 0);
  if (res.action === "drop") {
    checkMisses.delete(p.rfqId);
    state.positions = state.positions.filter((x) => x !== p);
    persist();
    render();
    return;
  }
  if (res.action === "noop") {
    if (res.missCount > 0) checkMisses.set(p.rfqId, res.missCount);
    else checkMisses.delete(p.rfqId);
    return;
  }
  checkMisses.delete(p.rfqId);
  if (res.needsReboard && !reboarding.has(p.rfqId)) {
    reboarding.add(p.rfqId);
    void reboardVault(res.position).catch(() => reboarding.delete(p.rfqId));
  }
  if (res.changed) {
    Object.assign(p, res.position);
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
  return state.positions.filter((p) => isWatched(p, t));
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

async function settleNow(p: Position, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Settling";
  try {
    const out = await settleVault(p);
    if (out.result === "waiting") {
      state.status[p.rfqId] = `Not ready to settle yet: ${out.reason}. Try again in a moment.`;
    } else if (out.result === "mismatch") {
      state.status[p.rfqId] = "Oracle fixing key does not match this vault.";
    } else {
      state.status[p.rfqId] = "";
    }
    apply(p, await readPosition(watchRow(p)));
  } catch (err) {
    state.status[p.rfqId] = explainError("settle", err);
  }
  render();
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

async function refreshPoolAccount(): Promise<void> {
  const address = state.address;
  if (!address) return;
  const catalog = activePoolCatalog();
  const [orders, holdings] = await Promise.all([
    fetchPoolOrders(address),
    catalog ? fetchWalletPoolHoldings(address, catalog.pools) : Promise.resolve([]),
  ]);
  if (state.address !== address) return;
  state.poolOrders = orders;
  state.poolHoldings = holdings;
  if (state.poolReview?.order) {
    const updated = orders.find((o) => o.orderId === state.poolReview!.order!.orderId);
    if (updated) {
      state.poolReview.order = updated;
      renderOverlay();
    }
  }
  const r = route();
  if (r.name === "positions" && !r.id) render();
}

async function refreshFeeds(): Promise<void> {
  const [spot, points, catalog, hp] = await Promise.allSettled([
    btcUsdCents(AbortSignal.timeout(8_000)),
    fetchSurface(),
    fetchPoolCatalog(),
    fetchOracleHashprice(),
  ]);
  let changed = false;
  let spotMoved = false;
  if (spot.status === "fulfilled" && spot.value) {
    const cents = Number(spot.value);
    if (state.spot === null || Math.abs(cents - state.spot) / state.spot > 0.0005) {
      spotMoved = state.spot !== null;
      state.spot = cents;
      changed = true;
    }
  }
  if (points.status === "fulfilled") {
    if (!state.points) changed = true;
    state.points = points.value;
  }
  if (hp.status === "fulfilled" && hp.value) {
    if (
      !state.networkHashprice ||
      state.networkHashprice.satsPerPhDay !== hp.value.satsPerPhDay ||
      state.networkHashprice.blockHeight !== hp.value.blockHeight
    ) changed = true;
    state.networkHashprice = hp.value;
  }
  if (catalog.status === "fulfilled" && catalog.value) {
    const prevKey = state.pools?.pools.map((p) => `${p.id}:${p.live}:${p.estimatedHashprice}:${p.potSats}`).join("|") ?? "";
    const nextKey = catalog.value.pools.map((p) => `${p.id}:${p.live}:${p.estimatedHashprice}:${p.potSats}`).join("|");
    if (prevKey !== nextKey) changed = true;
    state.pools = catalog.value;
    if (catalog.value.hashprice) state.networkHashprice = catalog.value.hashprice;
    if (state.spot === null && catalog.value.spotCents) {
      state.spot = catalog.value.spotCents;
      changed = true;
    }
  }
  if (state.address && (route().name === "hashprice" || route().name === "positions" || state.poolReview?.order)) {
    void refreshPoolAccount();
  }
  const note = state.spot === null ? "Bitcoin’s price is unavailable right now" : state.points ? "" : "Deribit’s option prices are unavailable right now";
  if (note !== state.feedNote) changed = true;
  state.feedNote = note;
  const r = route();
  if (changed && r.name !== "how" && (r.name !== "positions" || r.id)) {
    const typing = document.activeElement instanceof HTMLInputElement && document.activeElement.dataset.input === "amount";
    const f = activeFlow(r);
    if (typing && f) {
      patchSimpleAmount(f);
      const spot = app.querySelector<HTMLElement>(".head-meta .spot");
      if (spot) spot.outerHTML = spotHtml();
    } else if (!state.reviewDrawer) {
      render();
    } else {
      // Keep the frozen checkout drawer undisturbed; update the spot line behind it.
      const spot = app.querySelector<HTMLElement>(".head-meta .spot");
      if (spot) spot.outerHTML = spotHtml();
    }
  }
  if (spotMoved) flashSpot();
}

/** Light the price for a moment when it moves, so a new quote reads as live. */
function flashSpot(): void {
  app.querySelectorAll<HTMLElement>(".spot b").forEach((node) => {
    node.classList.remove("tick");
    void node.offsetWidth;
    node.classList.add("tick");
    window.setTimeout(() => node.classList.remove("tick"), 1200);
  });
}

// ---------------------------------------------------------------------------
// Render and events
// ---------------------------------------------------------------------------

/** Charts are drawn at their real size: beside the term sheet the card grows
 *  until it ends level with the sheet or the bottom of the screen. */
function chartHeight(host: HTMLElement, W: number): number {
  const vh = window.innerHeight;
  if (host.dataset.chart === "review") {
    return Math.round(Math.max(150, Math.min(W * 0.44, vh * 0.28, 215)));
  }
  if (host.dataset.chart === "sheet") {
    // in a position's drawer the chart takes the height its card leaves it
    if (host.closest(".psheet-chart") && host.clientHeight > 0) return Math.round(Math.max(120, Math.min(host.clientHeight, 560)));
    return Math.round(Math.max(190, Math.min(W * 0.58, vh * 0.38, 300)));
  }
  const card = host.closest<HTMLElement>(".fit");
  if (card && matchMedia("(min-width: 1024px)").matches) {
    const rest = card.offsetHeight - host.offsetHeight;
    const bar = document.querySelector<HTMLElement>(".bar")?.offsetHeight ?? 70;
    const main = card.parentElement?.querySelector<HTMLElement>(".split-main");
    const level = main ? main.offsetHeight - rest : 260;
    const onScreen = vh - bar - 24 - rest;
    // Level with the term sheet and its scenarios, never past the screen, never a sliver.
    return Math.round(Math.max(vh < 760 ? 90 : 120, Math.min(level, onScreen, W * 1.1)));
  }
  // a paged term sheet on a phone: the chart takes what its screen has left
  const screen = parseFloat(host.closest<HTMLElement>(".ts-paged")?.style.getPropertyValue("--ts-screen") ?? "");
  if (card && screen > 0) {
    const rest = card.offsetHeight - host.offsetHeight;
    return Math.round(Math.max(84, Math.min(W * 0.55, screen - 24 - rest)));
  }
  if (W < 520) return Math.round(Math.max(150, Math.min(W * 0.55, vh * 0.28)));
  return Math.round(Math.max(170, Math.min(W * 0.36, vh * 0.3, 260)));
}

/**
 * On desktop the term sheet fills the screen without running past it. It
 * starts with every line shown; while the page is too tall, lines give way
 * one at a time (the lede first, since the title's helper repeats it, then
 * the row notes from the bottom up), then the rows close up, then the tight
 * levels. Whatever height
 * is left over goes back into the rows as air, so a tall window gets a
 * roomier sheet and a taller chart rather than an empty band at the bottom.
 */
function fitTermSheet(): void {
  const main = document.getElementById("main");
  if (!main || !document.querySelector(".ts-col") || !matchMedia("(min-width: 1024px)").matches) {
    main?.classList.remove("fitting", "snug", "tight-1", "tight-2");
    main?.style.removeProperty("--air");
    for (const el of main?.querySelectorAll(".gone") ?? []) el.classList.remove("gone");
    drawChartsOnce();
    pageTermSheet();
    return;
  }
  main.classList.remove("tight-1", "tight-2", "snug");
  main.classList.add("fitting");
  main.style.removeProperty("--air");
  for (const el of main.querySelectorAll(".gone")) el.classList.remove("gone");
  // The page itself has to fit; the footer below it is reached by scrolling.
  const fits = () => main.getBoundingClientRect().bottom + window.scrollY <= window.innerHeight;
  drawChartsOnce();
  const [lede, ...notes] = main.querySelectorAll<HTMLElement>(".home-head .lede, .ts-row:not(.first) p.ts-d");
  const lines = [lede, ...notes.reverse()].filter(Boolean);
  const steps: Array<() => void> = [
    ...lines.map((el) => () => el.classList.add("gone")),
    () => main.classList.add("snug"),
    () => main.classList.add("tight-1"),
    () => main.classList.add("tight-2"),
  ];
  for (const step of steps) {
    if (fits()) break;
    step();
    drawChartsOnce();
  }
  if (!fits()) return;
  // A late step can free more than it needed to: bring lines back, the most useful first.
  for (const el of lines.filter((l) => l.classList.contains("gone")).reverse()) {
    el.classList.remove("gone");
    drawChartsOnce();
    if (!fits()) {
      el.classList.add("gone");
      drawChartsOnce();
    }
  }
  // Leftover height goes back into the rows, as long as the chart can stay level with them.
  const col = main.querySelector<HTMLElement>(".ts-col");
  const side = main.querySelector<HTMLElement>(".split-side.fit");
  if (!col || !side) return;
  const gap = () => col.getBoundingClientRect().bottom - side.getBoundingClientRect().bottom;
  const gap0 = Math.max(2, gap());
  const rows = main.querySelectorAll(".ts-row").length;
  const spare = window.innerHeight - col.getBoundingClientRect().bottom - Math.max(16, parseFloat(getComputedStyle(main).paddingBottom));
  for (let air = Math.min(14, Math.floor(spare / (2 * rows))); air > 0; air -= 1) {
    main.style.setProperty("--air", `${air}px`);
    drawChartsOnce();
    if (fits() && gap() <= gap0) return;
  }
  main.style.removeProperty("--air");
  drawChartsOnce();
}

/**
 * The staged steps follow the same rule as the term sheets: on a desktop
 * window a step fits the screen without scrolling. Their spacing already
 * follows the window's height; when a short window still runs over, the
 * spacing closes up, then secondary lines give way, then a deal's outcomes sit
 * abreast and its summary of the risks gives way to the acknowledgment
 * (.st-fit-1 to .st-fit-4 in brand.css); the type never shrinks. Phones
 * follow the same rule against the space between the bar and the tab bar.
 * Past that the page scrolls, as a tablet's single column does.
 */
const STAGED_FIT = ["st-fit-1", "st-fit-2", "st-fit-3", "st-fit-4"];

function fitStaged(): void {
  const main = document.getElementById("main");
  main?.classList.remove(...STAGED_FIT);
  drawChartsOnce();
  if (!main) return;
  const phone = matchMedia("(max-width: 700px)").matches;
  if (!phone && !matchMedia("(min-width: 1024px)").matches) return;
  const first = main.querySelector<HTMLElement>(".st-cols, .st-start");
  if (!first) return;
  const fits = phone
    ? () => document.documentElement.scrollHeight <= window.innerHeight
    : () => first.getBoundingClientRect().bottom + window.scrollY + 16 <= window.innerHeight;
  // a page eases up into place as it opens, which would read as overflow
  if (phone) main.classList.add("measuring");
  for (const level of STAGED_FIT) {
    if (fits()) break;
    main.classList.add(level);
    drawChartsOnce();
  }
  main.classList.remove("measuring");
}

/** The small viewport height, the height with the browser's own bars showing, which stays put while they slide away. */
function smallViewportHeight(): number {
  let probe = document.getElementById("svh-probe");
  if (!probe) {
    probe = document.createElement("div");
    probe.id = "svh-probe";
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "position:fixed;top:0;left:0;width:0;height:100vh;height:100svh;visibility:hidden;pointer-events:none";
    document.body.append(probe);
  }
  return Math.min(window.innerHeight, probe.getBoundingClientRect().height);
}

/**
 * On a phone the term sheet reads one screen at a time. Its rows are packed, in
 * order, into screens that each fit between the bar and the sticky button at the
 * bottom (the first one under the page title), and each screen is its own card
 * that the page snaps to, with what you receive and the chart as the last one.
 * Repacked only when the sheet is new or the phone turns, not as the browser's
 * own bars slide in and out.
 */
function pageTermSheet(): void {
  const main = document.getElementById("main");
  const sheet = main?.querySelector<HTMLElement>(".card.ts");
  if (!main || !sheet) return;
  const phone = matchMedia("(max-width: 700px)").matches;
  const height = smallViewportHeight();
  const key = phone ? `${window.innerWidth}x${height}` : "";
  if (sheet.dataset.paged === key) return;
  for (const sec of [...sheet.querySelectorAll(":scope > .ts-sec")]) sec.replaceWith(...(sec.firstElementChild?.childNodes ?? []));
  const side = main.querySelector<HTMLElement>(".ts-split > .split-side");
  side?.style.removeProperty("margin-bottom");
  main.style.removeProperty("--ts-screen");
  for (const el of main.querySelectorAll(".home-head .lede.gone")) el.classList.remove("gone");
  sheet.dataset.paged = key;
  main.classList.toggle("ts-paged", phone);
  main.classList.remove("ts-short");
  if (!phone) return;

  const bar = document.querySelector<HTMLElement>(".bar")?.getBoundingClientRect().height ?? 0;
  const act = main.querySelector<HTMLElement>(".home-act")?.getBoundingClientRect().height ?? 0;
  const nav = document.querySelector<HTMLElement>(".nav");
  const tabbar = nav && getComputedStyle(nav).position === "fixed" ? nav.getBoundingClientRect().height : 0;
  const screen = Math.floor(height - bar - act - tabbar);
  main.style.setProperty("--ts-bar", `${Math.round(bar)}px`);
  // a short phone closes up the card that shows what you receive, and the trade-off's helper lines
  main.classList.toggle("ts-short", screen < 430);
  const rows = [...sheet.children].filter((el): el is HTMLElement => el.classList.contains("ts-row"));
  const gap = 12;
  const top = () => sheet.getBoundingClientRect().top + window.scrollY - bar;
  // On a short phone the title's lede, which its help button repeats, gives way so the first row fits under it.
  const lede = main.querySelector<HTMLElement>(".home-head .lede");
  if (lede && rows[0] && top() + rows[0].getBoundingClientRect().height + 2 > screen - gap) lede.classList.add("gone");
  const above = top();
  const groups: HTMLElement[][] = [];
  let room = screen - above - gap;
  let used = 0;
  for (const row of rows) {
    const h = row.getBoundingClientRect().height + 2;
    if (groups.length && used + h > room) {
      groups.push([]);
      room = screen - 2 * gap;
      used = 0;
    } else if (!groups.length) groups.push([]);
    groups[groups.length - 1].push(row);
    used += h;
  }
  groups.forEach((group, i) => {
    const sec = document.createElement("div");
    sec.className = "ts-sec";
    sec.style.minHeight = `${i === 0 ? screen - above : screen}px`;
    const box = document.createElement("div");
    box.className = "card ts-box";
    sec.append(box);
    group[0].before(sec);
    box.append(...group);
  });
  if (!side) return;
  main.style.setProperty("--ts-screen", `${screen}px`);
  drawChartsOnce();
  side.style.marginBottom = `${Math.max(gap, screen - gap - side.getBoundingClientRect().height)}px`;
}

const SIMPLE_FIT = ["sm-fit-1", "sm-fit-2", "sm-fit-3"];

function fitSimple(): void {
  const main = document.getElementById("main");
  if (!main) return;
  main.classList.remove(...SIMPLE_FIT);
  const phone = matchMedia("(max-width: 700px)").matches;
  const sm = main.querySelector<HTMLElement>(".sm");
  if (!sm) return;
  if (!phone && !matchMedia("(min-width: 1024px)").matches) {
    positionPopover();
    return;
  }
  const fits = phone
    ? () => document.documentElement.scrollHeight <= window.innerHeight
    : () => sm.getBoundingClientRect().bottom + window.scrollY + 16 <= window.innerHeight;
  if (phone) main.classList.add("measuring");
  for (const level of SIMPLE_FIT) {
    if (fits()) break;
    main.classList.add(level);
  }
  main.classList.remove("measuring");
  positionPopover();
}

function drawCharts(): void {
  if (document.querySelector(".ts-col")) fitTermSheet();
  else if (document.querySelector(".sm")) fitSimple();
  else if (document.querySelector(".st, .st-start")) fitStaged();
  else drawChartsOnce();
  drawOverlayCharts();
}

/**
 * Lets a value chart be read at any price: the pointer, a finger dragging across
 * it, or the arrow keys once it has focus move a marker along both lines and show
 * what each is worth there. It starts from today's price.
 */
function attachScrub(host: HTMLElement, terms: OptionTerms, premium: bigint, spotCents: number, premiumSpotCents = spotCents): void {
  const svg = host.querySelector<SVGSVGElement>("svg.ch");
  const marker = svg?.querySelector<SVGGElement>(".scrub");
  if (!svg || !marker) return;
  const f = (key: string) => Number(svg.dataset[key]);
  const [x0, x1, left, right, top, bottom, yMin, yMax] = ["x0", "x1", "left", "right", "top", "bottom", "ymin", "ymax"].map(f) as [number, number, number, number, number, number, number, number];
  const W = svg.width.baseVal.value;
  const H = svg.height.baseVal.value;
  const plot = W - left - right;
  const X = (cents: number) => left + ((cents - x0) / (x1 - x0)) * plot;
  const Y = (v: number) => top + ((yMax - v) / (yMax - yMin || 1)) * (H - top - bottom);
  const result = isBoughtCall(terms);
  const withLabel = result ? "Your result" : terms.side === 0 ? (terms.kind === 0 ? "Sell your upside" : terms.kind === 3 ? "Sell upside spread" : "Sell downside protection") : "With protection";
  const tip = document.createElement("div");
  tip.className = "scrub-tip";
  tip.setAttribute("aria-hidden", "true");
  host.append(tip);
  const line = marker.querySelector<SVGLineElement>(".scrub-x")!;
  const dotWith = marker.querySelector<SVGCircleElement>(".scrub-with")!;
  const dotWithout = marker.querySelector<SVGCircleElement>(".scrub-without");
  let at = Math.min(x1, Math.max(x0, spotCents));

  const show = (cents: number) => {
    at = Math.min(x1, Math.max(x0, Math.round(cents / 10_000) * 10_000));
    const v = valueAt(terms, premium, at, premiumSpotCents);
    const x = X(at).toFixed(1);
    line.setAttribute("x1", x);
    line.setAttribute("x2", x);
    dotWith.setAttribute("cx", x);
    dotWith.setAttribute("cy", Y(v.with).toFixed(1));
    dotWithout?.setAttribute("cx", x);
    dotWithout?.setAttribute("cy", Y(v.without).toFixed(1));
    marker.setAttribute("visibility", "visible");
    tip.innerHTML = `<b>If Bitcoin ends at ${price(at)}</b><span><i class="l-prot"></i>${withLabel}<em>${usd(v.with)}</em></span>${result ? "" : `<span><i class="l-unprot"></i>Holding only<em>${usd(v.without)}</em></span>`}`;
    tip.classList.add("on");
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let tx = X(at) + 14;
    if (tx + tw > W - 4) tx = X(at) - 14 - tw;
    let ty = Math.min(Y(v.with), result ? Y(v.with) : Y(v.without)) - th - 10;
    if (ty < 0) ty = Math.max(Y(v.with), result ? Y(v.with) : Y(v.without)) + 12;
    tip.style.transform = `translate(${Math.max(0, tx).toFixed(0)}px, ${Math.min(H - th, ty).toFixed(0)}px)`;
  };
  const hide = () => {
    marker.setAttribute("visibility", "hidden");
    tip.classList.remove("on");
  };
  host.tabIndex = 0;
  host.setAttribute("aria-label", "Value chart. Move along it, or use the arrow keys, to read the value at any price.");
  host.onpointermove = (e) => {
    const px = e.clientX - svg.getBoundingClientRect().left;
    if (px < left || px > W - right) return hide();
    show(x0 + ((px - left) / plot) * (x1 - x0));
  };
  host.onpointerleave = hide;
  host.onfocus = () => show(at);
  host.onblur = hide;
  host.onkeydown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    show(at + ((e.key === "ArrowRight" ? 1 : -1) * (x1 - x0)) / 50);
  };
}

function drawOverlayCharts(): void {
  for (const host of overlay.querySelectorAll<HTMLElement>('.chart[data-chart="review"]')) {
    host.innerHTML = "";
    const r = state.review;
    if (!r) continue;
    const W = Math.max(240, Math.floor(host.clientWidth));
    const H = chartHeight(host, W);
    host.innerHTML = valueChart(r.terms, r.indicative ?? 0n, { width: W, height: H, spotCents: r.spotCents });
    attachScrub(host, r.terms, r.indicative ?? 0n, r.spotCents);
  }
}

function drawChartsOnce(): void {
  for (const host of app.querySelectorAll<HTMLElement>(".chart[data-chart]")) {
    host.innerHTML = "";
    const W = Math.max(260, Math.floor(host.clientWidth));
    const H = chartHeight(host, W);
    const kind = host.dataset.chart;
    if (kind === "earn" || kind === "underwrite" || kind === "protect" || kind === "upside") {
      const live = liveFor(kind);
      if (live) {
        host.innerHTML = valueChart(live.terms, live.premium ?? 0n, { width: W, height: H, spotCents: live.spot });
        attachScrub(host, live.terms, live.premium ?? 0n, live.spot);
      }
    } else if (kind === "hashprice") {
      const mode: HashpriceMode = host.dataset.mode === "exposure" ? "exposure" : "protect";
      const side = bundleSideFor(mode);
      const pool = selectedPool();
      const unitPrice = pool ? unitBundlePrice(pool, side, state.hashprice.action) : null;
      if (pool && unitPrice !== null) {
        host.innerHTML = poolValueChart({
          side,
          action: state.hashprice.action,
          strikeSats: BigInt(pool.strikeSats),
          collateralSats: BigInt(pool.collateralSats),
          estimatedHashprice: BigInt(pool.estimatedHashprice),
          quantity: state.hashprice.ph,
          unitPriceSats: unitPrice,
          width: W,
          height: H,
          settledHashprice: pool.settledHashprice !== null ? BigInt(pool.settledHashprice) : undefined,
        });
      }
    } else if (kind === "sheet") {
      const p = host.dataset.id ? find(host.dataset.id) : undefined;
      if (!p) continue;
      const spot = state.spot ?? Number(p.spotCents || p.strike);
      const openSpot = Number(p.spotCents) || spot;
      host.innerHTML = valueChart(termsOf(p), BigInt(p.premium), {
        width: W,
        height: H,
        spotCents: spot,
        premiumSpotCents: openSpot,
        fixCents: p.fixCents ? Number(p.fixCents) : undefined,
      });
      attachScrub(host, termsOf(p), BigInt(p.premium), p.fixCents ? Number(p.fixCents) : spot, openSpot);
    }
  }
}

function render(): void {
  const r = route();
  let content = "";
  // A deal page or Hashprice step on a phone is its own screen: the app's bar and tabs give way.
  let focus = false;
  if (r.name === "earn" && r.mode) state.earnMode = r.mode;
  const flow = activeFlow(r);
  if (flow) {
    if (r.step === "deal") {
      const back = state.viewMode === "expanded" ? flowHref(flow, "terms") : simpleHref(flow);
      content = dealPage(FLOW_PRODUCT[flow], back);
      focus = true;
    } else if (r.step === "terms" || state.viewMode === "expanded") {
      state.simpleChip = null;
      content = flow === "cap" ? earnView() : flow === "carry" ? underwriteView() : protectView();
    } else {
      content = simpleHtml(flow);
    }
  } else if (r.name === "hashprice") {
    const mode = r.hpMode;
    if (!mode) content = hpStartView(hpCtx());
    else if (r.step === "terms") {
      content = `<a class="back st-backlink" href="${hpHref(mode, "deal")}">${BACK}Back to your deal</a>${hashpriceView(mode)}`;
    } else {
      // The staged flow buys; selling a held contract back is on the full terms.
      state.hashprice.action = "buy";
      if (r.step === "deal") {
        const pool = selectedPool();
        content = hpDealView(mode, { ...hpCtx(), ready: Boolean(pool && unitBundlePrice(pool, bundleSideFor(mode), "buy") !== null), live: Boolean(pool?.live), part: state.dealPart });
      } else content = hpStepView(mode, r.step ?? "hashrate", hpCtx());
      focus = true;
    }
  }
  else if (r.name === "upside") {
    if (r.step === "deal") {
      content = dealPage("upside", "#/upside");
      focus = true;
    } else content = upsideView();
  } else if (r.name === "how") content = howView();
  else {
    content = positionsList();
    const p = r.id ? find(r.id) : undefined;
    if (p) content += positionSheet(p);
  }
  document.body.classList.toggle("st-focus", focus);
  app.innerHTML = shell(r, content);
  // Keep bottom navigation reachable on phones in Expanded mode; only hide it inside Hashprice's staged flow.
  document.body.classList.toggle("ts-focus", r.name === "hashprice" && Boolean(app.querySelector(".ts-col")));
  document.body.classList.toggle("sm-pop-open", state.simpleChip !== null);
  if (entering) {
    entering = false;
    document.getElementById("main")?.classList.add("enter");
  }
  renderOverlay();
  drawCharts();
}

// The fit is measured in the page's own type, so it runs again once the fonts are in.
void document.fonts?.ready.then(() => drawCharts());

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

function dismissChipDom(): void {
  state.simpleChip = null;
  state.amountError = "";
  document.body.classList.remove("sm-pop-open");
  app.querySelector("#sm-pop")?.remove();
  app.querySelector(".sm-pop-scrim")?.remove();
  app.querySelectorAll('.sm-chip[aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
}

document.addEventListener("click", (event) => {
  const target = event.target as Element | null;
  const inside = target?.closest(".help-wrap") ?? null;
  closeHelp(inside);
  const el = target?.closest<HTMLElement>("[data-act]");
  if (state.simpleChip !== null && !target?.closest("#sm-pop") && !target?.closest(".sm-chip")) {
    const act = el?.dataset.act;
    if (act !== "closeChip") {
      const prevErr = Boolean(state.amountError);
      dismissChipDom();
      if (!el && !target?.closest("a") && prevErr) render();
    }
  }
  if (!el) return;
  const v = el.dataset.v ?? "";
  const id = el.dataset.id ?? "";
  const popPick = el.dataset.popPick === "1";
  const prevChip = state.simpleChip;
  switch (el.dataset.act) {
    case "theme":
      toggleTheme();
      return;
    case "viewMode": {
      const next: ViewMode = v === "expanded" ? "expanded" : "simple";
      state.viewMode = next;
      saveViewMode(next);
      state.simpleChip = null;
      state.amountError = "";
      const flow = activeFlow(route());
      if (flow) {
        const href = next === "expanded" ? flowHref(flow, "terms") : simpleHref(flow);
        if (location.hash !== href) history.replaceState(null, "", href);
      }
      render();
      return;
    }
    case "earnMode": {
      const next: EarnMode = v === "carry" ? "carry" : "cap";
      state.earnMode = next;
      state.simpleChip = null;
      state.amountError = "";
      const href = simpleHref(next);
      if (location.hash !== href) history.replaceState(null, "", href);
      render();
      return;
    }
    case "chip": {
      const next: SimpleChip = v === "amount" || v === "date" || v === "near" || v === "far" ? v : "amount";
      if (next === "far" && activeFlow(route()) !== "protect") return;
      state.simpleChip = state.simpleChip === next ? null : next;
      state.amountError = "";
      render();
      if (state.simpleChip === "amount") {
        const input = app.querySelector<HTMLInputElement>('[data-input="amount"]');
        input?.focus();
        input?.select();
      } else if (state.simpleChip) {
        app.querySelector<HTMLElement>('#sm-pop .sm-pop-row[aria-checked="true"], #sm-pop .sm-pop-x')?.focus();
      } else {
        app.querySelector<HTMLElement>(`.sm-chip[data-v="${next}"]`)?.focus();
      }
      return;
    }
    case "closeChip": {
      const was = state.simpleChip;
      state.simpleChip = null;
      state.amountError = "";
      render();
      if (was) app.querySelector<HTMLElement>(`.sm-chip[data-v="${was}"]`)?.focus();
      return;
    }
    case "simpleReview": {
      const flow: Flow = v === "carry" ? "carry" : v === "protect" ? "protect" : "cap";
      openSimpleReview(flow);
      return;
    }
    case "openTerms": {
      const prod = state.review?.product;
      const flow: Flow = prod === "underwrite" ? "carry" : prod === "protect" ? "protect" : "cap";
      quoteGen++;
      state.reviewDrawer = false;
      state.review = null;
      state.simpleChip = null;
      state.amountError = "";
      state.viewMode = "expanded";
      saveViewMode("expanded");
      renderOverlay();
      location.hash = flowHref(flow, "terms");
      return;
    }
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
        if (state.poolReview?.agreed) void askPoolQuote();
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
    case "ptab": {
      const sheet = el.closest<HTMLElement>(".psheet");
      if (!sheet) return;
      posTab[id] = v as PosTab;
      sheet.dataset.ptab = v;
      for (const t of sheet.querySelectorAll<HTMLElement>(".ptab")) t.setAttribute("aria-selected", String(t.dataset.v === v));
      for (const panel of sheet.querySelectorAll<HTMLElement>(".ppanel")) panel.hidden = panel.dataset.panel !== v;
      // a phone shows the chart in place of the panels, so it is drawn at its real size once visible
      if (v === "chart") drawChartsOnce();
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
    case "hpAction":
      state.hashprice.action = v === "sell" ? "sell" : "buy";
      break;
    case "hpPh":
      state.hashprice.ph = Number(v);
      break;
    case "hpDays":
      state.hashprice.days = Number(v);
      break;
    case "hpReview":
      openPoolReview(v === "exposure" ? "exposure" : "protect");
      return;
    case "hpAgree":
      if (state.poolReview) {
        state.poolReview.agreed = (el as HTMLInputElement).checked;
        if (!state.poolReview.agreed) {
          quoteGen++;
          state.poolReview.quoting = false;
        }
        renderOverlay();
        overlay.querySelector<HTMLInputElement>('[data-act="hpAgree"]')?.focus();
        if (state.poolReview.agreed) void askPoolQuote();
      }
      return;
    case "hpAsk":
      void askPoolQuote();
      return;
    case "hpSend":
      if (state.poolReview?.order && state.poolReview.order.status === "waiting" && state.poolReview.order.deadline > now()) {
        openPoolOrderWallet(state.poolReview.order);
      }
      return;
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
        refreshReviewUi();
        (state.reviewDrawer ? overlay : app).querySelector<HTMLInputElement>('[data-act="agree"]')?.focus();
      }
      return;
    case "dealPart":
      state.dealPart = v === "2" ? 2 : 1;
      render();
      window.scrollTo({ top: 0 });
      return;
    case "unfirm":
      if (state.review) {
        quoteGen++;
        state.review.quote = null;
        state.review.note = "";
        refreshReviewUi(true);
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
    case "settle": {
      const p = find(id);
      if (p) void settleNow(p, el as HTMLButtonElement);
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
  state.amountError = "";
  if (popPick) state.simpleChip = null;
  render();
  if (popPick && prevChip) app.querySelector<HTMLElement>(`.sm-chip[data-v="${prevChip}"]`)?.focus();
});

document.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement | null;
  if (el?.dataset.input === "pasted") state.pasted = el.value;
  if (el?.dataset.input === "amount") {
    const flow: Flow = el.dataset.flow === "carry" ? "carry" : el.dataset.flow === "protect" ? "protect" : "cap";
    const sats = parseBtc(el.value);
    state.amountError = sats === null || sats <= 0n ? "Enter an amount in Bitcoin, such as 0.05." : "";
    if (sats !== null && sats > 0n) setAmount(flow, sats);
    patchSimpleAmount(flow);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && state.simpleChip === "amount") {
    const active = document.activeElement as HTMLInputElement | null;
    if (active?.dataset.input === "amount" && !state.amountError) {
      event.preventDefault();
      state.simpleChip = null;
      render();
      app.querySelector<HTMLElement>('.sm-chip[data-v="amount"]')?.focus();
      return;
    }
  }
  if (event.key !== "Escape") return;
  if (document.querySelector(".help-pop:not([hidden])")) {
    closeHelp();
    return;
  }
  if (state.connect || state.reviewDrawer || state.poolReview) closeOverlay();
  else if (state.simpleChip !== null) {
    const was = state.simpleChip;
    state.simpleChip = null;
    state.amountError = "";
    render();
    app.querySelector<HTMLElement>(`.sm-chip[data-v="${was}"]`)?.focus();
  }
  else if (route().name === "positions" && route().id && find(route().id ?? "")) location.hash = "#/positions";
});

/** Set when the route changes, so the next render eases the new page in once. */
let entering = true;

window.addEventListener("hashchange", () => {
  entering = true;
  if (state.review || state.reviewDrawer || state.poolReview || state.connect) {
    quoteGen++;
    state.review = null;
    state.reviewDrawer = false;
    state.poolReview = null;
    state.connect = false;
  }
  state.simpleChip = null;
  state.dealPart = 1;
  state.amountError = "";
  render();
  const r = route();
  if (r.name === "hashprice" || r.name === "positions") void refreshPoolAccount();
  const target = r.name === "how" && r.id ? document.getElementById(`how-${r.id}`) : null;
  if (target) {
    target.scrollIntoView({ block: r.id === "settles" ? "start" : "center" });
    // Mark the card the helper pointed to, briefly.
    target.classList.add("lit");
    window.setTimeout(() => target.classList.remove("lit"), 2400);
  }
  else window.scrollTo(0, 0);
});

let lastPoolPoll = 0;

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
    if (state.poolReview || state.reviewDrawer) renderOverlay();
    else render();
  }
  if (state.address && state.poolReview?.order && (state.poolReview.order.status === "waiting" || state.poolReview.order.status === "minting") && t - lastPoolPoll >= 3) {
    lastPoolPoll = t;
    void refreshPoolAccount();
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
  state.viewMode = readViewMode();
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
