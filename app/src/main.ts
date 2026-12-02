import { DESK_SPREAD_BPS } from "../../protocol/constants.ts";
import { btcUsdCents, fetchSurface, type SurfacePoint } from "../../protocol/deribit.ts";
import { usdPerPhDayAt, type NetworkHashprice, type PoolTokenSide, type PoolTradeAction } from "../../protocol/hashprice.ts";
import type { OptionPosition } from "../../protocol/messages.ts";
import { poolValueChart, valueChart } from "./chart.ts";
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
  sessionKeys,
} from "./fund.ts";
import {
  fetchOracleHashprice,
  fetchPoolCatalog,
  fetchPoolOrders,
  fetchWalletPoolHoldings,
  HASHPRICE_TENORS,
  HASHRATE_SIZES,
  indicativePoolCatalog,
  requestPoolOrder,
  tokenPayoutAt,
  verifyPoolContract,
  type ClientPool,
  type ClientPoolCatalog,
  type ClientPoolOrder,
  type WalletTokenHolding,
} from "./hashprice.ts";
import { requestQuotes, watchMyPositions, type FirmQuote } from "./rfq.ts";
import {
  navHtml,
  parseRoute,
  pill,
  positionsListHtml,
  termsOf,
  type EarnMode,
  type HashpriceMode,
  type Product,
  type Route,
} from "./routes.ts";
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
  token: PoolTokenSide;
  action: PoolTradeAction;
  quantity: number;
  agreed: boolean;
  quoting: boolean;
  order: ClientPoolOrder | null;
  note: string;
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
  hashprice: { days: 30, ph: 10, token: "long" as PoolTokenSide, action: "buy" as PoolTradeAction },
  pools: null as ClientPoolCatalog | null,
  networkHashprice: null as NetworkHashprice | null,
  poolHoldings: [] as WalletTokenHolding[],
  poolOrders: [] as ClientPoolOrder[],
  address: "",
  pubkey: "",
  balance: null as bigint | null,
  review: null as Review | null,
  poolReview: null as PoolReview | null,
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
  ${navHtml(r, count)}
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
  earn: { text: "Capped upside is a covered call. You lock Bitcoin in a contract until the date and the desk pays you a premium today. If Bitcoin settles at or below the cap, all of it comes back; above the cap you receive the cap’s dollar value in Bitcoin, so the rise beyond it goes to the desk.", anchor: "how-earn", link: "How Capped upside works" },
  underwrite: { text: "Downside risk is the second way to earn: a put you write, backed by your Bitcoin. The desk pays you today for taking on a fall below the price you choose. At or above that price all your Bitcoin comes back; below it the desk takes Bitcoin from the contract as the price falls, all of it at the limit. Nothing beyond what you lock can ever be taken.", anchor: "how-underwrite", link: "How Downside risk works" },
  protect: { text: "Protect is a put you buy from the desk. You pay once today and your Bitcoin stays in your wallet. If Bitcoin settles below the strike, the contract pays you in Bitcoin, more the further it falls, until the Protection Limit. The desk locks that maximum in the contract in the same transaction that takes your payment.", anchor: "how-protect", link: "How Protect works" },
  hashprice: { text: "Hashprice pools issue fungible Long and Short tokens backed 100% by Bitcoin locked in a tokenized contract on Arkade. Each token represents 1 PH/s over the term. Protect revenue pools hold put-spread tokens; Buy exposure pools hold call-spread tokens. Both settle on DIA’s signed BTC/USD price at 08:00 UTC, so you trade the Bitcoin-price part of hashprice while difficulty and fees stay with you.", anchor: "how-hashprice", link: "How Hashprice tokens work" },
  upside: { text: "Upside is a call spread you buy from the desk. You pay once today, and if Bitcoin settles above the strike the contract pays you in Bitcoin, more the higher it settles, until the cap. The desk locks the most it can owe when you pay, and the most you can lose is the premium.", anchor: "how-settles", link: "How a contract settles" },
  positions: { text: "Each position is a contract on Bitcoin, not a balance in this browser. Your deposit stays yours until the desk fills it. After the date the vault settles on the oracle’s price, or refunds both sides if no price arrives within 24 hours.", anchor: "how-settles", link: "How a position settles" },
};

function earnModeRow(mode: EarnMode): string {
  return sheetRow(
    "Your trade-off",
    `<nav class="seg mode-seg" aria-label="Your trade-off">
      <a href="#/"${mode === "cap" ? ' aria-current="page"' : ""}><b>Capped upside</b><span>You keep every Bitcoin in a fall. Gains stop at your cap.</span></a>
      <a href="#/underwrite"${mode === "carry" ? ' aria-current="page"' : ""}><b>Downside risk</b><span>Every gain is yours. Below your price you lose Bitcoin, up to all of it.</span></a>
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
      return { cents, label, value: btcShort(end), sub: usd(usdOf(end, cents)) };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Be paid today on Bitcoin you hold${helpButton("earn")}</h1>
    <p class="lede">Lock Bitcoin until a date and be paid now. In return, your gains stop at the cap you choose. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${earnModeRow("cap")}
    ${sheetRow("Bitcoin locked", `<div class="ts-inline">${seg("earnAmount", AMOUNTS, e.amount, amountLabel, "Bitcoin locked")}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">Held by the contract until the date, never by the desk.</p>`)}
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
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>Capped upside</span></p>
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
      ? "Half the price where losses start. Down to it, you lose dollars twice as fast as holding."
      : "Down to it, you lose Bitcoin in a straight line; here none is left."
    : "";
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
      return { cents, label, value: btcShort(end), sub: usd(usdOf(end, cents)) };
    }),
  );
  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Be paid today on Bitcoin you hold${helpButton("underwrite")}</h1>
    <p class="lede">Lock Bitcoin until a date and be paid now. In return, below the price you choose you lose Bitcoin as the price falls, up to all you lock. Terms in green are enforced by the contract.</p>
  </div>
  ${spotHtml()}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Term sheet">
    ${earnModeRow("carry")}
    ${sheetRow("Bitcoin locked", `<div class="ts-inline">${seg("uwAmount", AMOUNTS, w.amount, amountLabel, "Bitcoin locked")}<span class="ts-d">${t ? `${usd(usdOf(t.collateral, spot))} today` : ""}</span></div><p class="ts-d">All of it is at risk below your price. Held by the contract, never by the desk.</p>`)}
    ${sheetRow("Date", `<div class="ts-inline">${seg("uwDays", TENORS, w.days, tenorLabel, "Term")}<span class="term">${t ? shortDate(t.expiry) : "—"}</span></div><p class="ts-d">${t ? `${daysTo(t.expiry)} days, to ${dayTime(t.expiry)}, a date Deribit lists Bitcoin options for` : ""}</p>`)}
    ${sheetRow("Starts losing", `<div class="ts-inline">${seg("uwStrike", UW_STRIKES, w.strike, (v) => `−${v}%`, "Where losses start, below today")}<span class="term">${t ? price(t.strike) : "—"}</span></div><p class="ts-d">At or above this price, all your Bitcoin comes back.</p>`)}
    ${sheetRow("Loses everything at", `<div class="ts-inline">${seg("uwLimit", LIMITS, w.limit, limitLabel, "Where everything is lost")}<span class="term">${t ? price(t.floor) : "—"}</span></div><p class="ts-d">${stopsNote}</p>`)}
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
    <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>Downside risk</span></p>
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
// Hashprice: TokenizedPool Long & Short trading for Bitcoin miners
// ---------------------------------------------------------------------------

function activePoolCatalog(): ClientPoolCatalog | null {
  if (state.pools && state.pools.pools.length > 0) return state.pools;
  if (state.spot === null) return null;
  return indicativePoolCatalog(state.spot, state.points, state.networkHashprice, now());
}

function selectedPool(mode: HashpriceMode): ClientPool | null {
  const catalog = activePoolCatalog();
  if (!catalog) return null;
  return catalog.pools.find((p) => p.role === mode && p.days === state.hashprice.days)
    ?? catalog.pools.find((p) => p.role === mode)
    ?? null;
}

function unitTokenPrice(pool: ClientPool, token: PoolTokenSide, action: PoolTradeAction): bigint | null {
  if (!pool.quote) return null;
  const raw = token === "long"
    ? (action === "buy" ? pool.quote.longAsk : pool.quote.longBid)
    : (action === "buy" ? pool.quote.shortAsk : pool.quote.shortBid);
  return BigInt(raw);
}

function tokenRoleTag(mode: HashpriceMode, token: PoolTokenSide): string {
  if (mode === "protect") return token === "long" ? "Protect floor" : "Underwrite floor";
  return token === "long" ? "Upside exposure" : "Cap upside";
}

function tokenRoleShort(mode: HashpriceMode, token: PoolTokenSide): string {
  if (mode === "protect") return token === "long" ? "LONG Protect" : "SHORT Underwrite";
  return token === "long" ? "LONG Upside" : "SHORT Cap upside";
}

function hpRate(usdPerPhDay: number): string {
  return `$${usdPerPhDay.toFixed(2)}/PH/d`;
}

function hashpriceSpotHtml(pool: ClientPool | null): string {
  const hp = state.pools?.hashprice ?? state.networkHashprice;
  const spotCents = state.spot ?? state.pools?.spotCents ?? null;
  if (spotCents === null) return `<p class="spot mono"><span class="muted">${esc(state.feedNote || "Reading Bitcoin’s price")}</span></p>`;
  const satsPerPhDay = hp?.satsPerPhDay ?? pool?.satsPerPhDay ?? 52_000;
  const usdDay = hp?.usdPerPhDay ?? Number(usdPerPhDayAt(satsPerPhDay, spotCents).toFixed(2));
  const tip = hp
    ? `Mainnet ${hp.networkHashrateEh.toFixed(0)} EH/s · ${Math.round(satsPerPhDay).toLocaleString("en-US")} sats/PH/day · Deribit BTC/USD`
    : `Deribit BTC/USD index · ~${Math.round(satsPerPhDay).toLocaleString("en-US")} sats/PH/day`;
  return `<p class="spot mono" title="${esc(tip)}"><span>Hashprice</span><b>$${usdDay.toFixed(2)}/PH/d</b><span class="spot-sep">·</span><span>Bitcoin ${price(spotCents)}</span></p>`;
}

function hashpriceModeRow(mode: HashpriceMode): string {
  return sheetRow(
    "Market",
    `<nav class="seg mode-seg" aria-label="Hashprice market">
      <a href="#/hashprice"${mode === "protect" ? ' aria-current="page"' : ""}><b>Protect revenue</b><span>Put spread pool. Floor USD hashprice down to the Protection Limit.</span></a>
      <a href="#/hashprice/exposure"${mode === "exposure" ? ' aria-current="page"' : ""}><b>Buy exposure</b><span>Call spread pool. Take capped Bitcoin-price upside per PH/s.</span></a>
    </nav>`,
    "first mode-row",
  );
}

function hashpriceView(mode: HashpriceMode): string {
  const hp = state.hashprice;
  const pool = selectedPool(mode);
  const spot = state.spot ?? state.pools?.spotCents ?? 0;
  const unitPrice = pool ? unitTokenPrice(pool, hp.token, hp.action) : null;
  const totalSats = unitPrice !== null ? unitPrice * BigInt(hp.ph) : null;
  const unitCol = pool ? BigInt(pool.unitCollateral) : 0n;
  const maxPoolPayout = unitCol * BigInt(hp.ph);
  const minedTotal = pool ? BigInt(pool.minedSatsPerPh) * BigInt(hp.ph) : 0n;
  const satsPerPhDay = pool?.satsPerPhDay ?? state.networkHashprice?.satsPerPhDay ?? 52_000;

  const sideNote = mode === "protect"
    ? hp.token === "long"
      ? "Pays Bitcoin if price settles below the strike, up to the full locked pool at the Protection Limit."
      : "Bought at a discount. Pays the full pool at or above the strike; drops to zero at the Protection Limit."
    : hp.token === "long"
      ? "Pays Bitcoin if price settles above the strike, up to the full locked pool at the Cap."
      : "Bought at a discount. Pays the full pool at or below the strike; drops to zero at the Cap.";

  const netInfo = state.pools?.hashprice ?? state.networkHashprice;
  const poolStatusNote = pool
    ? pool.live
      ? `Live tokenized pool · ${Number(pool.issuedUnits).toLocaleString("en-US")} PH/s locked (${btcShort(BigInt(pool.potSats))}) · 1 token = 1 PH/s${netInfo ? ` · ${netInfo.networkHashrateEh.toFixed(0)} EH/s network` : ""}`
      : `Indicative tokenized series · awaiting desk float to deploy on Arkade${netInfo ? ` · ${netInfo.networkHashrateEh.toFixed(0)} EH/s network` : ""}`
    : "Reading Bitcoin’s price and network difficulty";

  const bandLabel = mode === "protect" ? "Protection band" : "Upside band";
  const bandBody = pool
    ? `<div class="ts-inline"><span class="term">${hpRate(pool.strikeUsdPerPhDay)} → ${hpRate(pool.limitUsdPerPhDay)}</span><span class="ts-d">${price(pool.strikeCents)} → ${price(pool.limitCents)} BTC/USD</span></div><p class="ts-d">Settles in Bitcoin on DIA’s 08:00 UTC BTC/USD fixing. Difficulty and fees stay with you.</p>`
    : `<span class="term">—</span>`;

  const outcomes = pool
    ? (mode === "protect"
        ? ([
            [pool.strikeCents * 1.08, `${hpRate(usdPerPhDayAt(satsPerPhDay, pool.strikeCents * 1.08))}`],
            [pool.strikeCents, "Strike"],
            [(pool.strikeCents + pool.limitCents) / 2, "Midway"],
            [pool.limitCents, "Protection Limit"],
          ] as Array<[number, string]>)
        : ([
            [pool.strikeCents * 0.92, `${hpRate(usdPerPhDayAt(satsPerPhDay, pool.strikeCents * 0.92))}`],
            [pool.strikeCents, "Strike"],
            [(pool.strikeCents + pool.limitCents) / 2, "Midway"],
            [pool.limitCents, "Cap"],
          ] as Array<[number, string]>))
    : [];

  const scenarios = scenarioCard(
    `${hp.ph} ${hp.token.toUpperCase()} pay`,
    outcomes.map(([cents, label]) => {
      const paid = pool ? tokenPayoutAt(pool, hp.token, hp.ph, cents) : 0n;
      return { cents, label, value: btcShort(paid), sub: paid > 0n ? usd(usdOf(paid, cents)) : "$0" };
    }),
  );

  const perPhDayUsd = totalSats !== null && spot > 0 && pool
    ? usdOf(totalSats, spot) / (hp.ph * pool.days)
    : null;
  const actionLabel = hp.action === "buy"
    ? `You pay today · Buy ${hp.ph} ${hp.token.toUpperCase()}`
    : `You receive today · Sell ${hp.ph} ${hp.token.toUpperCase()}`;

  let keepLine = "&nbsp;";
  if (pool && totalSats !== null && spot > 0) {
    if (hp.action === "sell") {
      keepLine = `Selling <b class="mono">${hp.ph} ${hp.token.toUpperCase()}</b> locks in <b class="mono">${btc(totalSats)}</b> now instead of waiting for ${shortDate(pool.expiry)}.`;
    } else if (mode === "protect" && hp.token === "long") {
      keepLine = `Max payout <b class="mono">${btcShort(maxPoolPayout)}</b> (${usd(usdOf(maxPoolPayout, pool.limitCents))}) at <b class="mono">${price(pool.limitCents)}</b> (${hpRate(pool.limitUsdPerPhDay)}).`;
    } else if (mode === "protect" && hp.token === "short") {
      keepLine = `Pays <b class="mono">${btcShort(maxPoolPayout)}</b> (+${btcShort(maxPoolPayout - totalSats)}) if Bitcoin settles at or above <b class="mono">${price(pool.strikeCents)}</b>.`;
    } else if (mode === "exposure" && hp.token === "long") {
      keepLine = `Max payout <b class="mono">${btcShort(maxPoolPayout)}</b> (${usd(usdOf(maxPoolPayout, pool.limitCents))}) at <b class="mono">${price(pool.limitCents)}</b> (${hpRate(pool.limitUsdPerPhDay)}).`;
    } else {
      keepLine = `Pays <b class="mono">${btcShort(maxPoolPayout)}</b> (+${btcShort(maxPoolPayout - totalSats)}) if Bitcoin settles at or below <b class="mono">${price(pool.strikeCents)}</b>.`;
    }
  }

  const legend = hp.action === "sell"
    ? `<span><i class="l-prot"></i>Hold to expiry</span><span><i class="l-unprot"></i>Sell today</span>`
    : mode === "protect" && hp.token === "long"
      ? `<span><i class="l-unprot"></i>Unprotected revenue</span><span><i class="l-prot"></i>With ${hp.ph} LONG tokens</span>`
      : `<span><i class="l-prot"></i>Your result, after cost</span><span><i class="l-unprot"></i>Not trading</span>`;

  const disabled = !pool || totalSats === null ? " disabled" : "";
  const note = !pool
    ? "Waiting for Bitcoin’s price."
    : pool.live
      ? "Desk confirms a firm 60-second price when you review. Tokens settle on Arkade."
      : "Preview mode while the desk awaits float. Review to inspect the tokenized pool terms.";

  const holdingsBadge = state.poolHoldings.find((h) => pool && h.poolId === pool.id);
  const holdingsLine = holdingsBadge
    ? `<span class="ts-d">In your wallet: <b class="mono">${holdingsBadge.longUnits} LONG · ${holdingsBadge.shortUnits} SHORT</b></span>`
    : "";

  return `
<div class="pagehead home-head">
  <div>
    <h1 class="h1">Hashprice tokens for Bitcoin miners${helpButton("hashprice")}</h1>
    <p class="lede">Trade Long or Short tokens backed by a Bitcoin contract—protect mining revenue or buy Bitcoin price exposure, sized in PH/s. Terms in green are enforced by the pool.</p>
  </div>
  ${hashpriceSpotHtml(pool)}
</div>
<div class="split ts-split">
  <div class="split-main ts-col">
  <section class="card ts" aria-label="Hashprice token term sheet">
    ${hashpriceModeRow(mode)}
    ${sheetRow("Token", `<div class="ts-inline">${seg("hpToken", ["long", "short"] as PoolTokenSide[], hp.token, (v) => (v === "long" ? "Long" : "Short"), "Token side")}${seg("hpAction", ["buy", "sell"] as PoolTradeAction[], hp.action, (v) => (v === "buy" ? "Buy" : "Sell"), "Order action")}<span class="ts-d">${tokenRoleTag(mode, hp.token)}</span>${holdingsLine}</div><p class="ts-d">${sideNote}</p>`)}
    ${sheetRow("Hashrate", `<div class="ts-inline">${seg("hpPh", HASHRATE_SIZES, hp.ph, (v) => `${v} PH/s`, "Hashrate")}<span class="ts-d">${hp.ph} token${hp.ph === 1 ? "" : "s"}${minedTotal > 0n ? ` · ~${btcShort(minedTotal)} mined over ${pool?.days ?? hp.days}d` : ""}</span></div>`)}
    ${sheetRow("Series", `<div class="ts-inline">${seg("hpDays", HASHPRICE_TENORS, hp.days, tenorLabel, "Term")}<span class="term">${pool ? shortDate(pool.expiry) : "—"}</span></div><p class="ts-d">${poolStatusNote}</p>`)}
    ${sheetRow(bandLabel, bandBody)}
    ${scenarios}
  </section>
  </div>
  <aside class="card split-side fit" aria-label="Token quote">
    <p class="label">${actionLabel}</p>
    <p class="mono hero">${premiumText(totalSats)}</p>
    <p class="sub">${totalSats !== null && spot > 0 && perPhDayUsd !== null ? `${usd(usdOf(totalSats, spot))} · $${perPhDayUsd.toFixed(2)}/PH/d · ${btcShort(unitPrice!)}/token · no margin` : esc(state.feedNote || "Pricing from Deribit’s Bitcoin options")}</p>
    <p class="ts-keep">${keepLine}</p>
    <div class="chart" data-chart="hashprice" data-mode="${mode}"></div>
    <p class="legend mono">${legend}</p>
    <button type="button" class="btn wide act-desk" data-act="hpReview" data-v="${mode}"${disabled}>Review token trade</button>
    <p class="fine center act-desk">${note}</p>
  </aside>
</div>
<div class="act home-act"><p class="act-sum">${actionLabel}: <b class="mono">${premiumText(totalSats)}</b></p><button type="button" class="btn" data-act="hpReview" data-v="${mode}"${disabled}>Review trade</button></div>`;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

function sentence(p: Position): string {
  const t = termsOf(p);
  if (p.side === 0 && p.kind !== 0) {
    return `You locked <span class="term">${btc(t.collateral)}</span> and took on the fall below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`;
  }
  if (p.kind === 3) {
    return `You took part in a rise on <span class="term">${btc(t.notional)}</span> from <span class="term">${price(t.strike)}</span> up to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
  }
  return p.side === 0
    ? `You locked <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span> with a cap at <span class="term">${price(t.strike)}</span>, and were paid <span class="term">${btc(BigInt(p.premium))}</span>.`
    : `You protected <span class="term">${btc(t.notional)}</span> below <span class="term">${price(t.strike)}</span>, down to <span class="term">${price(t.floor)}</span>, until <span class="term">${day(t.expiry)}</span>.`;
}

function poolHoldingsHtml(): string {
  if (!state.poolHoldings.length && !state.poolOrders.length) return "";
  const holdingRows = state.poolHoldings.map((h) => {
    const title = `${h.role === "protect" ? "Protect revenue" : "Buy exposure"} · ${h.days}d pool`;
    const bal = [h.longUnits > 0n ? `${h.longUnits} LONG` : "", h.shortUnits > 0n ? `${h.shortUnits} SHORT` : ""].filter(Boolean).join(" · ");
    const sub = h.settledPriceCents !== null
      ? `Settled at ${price(Number(h.settledPriceCents))} · claimable ${btc(h.claimableSats ?? 0n)}`
      : `Expires ${dayTime(h.expiry)} · ${price(h.strikeCents)} → ${price(h.limitCents)}`;
    return `<a class="prow" href="#/hashprice${h.role === "exposure" ? "/exposure" : ""}">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M9 4L7 20M17 4l-2 16M4 9h16M3 15h16"/></svg></span>
  <span><b>${title}</b><span class="sub">${sub}</span></span>
  <span class="pr"><span class="pill ${h.status === "open" ? "on" : "plain"} mono">${h.status === "settled" ? "Settled" : "Held"}</span><small class="mono">${bal}</small></span>
</a>`;
  }).join("");

  const orderRows = state.poolOrders.slice(0, 10).map((o) => {
    const verb = o.action === "buy" ? "Buy" : "Sell";
    const title = `${verb} ${o.quantity} ${o.token.toUpperCase()} · ${o.role === "protect" ? "Protect revenue" : "Buy exposure"}`;
    const pillText = o.status === "filled" ? "Filled" : o.status === "minting" ? "Minting" : o.status === "refunded" ? "Refunded" : o.status === "expired" ? "Expired" : "Waiting";
    const pillCls = o.status === "filled" ? "on" : o.status === "waiting" || o.status === "minting" ? "line" : "plain";
    const sub = o.fillTxid
      ? `Fill ${txLink(o.fillTxid)}`
      : o.refundTxid
        ? `Refund ${txLink(o.refundTxid)}`
        : o.status === "waiting"
          ? `Send to ${shortAddress(o.payAddress)} · expires ${dayTime(o.deadline)}`
          : o.note ? esc(o.note) : `Created ${dayTime(o.createdAt)}`;
    return `<div class="prow">
  <span class="kind" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M9 4L7 20M17 4l-2 16M4 9h16M3 15h16"/></svg></span>
  <span><b>${title}</b><span class="sub">${sub}</span></span>
  <span class="pr"><span class="pill ${pillCls} mono">${pillText}</span><small class="mono">${btcShort(BigInt(o.totalSats))}</small></span>
</div>`;
  }).join("");

  return `<section class="card pad list pool-list" aria-labelledby="hptitle">
  <h2 id="hptitle" class="h2">Hashprice pool tokens</h2>
  ${holdingRows}${orderRows}
</section>`;
}

function positionsList(): string {
  return positionsListHtml(state.positions, state.address, helpButton("positions")) + poolHoldingsHtml();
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
      return "Checking this position.";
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
      <p class="legend mono"><span><i class="l-unprot"></i>${p.kind === 3 ? "Not trading" : "Holding only"}</span><span><i class="l-prot"></i>${p.side === 0 ? (p.kind === 0 ? "Capped upside" : "Downside risk") : p.kind === 3 ? "Your result" : "With protection"}</span>${fix !== null ? `<span><i class="l-fix"></i>Fixing</span>` : ""}</p>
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
  <p class="how-lede">Each position is a contract between you and a market-making desk, written on Bitcoin and priced from Deribit’s Bitcoin options. The same four rules hold for every one of them.</p>
  <div class="how-money" aria-label="What holds for every contract">
    <div><h3>Held by a contract, not by us</h3><p>Whatever you lock sits in a Bitcoin contract until the date, never in the desk’s account or ours.</p></div>
    <div><h3>Every payout is locked up front</h3><p>Before a contract opens, each side locks the most it could ever owe, so the money is already there.</p></div>
    <div><h3>One price decides the outcome</h3><p>Bitcoin’s price at 08:00 UTC on the date. Swings before then can’t trigger margin calls or liquidations.</p></div>
    <div><h3>Paid out in Bitcoin, automatically</h3><p>Straight to your wallet. If no price arrives within 24 hours, both sides get their Bitcoin back.</p></div>
  </div>
  <p class="how-note">The desk’s price includes a spread of ${DESK_SPREAD_BPS / 100}% of the option’s fair value.</p>
  <button type="button" class="how-next" data-act="how-next" data-v="how-products">The contracts<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5.5l4 4 4-4"/></svg></button>
</section>
<section class="how-sec how-two how-products" id="how-products" aria-labelledby="how-products-title">
  <h2 id="how-products-title" class="how-title">Earn, protect, or trade hashprice</h2>
  <p class="how-lede">With Earn you lock Bitcoin and get paid today. With Protect you buy a dollar floor for your Bitcoin. With Hashprice you trade tokenized Long and Short spread pools sized in PH/s.</p>
  <div class="how-roles">
    <section class="card" id="how-earn"><h2>Earn: Capped upside</h2><p>For Bitcoin holders who would sell higher anyway. Lock Bitcoin until a date and the desk pays you a premium today. At or below the cap all your Bitcoin comes back; above it, you receive the cap’s dollar value in Bitcoin.</p></section>
    <section class="card" id="how-underwrite"><h2>Earn: Downside risk</h2><p>For holders who expect Bitcoin to hold a level. Lock Bitcoin and be paid today for taking on the fall below a price you choose. At or above that price all your Bitcoin comes back; below it the desk takes Bitcoin from the contract as the price falls, all of it at the lower price you choose.</p></section>
    <section class="card" id="how-protect"><h2>Protect</h2><p>For holders and treasuries that need a floor in dollars. Pay once today and keep your Bitcoin in your wallet. If the price settles below your strike, the contract pays you in Bitcoin, down to the Protection Limit you chose.</p></section>
    <section class="card" id="how-hashprice"><h2>Hashprice tokens</h2><p>For Bitcoin miners and desks trading Bitcoin-price exposure in PH/s. Fungible Long and Short tokens are backed 100% by Bitcoin locked in a TokenizedPool contract—either Protect revenue (put spread) or Buy exposure (call spread)—settling on DIA’s BTC/USD fixing.</p></section>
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
  <div class="how-facts">
    <section><h3>If the desk doesn’t fill in time</h3><p>A firm price holds for 60 seconds. If the desk has not filled your deposit by then, it is still yours: take it back from Positions, or it comes back to you automatically.</p></section>
    <section><h3>If no fixing arrives</h3><p>If the vault has not settled 24 hours after the date, anyone can refund it: Earn returns your Bitcoin less the premium you already received, and Protect returns your premium.</p></section>
    <section><h3>For market makers</h3><p>Any desk can quote by running Sovereign’s open-source desk with its own key and Bitcoin. A page lists only the desks its operator pins, and every fill is announced in the clear so independent settlers can finish it.</p></section>
  </div>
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
    ? `Lock <span class="term">${btc(t.collateral)}</span> until <span class="term">${day(t.expiry)}</span>, take on the fall below <span class="term">${price(t.strike)}</span> down to <span class="term">${price(t.floor)}</span>, and be paid today.`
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
      price_line += `<span class="warn-note">Your wallet’s signing key does not produce this address, so recovering this position on your own, without any service, is not tied to your key.</span>`;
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
    <h2 id="ctitle" class="h2">Connect your wallet</h2>
    <p class="sub">Premiums, payouts and returned deposits go to this wallet. Nothing is shared until you agree there.</p>
    ${current}
    <button type="button" class="btn wide" data-act="wallet-connect">Open Arkade wallet</button>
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
  const indUnit = unitTokenPrice(pool, r.token, r.action);
  const unitSats = order ? BigInt(order.unitPriceSats) : indUnit;
  const totalSats = order ? BigInt(order.totalSats) : unitSats !== null ? unitSats * BigInt(r.quantity) : null;
  const unitCol = BigInt(pool.unitCollateral);
  const maxPayout = unitCol * BigInt(r.quantity);
  const verb = r.action === "buy" ? "Buy" : "Sell";
  const label = tokenRoleShort(pool.role, r.token);
  const firm = order !== null && order.status === "waiting" && order.deadline > now();

  const said = `${verb} <span class="term">${r.quantity} ${label}</span> token${r.quantity === 1 ? "" : "s"} (${r.quantity} PH/s) on <span class="term">${price(pool.strikeCents)} → ${price(pool.limitCents)}</span>, expiring <span class="term">${day(pool.expiry)}</span>.`;

  const verifyLabel = !pool.live
    ? "Awaiting desk float"
    : r.verified === true
      ? "Verified locally"
      : r.verified === false
        ? "Verification failed"
        : "Checking pool…";

  const ledger = [
    row("Pool", `${pool.role === "protect" ? "Protect revenue (Put spread)" : "Buy exposure (Call spread)"} · ${pool.days}d`),
    row("Token", `${label} · 1 token = 1 PH/s`),
    row("Hashrate", `${r.quantity} PH/s (${r.quantity} token${r.quantity === 1 ? "" : "s"})`),
    row("Strike", `${price(pool.strikeCents)} (${hpRate(pool.strikeUsdPerPhDay)})`),
    row(pool.role === "protect" ? "Protection Limit" : "Cap", `${price(pool.limitCents)} (${hpRate(pool.limitUsdPerPhDay)})`),
    row("Max payout at expiry", `${btc(maxPayout)} (${btcShort(unitCol)}/token)`),
    row("Pool contract", verifyLabel),
    row("Date", dayTime(pool.expiry)),
    row(r.action === "buy" ? "You pay today" : "You receive today", totalSats === null ? "—" : btc(totalSats), "tot"),
  ].join("");

  const risk = r.action === "sell"
    ? `Selling ${r.quantity} ${label} token${r.quantity === 1 ? "" : "s"} exchanges them for ${totalSats !== null ? btc(totalSats) : "the desk’s bid"} today instead of holding to ${dayTime(pool.expiry)}. Send the exact token quantity to the deposit address shown after confirming; the desk pays Bitcoin directly to your wallet.`
    : pool.role === "protect" && r.token === "long"
      ? `Each LONG token pays Bitcoin if DIA’s BTC/USD fixing on ${day(pool.expiry)} is below ${price(pool.strikeCents)}, up to ${btcShort(unitCol)} at ${price(pool.limitCents)}. Below ${price(pool.limitCents)} nothing further is paid; above ${price(pool.strikeCents)} it expires worthless. Network difficulty and fees stay with you.`
      : pool.role === "protect" && r.token === "short"
        ? `Each SHORT token pays ${btcShort(unitCol)} if DIA’s BTC/USD fixing is at or above ${price(pool.strikeCents)}, and drops linearly to zero at or below ${price(pool.limitCents)}. You can lose everything you pay for these tokens if Bitcoin falls to the Protection Limit.`
        : pool.role === "exposure" && r.token === "long"
          ? `Each LONG token pays Bitcoin if DIA’s BTC/USD fixing on ${day(pool.expiry)} is above ${price(pool.strikeCents)}, up to ${btcShort(unitCol)} at ${price(pool.limitCents)}. At or below ${price(pool.strikeCents)} it expires worthless.`
          : `Each SHORT token pays ${btcShort(unitCol)} if DIA’s BTC/USD fixing is at or below ${price(pool.strikeCents)}, and drops linearly to zero at or above ${price(pool.limitCents)}. You can lose everything you pay for these tokens if Bitcoin rallies to the Cap.`;

  const ack = r.action === "sell"
    ? `I understand I am selling ${r.quantity} ${label} token${r.quantity === 1 ? "" : "s"} at the desk’s live bid and giving up their settlement payout on ${day(pool.expiry)}.`
    : `I understand these tokens settle in Bitcoin on DIA’s BTC/USD price on ${day(pool.expiry)} (not network difficulty), and I can lose the full ${totalSats !== null ? btcShort(totalSats) : "purchase cost"}.`;

  let statusLine = "";
  if (!pool.live) statusLine = "Pool deployment waits for desk float. Indicative terms only.";
  else if (r.verified === false) statusLine = `<span class="warn-note">${esc(r.verifyNote || "Pool contract verification failed.")}</span>`;
  else if (r.quoting) statusLine = "Asking the desk for a firm 60-second token quote…";
  else if (order?.status === "filled") statusLine = `Filled · ${order.fillTxid ? txLink(order.fillTxid) : "settled to your wallet"}`;
  else if (order?.status === "minting") statusLine = "Deposit arrived. Minting pool tokens and delivering to your wallet…";
  else if (order?.status === "refunded") statusLine = `Deposit returned · ${order.refundTxid ? txLink(order.refundTxid) : "back in your wallet"}`;
  else if (firm && order) {
    statusLine = r.action === "buy"
      ? `Firm quote: <b class="mono">${btc(BigInt(order.totalSats))}</b> · holds for <span class="mono" data-until="${order.deadline}">${clock(order.deadline - now())}</span>`
      : `Firm bid: <b class="mono">${btc(BigInt(order.totalSats))}</b> · send <b class="mono">${order.quantity}</b> tokens to <span class="mono">${esc(shortAddress(order.payAddress))}</span> within <span class="mono" data-until="${order.deadline}">${clock(order.deadline - now())}</span>`;
  } else if (r.note) statusLine = esc(r.note);
  else if (order) statusLine = "That quote lapsed. Ask again for a fresh 60-second price.";
  else statusLine = r.agreed ? "" : "Tick the box to ask the desk for a firm 60-second quote.";

  let button = "";
  if (!pool.live) button = `<button type="button" class="btn grow" disabled>Awaiting desk float</button>`;
  else if (r.verified === false) button = `<button type="button" class="btn grow" disabled>Pool verification failed</button>`;
  else if (!state.address) button = `<button type="button" class="btn grow" data-act="connect">Connect wallet</button>`;
  else if (order?.status === "filled") button = `<button type="button" class="btn grow" data-act="close">Done</button>`;
  else if (firm && order && r.agreed && r.action === "buy") button = `<button type="button" class="btn grow" data-act="hpSend">Send ${btc(BigInt(order.totalSats))} from your wallet</button>`;
  else if (firm && order && r.agreed && r.action === "sell") button = `<button type="button" class="btn grow" disabled>Waiting for ${order.quantity} token${order.quantity === "1" ? "" : "s"} at deposit address</button>`;
  else if (r.agreed && !r.quoting) button = `<button type="button" class="btn grow" data-act="hpAsk">Ask for a firm price</button>`;
  else button = `<button type="button" class="btn grow" disabled>${r.action === "buy" ? "Confirm and buy tokens" : "Confirm and sell tokens"}</button>`;

  const sellDepositBlock = firm && order && r.action === "sell"
    ? `<div class="rows">${row("Send tokens to", esc(order.payAddress))}${row("Asset ID", esc(order.assetId))}${row("Quantity", `${order.quantity} token${order.quantity === "1" ? "" : "s"}`)}</div>`
    : "";

  const details = pool.live
    ? `<details class="more"><summary>Tokenized pool details</summary>
        <dl class="dl mono">
          <dt>Pool</dt><dd>${esc(pool.poolAddress ?? "—")}</dd>
          <dt>Control ID</dt><dd>${esc(pool.ctrlId ?? "—")}</dd>
          <dt>Long token</dt><dd>${esc(pool.longId ?? "—")}</dd>
          <dt>Short token</dt><dd>${esc(pool.shortId ?? "—")}</dd>
          <dt>Oracle key</dt><dd>${esc(pool.oraclePubkey ?? "—")}</dd>
          <dt>PULSE key</dt><dd>${esc(pool.pulseKey ?? "—")}</dd>
          <dt>Pool pot</dt><dd>${btc(BigInt(pool.potSats))} (${pool.issuedUnits} PH/s)</dd>
          <dt>Desk inventory</dt><dd>${pool.deskLongUnits} LONG · ${pool.deskShortUnits} SHORT</dd>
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
    <p class="sub">${totalSats !== null && spot > 0 ? `${usd(usdOf(totalSats, spot))} at ${price(spot)}. ${order ? "Firm 60s desk quote" : "Indicative until the desk confirms"}.` : "Indicative pricing."}</p>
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

function renderOverlay(): void {
  overlay.innerHTML = state.connect
    ? connectHtml()
    : state.review
      ? reviewHtml(state.review)
      : state.poolReview
        ? poolReviewHtml(state.poolReview)
        : "";
  const id = route().id;
  document.body.classList.toggle("locked", state.review !== null || state.poolReview !== null || state.connect || Boolean(route().name === "positions" && id && find(id)));
}

function openReview(product: Product): void {
  const live = liveFor(product);
  if (!live || unquotable(live)) return;
  state.review = { product, terms: live.terms, indicative: live.premium, spotCents: live.spot, agreed: false, quoting: false, quote: null, note: "" };
  state.poolReview = null;
  state.connect = false;
  renderOverlay();
  overlay.querySelector<HTMLElement>(".back")?.focus();
}

function openPoolReview(mode: HashpriceMode): void {
  const pool = selectedPool(mode);
  if (!pool) return;
  const r: PoolReview = {
    pool,
    token: state.hashprice.token,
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
        r.verifyNote = "Could not fetch Arkade server keys to verify the pool contract.";
        renderOverlay();
      });
  }
}

/** Back from the connect drawer to the review it was opened from, or close the review. */
function closeOverlay(): void {
  if (state.connect) {
    state.connect = false;
    state.connectError = "";
  } else {
    quoteGen++;
    state.review = null;
    state.poolReview = null;
  }
  renderOverlay();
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
    token: r.token,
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
  }
  r.quoting = false;
  renderOverlay();
}

function openPoolOrderWallet(order: ClientPoolOrder): void {
  const params: Record<string, string> = { flow: "send", position: `pool:${order.orderId}` };
  const back = pageCallback(location.href, { ...params, popup: "1" });
  if (!callbackAllowed(back)) {
    state.notice = "The wallet only returns to an https page, or to localhost.";
    render();
    return;
  }
  const request = paymentUri(order.payAddress, BigInt(order.totalSats));
  const url = walletAppUrl(WALLET_URL, "send", back, request);
  if (!remember(`pool:${order.orderId}`)) {
    state.notice = "This browser is not keeping the wallet’s return. Try again in a moment.";
    render();
    return;
  }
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
  state.poolHoldings = [];
  state.poolOrders = [];
  recovery?.close();
  recovery = null;
  if (!address) return;
  void refreshBalance();
  void refreshPoolAccount();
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
  if (hp.status === "fulfilled" && hp.value) {
    if (!state.networkHashprice || state.networkHashprice.satsPerPhDay !== hp.value.satsPerPhDay) changed = true;
    state.networkHashprice = hp.value;
  }
  if (catalog.status === "fulfilled" && catalog.value) {
    if (!state.pools || state.pools.pools.length !== catalog.value.pools.length) changed = true;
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
    return Math.round(Math.max(vh < 760 ? 90 : 120, Math.min(level, onScreen, W * 1.1)));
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
  if (!main || !document.querySelector(".ts-col") || !matchMedia("(min-width: 1101px)").matches) {
    main?.classList.remove("fitting", "snug", "tight-1", "tight-2");
    main?.style.removeProperty("--air");
    for (const el of main?.querySelectorAll(".gone") ?? []) el.classList.remove("gone");
    drawChartsOnce();
    return;
  }
  main.classList.remove("tight-1", "tight-2", "snug");
  main.classList.add("fitting");
  main.style.removeProperty("--air");
  for (const el of main.querySelectorAll(".gone")) el.classList.remove("gone");
  const fits = () => document.documentElement.scrollHeight <= window.innerHeight;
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

function drawCharts(): void {
  if (document.querySelector(".ts-col")) fitTermSheet();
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
    } else if (kind === "hashprice") {
      const mode: HashpriceMode = host.dataset.mode === "exposure" ? "exposure" : "protect";
      const pool = selectedPool(mode);
      const spot = state.spot ?? state.pools?.spotCents ?? null;
      const unitPrice = pool ? unitTokenPrice(pool, state.hashprice.token, state.hashprice.action) : null;
      if (pool && spot && unitPrice !== null) {
        host.innerHTML = poolValueChart({
          kind: pool.kind,
          token: state.hashprice.token,
          action: state.hashprice.action,
          strikeCents: pool.strikeCents,
          limitCents: pool.limitCents,
          unitCollateral: BigInt(pool.unitCollateral),
          minedSatsPerPh: BigInt(pool.minedSatsPerPh),
          quantity: state.hashprice.ph,
          unitPriceSats: unitPrice,
          width: W,
          height: H,
          spotCents: spot,
          fixCents: pool.settledPriceCents ? Number(pool.settledPriceCents) : undefined,
        });
      }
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
  if (r.name === "earn") content = r.mode === "carry" ? underwriteView() : earnView();
  else if (r.name === "protect") content = protectView();
  else if (r.name === "hashprice") content = hashpriceView(r.hpMode ?? "protect");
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
    case "hpToken":
      state.hashprice.token = v === "short" ? "short" : "long";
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
  if (state.review || state.poolReview || state.connect) closeOverlay();
  else if (route().id && find(route().id ?? "")) location.hash = "#/positions";
});

window.addEventListener("hashchange", () => {
  if (state.review || state.poolReview || state.connect) {
    quoteGen++;
    state.review = null;
    state.poolReview = null;
    state.connect = false;
  }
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
    if (state.review || state.poolReview) renderOverlay();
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
