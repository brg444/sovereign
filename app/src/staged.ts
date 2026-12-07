import { DESK_SPREAD_BPS, QUOTE_TTL_S } from "../../protocol/constants.ts";
import type { SurfacePoint } from "../../protocol/deribit.ts";
import { btc, btcPlain, btcShort, clock, dayLocal, esc, pct, price, termPct, timeLocal, usd, usdOf } from "./format.ts";
import { FLOW_STEPS, flowHref, type Flow, type Product, type Step } from "./routes.ts";
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  chanceBeyond,
  derivedNotional,
  earnTerms,
  expiryFor,
  indicativePremium,
  premiumRate,
  protectTerms,
  underwriteTerms,
  type OptionTerms,
} from "./terms.ts";

/**
 * The staged flows. Each asks one question at a time and fills in the deal as
 * a sentence while the person answers; the terms, the outcomes and the risk
 * come together on the last step, "Your deal", and the full term sheet stays
 * one link away. A desktop window keeps the answered steps as lines above the
 * open one and the deal so far beside them; a phone shows one step per screen.
 *
 * Everything here is a pure function of what the person has picked and of
 * today's prices. The page (main.ts) owns the state and the events.
 */

/** What the person has picked in one flow. `near` is the cap for capped upside, else where the range starts; `far` is where it stops. */
export type Picks = { amount: bigint; days: number; near: number; far: number };

export type Ctx = {
  spot: number | null;
  points: SurfacePoint[] | null;
  now: number;
  /** The connected wallet's balance, when it is known. */
  balance: bigint | null;
  /** The least and most one contract can lock. */
  min: bigint;
  max: bigint;
  feedNote: string;
  /** Today's price, as the page head shows it. */
  spotHtml: string;
};

/** The click actions the page already handles for each flow's choices. */
export const ACT: Record<Flow, { amount: string; days: string; near: string; far: string }> = {
  cap: { amount: "earnAmount", days: "earnDays", near: "earnCap", far: "" },
  carry: { amount: "uwAmount", days: "uwDays", near: "uwStrike", far: "uwLimit" },
  protect: { amount: "protAmount", days: "protDays", near: "protStrike", far: "protLimit" },
};

export const FLOW_PRODUCT: Record<Flow, Product> = { cap: "earn", carry: "underwrite", protect: "protect" };
const PRODUCT_FLOW: Record<Product, Flow | null> = { earn: "cap", underwrite: "carry", protect: "protect", upside: null };

export const TITLE: Record<Flow, string> = {
  cap: "Sell your upside",
  carry: "Sell downside protection",
  protect: "Protect your Bitcoin",
};

const LABEL: Record<Flow, Partial<Record<Step, string>>> = {
  cap: { amount: "BTC locked", date: "Date", cap: "Cap", deal: "Your deal" },
  carry: { amount: "BTC locked", date: "Date", start: "Where losses start", stop: "Where all is lost", deal: "Your deal" },
  protect: { amount: "BTC hedged", date: "Date", start: "Where it starts", stop: "Where payout caps", deal: "Your deal" },
};

/** The mark's rising line, drawn over and over while the desk prices. */
export const WAIT = `<svg class="st-wait" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M2.5 21l4-3.5h3.5l3.5-6.75L16 7h5.5" fill="none" stroke="currentColor" stroke-width="2"/></svg>`;

export const CHEV_R = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`;
export const CHEV_L = `<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`;
const ICON_LOCK = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="5" y="11" width="14" height="9"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
const ICON_DAY = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="4" y="5" width="16" height="15"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>`;

const DAY = 86_400;

// ---------------------------------------------------------------------------
// Terms and prices for a set of picks
// ---------------------------------------------------------------------------

export function flowTerms(flow: Flow, p: Picks, spotCents: number, now: number): OptionTerms {
  if (flow === "cap") return earnTerms({ collateral: p.amount, days: p.days, capPct: p.near, spotCents, now });
  if (flow === "carry") return underwriteTerms({ collateral: p.amount, days: p.days, strikePct: p.near, limitPct: p.far, spotCents, now });
  return protectTerms({ notional: p.amount, days: p.days, strikePct: p.near, limitPct: p.far, spotCents, now });
}

type Quoted = { terms: OptionTerms; premium: bigint | null };

function quote(flow: Flow, p: Picks, ctx: Ctx): Quoted | null {
  if (ctx.spot === null) return null;
  const terms = flowTerms(flow, p, ctx.spot, ctx.now);
  const ind = ctx.points ? indicativePremium(terms, ctx.spot, ctx.points, ctx.now) : null;
  return { terms, premium: ind?.premium ?? null };
}

function dollars(sats: bigint | number, cents: number): string {
  return usd(usdOf(sats, cents));
}

function daysOf(expiry: number, now: number): number {
  return Math.max(1, Math.round((expiry - now) / DAY));
}

/** The lowest and highest single-term return a flow pays across its remaining price choices, for the picked amount and term. */
export function yieldRange(
  flow: "cap" | "carry",
  p: Picks,
  ctx: Ctx,
  fixedNear?: number,
): { lo: number; hi: number; loSats: bigint; hiSats: bigint } | null {
  const found: Array<{ term: number; sats: bigint }> = [];
  const nears = fixedNear !== undefined ? [fixedNear] : flow === "cap" ? CAPS : UW_STRIKES;
  const fars = flow === "cap" ? [0] : LIMITS;
  for (const near of nears) {
    for (const far of fars) {
      const q = quote(flow, { ...p, near, far }, ctx);
      if (q && q.premium !== null) found.push({ term: premiumRate(q.terms, q.premium, ctx.now).term, sats: q.premium });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => a.term - b.term);
  const lo = found[0]!;
  const hi = found[found.length - 1]!;
  return { lo: lo.term, hi: hi.term, loSats: lo.sats, hiSats: hi.sats };
}

/** The lowest and highest cost Protect charges across its remaining price choices, for the picked amount and term. */
export function protectCostRange(
  p: Picks,
  ctx: Ctx,
  fixedNear?: number,
): { loSats: bigint; hiSats: bigint } | null {
  const found: bigint[] = [];
  const nears = fixedNear !== undefined ? [fixedNear] : STRIKES;
  for (const near of nears) {
    for (const far of LIMITS) {
      const q = quote("protect", { ...p, near, far }, ctx);
      if (q && q.premium !== null) found.push(q.premium);
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { loSats: found[0]!, hiSats: found[found.length - 1]! };
}

function termRangeText(r: { lo: number; hi: number }): string {
  const lo = termPct(r.lo);
  const hi = termPct(r.hi);
  return lo === hi ? hi : `${lo.replace(/%$/, "")} to ${hi}`;
}

function moneyRangeText(r: { loSats: bigint; hiSats: bigint }, spotCents: number): string {
  const lo = dollars(r.loSats, spotCents);
  const hi = dollars(r.hiSats, spotCents);
  return lo === hi ? hi : `${lo} to ${hi}`;
}

/** "15% chance", or "" when the market gives no reading. */
export function chanceText(levelCents: number, above: boolean, expiry: number, ctx: Ctx): string {
  if (ctx.spot === null || !ctx.points) return "";
  const p = chanceBeyond({ levelCents, above, spotCents: ctx.spot, points: ctx.points, expiry, now: ctx.now });
  if (p === null) return "";
  const whole = Math.round(p * 100);
  return whole < 1 ? "under 1% chance" : `${whole}% chance`;
}

/** "a 41% chance", "an 8% chance". */
function aChance(text: string): string {
  return /^(8|11|18)/.test(text) ? `an ${text}` : text.startsWith("under") ? `an ${text}` : `a ${text}`;
}

// ---------------------------------------------------------------------------
// The deal as a sentence
// ---------------------------------------------------------------------------

export function term(text: string, href?: string): string {
  return href ? `<a class="term" href="${href}">${text}</a>` : `<span class="term">${text}</span>`;
}

function blank(text: string): string {
  return `<span class="st-blank">${text}</span>`;
}

/** The deal so far, filled in up to the step the person is on. Filled terms link back to their step. */
export function saidHtml(flow: Flow, step: Step, p: Picks, ctx: Ctx, links: boolean): string {
  const steps = FLOW_STEPS[flow];
  const at = step === "terms" ? steps.length - 1 : steps.indexOf(step);
  const q = quote(flow, p, ctx);
  const to = (s: Step) => (links && s !== step ? flowHref(flow, s) : undefined);
  const amount = term(btc(p.amount), to("amount"));
  const date = at >= 1 ? term(dayLocal(expiryFor(p.days, ctx.now)), to("date")) : blank("a date");
  if (flow === "cap") {
    const cap = at >= 2 && q ? term(price(q.terms.strike), to("cap")) : blank("a price");
    return `Lock ${amount} until ${date} with a cap at ${cap}.`;
  }
  const start = at >= 2 && q ? term(price(q.terms.strike), to("start")) : blank("a price");
  const stop = at >= 3 && q ? term(price(q.terms.floor), to("stop")) : blank("a lower price");
  return flow === "carry"
    ? `Lock ${amount} until ${date} and cover any drop in price from ${start} down to ${stop}.`
    : `Protect ${amount} until ${date}, from ${start} down to ${stop}.`;
}

// ---------------------------------------------------------------------------
// Earn's first screen: the two trade-offs, each led by what it pays
// ---------------------------------------------------------------------------

export function startView(ctx: Ctx, capped: Picks, downside: Picks): string {
  const a = yieldRange("cap", { ...capped, days: 30 }, ctx);
  const b = yieldRange("carry", { ...downside, days: 30 }, ctx);
  const rate = (r: { lo: number; hi: number } | null) => (r ? `${termRangeText(r)} <small class="st-period">for 30 days</small>` : "—");
  const caption = a || b
    ? "Paid up front for a 30-day contract, as a share of the Bitcoin you lock. Payouts move with the market."
    : esc(ctx.feedNote || "Payouts appear as soon as today’s prices load.");
  return `
<div class="st-start">
  <h1 class="st-h1">Get paid today on the Bitcoin you hold</h1>
  <p class="st-lede">Lock Bitcoin in a contract until a date you choose and earn a yield on it, paid to you up front.</p>
  <h2 class="st-h2">Choose your strategy</h2>
  <div class="st-cards">
    <a class="st-card" href="${flowHref("cap", "amount")}">
      <span class="st-apy mono">${rate(a)}</span>
      <b>Sell your upside</b>
      <span class="st-card-p">You keep all your Bitcoin if the price falls and stop gaining above a cap you set.</span>
      <span class="st-card-go">Start${CHEV_R}</span>
    </a>
    <a class="st-card" href="${flowHref("carry", "amount")}">
      <span class="st-apy mono">${rate(b)}</span>
      <b>Sell downside protection</b>
      <span class="st-card-p">You keep every gain and lose Bitcoin below a price you set, up to all that you lock.</span>
      <span class="st-card-go">Start${CHEV_R}</span>
    </a>
  </div>
  <p class="st-cap">${caption} <a href="#/how">See how it works</a></p>
  <div class="st-facts">
    <div><b>Held by a contract</b><span>Your Bitcoin sits in a Bitcoin contract until the date and never in the desk’s account or ours.</span></div>
    <div><b>Nothing to liquidate</b><span>One price on the last day decides the outcome, so there are no margin calls before then.</span></div>
    <div><b>Paid automatically</b><span>The payout arrives in your wallet in Bitcoin, and both sides are refunded if no price is published.</span></div>
  </div>
  <p class="st-miners"><a href="#/hashprice">Hashprice contracts for miners</a></p>
</div>`;
}

// ---------------------------------------------------------------------------
// One step: its question, its choices and what each choice pays or costs
// ---------------------------------------------------------------------------

export type Opt = { act: string; v: string | number | bigint; on: boolean; main: string; sub: string; lead: string; tail: string; mono?: boolean };

export function optsHtml(aria: string, opts: Opt[], cls = ""): string {
  return `<div class="st-opts${cls ? ` ${cls}` : ""}" role="radiogroup" aria-label="${aria}">${opts
    .map(
      (o) => `<button type="button" role="radio" aria-checked="${o.on}" class="st-opt" data-act="${o.act}" data-v="${String(o.v)}">
  <span class="st-radio" aria-hidden="true"></span>
  <span class="st-ol"><b${o.mono ? ' class="mono"' : ""}>${o.main}</b><span>${o.sub}</span></span>
  <span class="st-or"><b class="mono">${o.lead}</b>${o.tail ? `<span>${o.tail}</span>` : ""}</span>
</button>`,
    )
    .join("")}</div>`;
}

type Body = { ask: string; sub: string; controls: string; caption: string; line: string };

function amountBody(flow: Flow, p: Picks, ctx: Ctx): Body {
  const act = ACT[flow].amount;
  const presets = AMOUNTS.filter((a) => a >= ctx.min && a <= ctx.max);
  const max = ctx.balance !== null && ctx.balance >= ctx.min ? (ctx.balance < ctx.max ? ctx.balance : ctx.max) : null;
  const chips =
    presets.map((a) => `<button type="button" aria-pressed="${a === p.amount}" data-act="${act}" data-v="${a}">${btcShort(a)}</button>`).join("") +
    (max !== null ? `<button type="button" aria-pressed="${max === p.amount && !presets.includes(max)}" data-act="${act}" data-v="${max}">Max</button>` : "");
  const controls = `
<label class="st-amt">
  <span class="mono st-cur" aria-hidden="true">₿</span>
  <input class="mono" data-input="amount" data-flow="${flow}" inputmode="decimal" autocomplete="off" spellcheck="false" aria-label="${flow === "protect" ? "BTC hedged" : "BTC locked"}" value="${btcPlain(p.amount)}">
  <span class="st-usd" data-amt-usd>${ctx.spot === null ? "" : `${dollars(p.amount, ctx.spot)} today`}</span>
</label>
<div class="st-chips">${chips}</div>
<p class="st-help">${
    flow === "protect"
      ? "This Bitcoin never leaves your wallet. The only thing you send is the price of the protection."
      : `${ctx.balance !== null ? `You have ${btcShort(ctx.balance)} in your wallet. ` : ""}A single contract takes between ${btcShort(ctx.min)} and ${btcShort(ctx.max)}.`
  }</p>`;
  let line = "";
  if (flow !== "protect" && ctx.spot !== null) {
    const r = yieldRange(flow, p, ctx);
    const days = daysOf(expiryFor(p.days, ctx.now), ctx.now);
    if (r) line = `Locking ${btcShort(p.amount)} for ${days} days pays <b>${moneyRangeText(r, ctx.spot)} today</b>, which is ${termRangeText(r)} of your Bitcoin.`;
  }
  return {
    ask: flow === "protect" ? "How much Bitcoin do you want to protect?" : "How much Bitcoin do you want to lock?",
    sub: "",
    controls,
    caption: "",
    line,
  };
}

function dateBody(flow: Flow, p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = TENORS.map((days) => {
    const expiry = expiryFor(days, ctx.now);
    let lead = "—";
    let tail = "";
    if (flow === "protect") {
      const r = protectCostRange({ ...p, days }, ctx);
      if (r && ctx.spot !== null) lead = `from ${dollars(r.loSats, ctx.spot)}`;
    } else {
      const r = yieldRange(flow, { ...p, days }, ctx);
      if (r && ctx.spot !== null) {
        lead = `up to ${dollars(r.hiSats, ctx.spot)}`;
        tail = `up to ${termPct(r.hi)}`;
      } else if (r) {
        lead = `up to ${termPct(r.hi)}`;
      }
    }
    return { act: ACT[flow].days, v: days, on: days === p.days, main: `${daysOf(expiry, ctx.now)} days`, sub: `until ${dayLocal(expiry)}`, lead, tail };
  });
  const at = timeLocal(expiryFor(p.days, ctx.now));
  const note = flow === "protect"
    ? `<div class="st-note">${ICON_DAY}<p><b>Only the price on the last day counts.</b> Protection pays on the price at ${at} your time that day, so a fall in price that has recovered by then pays nothing.</p></div>`
    : `<div class="st-note">${ICON_LOCK}<p><b>There is no way out before the date.</b> Once the contract opens, your Bitcoin cannot be sold or withdrawn until it ends at ${at} your time.</p></div>`;
  return {
    ask: flow === "protect" ? "How long do you want protection for?" : "How long can you leave it locked?",
    sub: "",
    controls: optsHtml("Term", opts) + note,
    caption: flow === "protect"
      ? "Minimum cost across the price ranges you can pick in the next two steps."
      : `Exact payout depends on the ${flow === "cap" ? "cap you pick next" : "price range you pick in the next two steps"}.`,
    line: "",
  };
}

export const CHANCES = "These chances are what option prices imply today, not a forecast.";

function todayLine(ctx: Ctx): string {
  return ctx.spot === null ? "" : `Bitcoin’s price is ${price(ctx.spot)} today. `;
}

/** "1.3% · 15% chance" under an upfront payout. */
function paidTail(q: Quoted | null, chance: string, ctx: Ctx): string {
  const share = q && q.premium !== null ? termPct(premiumRate(q.terms, q.premium, ctx.now).term) : "";
  return [share, chance].filter(Boolean).join(`<i class="st-sep"> · </i>`);
}

function yieldLead(q: Quoted | null, ctx: Ctx): string {
  if (!q || q.premium === null) return "—";
  return ctx.spot !== null ? `${dollars(q.premium, ctx.spot)} today` : termPct(premiumRate(q.terms, q.premium, ctx.now).term);
}

function earnsLine(what: string, q: Quoted | null, ctx: Ctx): string {
  if (!q || q.premium === null || ctx.spot === null) return "";
  const rate = premiumRate(q.terms, q.premium, ctx.now);
  return `${what} <b>${dollars(q.premium, ctx.spot)} today</b>, which is ${termPct(rate.term)} of your Bitcoin for ${rate.days} days.`;
}

function capBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = CAPS.map((cap) => {
    const q = quote("cap", { ...p, near: cap }, ctx);
    return {
      act: ACT.cap.near,
      v: cap,
      on: cap === p.near,
      main: q ? price(q.terms.strike) : `+${cap}%`,
      sub: `${cap}% above today`,
      lead: yieldLead(q, ctx),
      tail: paidTail(q, q ? chanceText(q.terms.strike, true, q.terms.expiry, ctx) : "", ctx),
      mono: true,
    };
  });
  return {
    ask: "Where should your gains stop?",
    sub: `${todayLine(ctx)}A cap closer to today’s price pays more and is more likely to be reached.`,
    controls: optsHtml("Cap", opts),
    caption: CHANCES,
    line: earnsLine("This cap pays", quote("cap", p, ctx), ctx),
  };
}

function carryStartBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = UW_STRIKES.map((strike) => {
    const q = quote("carry", { ...p, near: strike }, ctx);
    const r = yieldRange("carry", p, ctx, strike);
    const share = r ? `up to ${termPct(r.hi)}` : "";
    const chance = q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "";
    return {
      act: ACT.carry.near,
      v: strike,
      on: strike === p.near,
      main: q ? price(q.terms.strike) : `−${strike}%`,
      sub: `${strike}% below today`,
      lead: r && ctx.spot !== null ? `up to ${dollars(r.hiSats, ctx.spot)}` : r ? `up to ${termPct(r.hi)}` : "—",
      tail: [share, chance].filter(Boolean).join(`<i class="st-sep"> · </i>`),
      mono: true,
    };
  });
  return {
    ask: "Below what price would you start losing Bitcoin?",
    sub: `${todayLine(ctx)}A price closer to today’s pays more and is more likely to be reached. Exact payout depends on the lower price you choose next.`,
    controls: optsHtml("Where losses start", opts),
    caption: CHANCES,
    line: "",
  };
}

function carryStopBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = LIMITS.map((limit) => {
    const q = quote("carry", { ...p, far: limit }, ctx);
    return {
      act: ACT.carry.far,
      v: limit,
      on: limit === p.far,
      main: q ? price(q.terms.floor) : `−${limit}%`,
      sub: `${limit}% below the start`,
      lead: yieldLead(q, ctx),
      tail: paidTail(q, q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "", ctx),
      mono: true,
    };
  });
  return {
    ask: "At what price is all of it lost?",
    sub: "Between the two prices you offset the buyer’s dollar fall from your locked Bitcoin, and at this lower price none of it comes back.",
    controls: optsHtml("Where all is lost", opts),
    caption: CHANCES,
    line: earnsLine("These prices pay", quote("carry", p, ctx), ctx),
  };
}

function costLead(q: Quoted | null, ctx: Ctx): string {
  return q && q.premium !== null && ctx.spot !== null ? dollars(q.premium, ctx.spot) : "—";
}

function protectStartBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = STRIKES.map((strike) => {
    const q = quote("protect", { ...p, near: strike }, ctx);
    const r = protectCostRange(p, ctx, strike);
    return {
      act: ACT.protect.near,
      v: strike,
      on: strike === p.near,
      main: q ? price(q.terms.strike) : strike === 0 ? "Today" : `−${strike}%`,
      sub: strike === 0 ? "today’s price" : `${strike}% below today`,
      lead: r && ctx.spot !== null ? `from ${dollars(r.loSats, ctx.spot)}` : "—",
      tail: strike === 0 ? "pays from the first dollar" : `you absorb the first ${strike}%`,
      mono: true,
    };
  });
  const q = quote("protect", p, ctx);
  const chance = q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "";
  return {
    ask: "At what price should it start paying?",
    sub: `${todayLine(ctx)}Protection that starts closer to today’s price costs more. Exact cost depends on where the payout caps, chosen next.`,
    controls: optsHtml("Where protection starts", opts),
    caption: q && chance ? `Option prices imply ${aChance(chance)} that Bitcoin’s price ends below ${price(q.terms.strike)}, which is not a forecast.` : "",
    line: "",
  };
}

function protectStopBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = LIMITS.map((limit) => {
    const q = quote("protect", { ...p, far: limit }, ctx);
    return {
      act: ACT.protect.far,
      v: limit,
      on: limit === p.far,
      main: q ? price(q.terms.floor) : `−${limit}%`,
      sub: `${limit}% below the start`,
      lead: costLead(q, ctx),
      tail: q ? `caps at ${btcShort(q.terms.collateral)} (${dollars(q.terms.collateral, q.terms.floor)} here)` : "",
      mono: true,
    };
  });
  const q = quote("protect", p, ctx);
  const chance = q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "";
  return {
    ask: "How far down should the payout grow?",
    sub: "Down to this price the contract offsets the full dollar fall on your BTC hedged in Bitcoin. Below it you still receive that full Bitcoin payout, which does not grow further.",
    controls: optsHtml("Where payout caps", opts),
    caption: q && chance ? `Option prices imply ${aChance(chance)} that Bitcoin’s price ends below ${price(q.terms.floor)}, which is not a forecast.` : "",
    line: q && q.premium !== null && ctx.spot !== null ? `You pay <b>${dollars(q.premium, ctx.spot)} once, today</b>, and that is the most you can lose.` : "",
  };
}

function bodyFor(flow: Flow, step: Step, p: Picks, ctx: Ctx): Body {
  if (step === "amount") return amountBody(flow, p, ctx);
  if (step === "date") return dateBody(flow, p, ctx);
  if (flow === "cap") return capBody(p, ctx);
  if (flow === "carry") return step === "start" ? carryStartBody(p, ctx) : carryStopBody(p, ctx);
  return step === "start" ? protectStartBody(p, ctx) : protectStopBody(p, ctx);
}

/** An answered step in a few words, for the line of answers above the open step. */
function short(flow: Flow, step: Step, p: Picks, ctx: Ctx, q: Quoted | null): string {
  if (step === "amount") return btc(p.amount);
  if (step === "date") return dayLocal(expiryFor(p.days, ctx.now));
  if (!q) return "";
  if (step === "cap" || step === "start") return price(q.terms.strike);
  return price(q.terms.floor);
}

const LEGEND: Record<Flow, string> = { cap: "Sell your upside", carry: "Sell downside protection", protect: "With protection" };
const CHART: Record<Flow, string> = { cap: "earn", carry: "underwrite", protect: "protect" };

function chartHtml(kind: string, legend: string): string {
  return `<div class="chart" data-chart="${kind}"></div>
<p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>${legend}</span></p>`;
}

/** The deal so far, beside the steps on a desktop window: the sentence, then what it pays or costs once every term is picked. */
function sideHtml(flow: Flow, step: Step, p: Picks, ctx: Ctx, q: Quoted | null, ready: boolean): string {
  let rest = "";
  if (ready && q && q.premium !== null && ctx.spot !== null) {
    if (flow === "protect") {
      const share = (Number(q.premium) / Number(q.terms.notional)) * 100;
      rest = `<p class="st-hero"><span class="mono">${dollars(q.premium, ctx.spot)}</span> once, today</p>
<p class="sub">${pct(share)} of the BTC hedged, and the most you can lose</p>
${chartHtml(CHART[flow], LEGEND[flow])}
<p class="st-hint">Cost valued at today’s price on the chart; settled in Bitcoin.</p>`;
    } else {
      const rate = premiumRate(q.terms, q.premium, ctx.now);
      rest = `<p class="st-hero"><span class="mono">${dollars(q.premium, ctx.spot)}</span> paid today</p>
<p class="sub">${pct(rate.term)} of your BTC locked for ${rate.days} days (${btcShort(q.premium)})</p>
${chartHtml(CHART[flow], LEGEND[flow])}
<p class="st-hint">Your Bitcoin stays locked until ${dayLocal(q.terms.expiry)}. Upfront payout is valued at today’s price on the chart; settled in Bitcoin.</p>`;
    }
  } else {
    rest = `<p class="st-hint">Your deal takes shape here as you answer, and ${
      flow === "protect" ? "its cost appears" : "what it pays appears"
    } once you have picked ${flow === "cap" ? "a cap" : "both prices"}.</p>`;
  }
  return `<aside class="card split-side fit st-side" aria-label="Your deal so far">
  <p class="st-said">${saidHtml(flow, step, p, ctx, false)}</p>
  ${rest}
</aside>`;
}

/**
 * One step of a flow. `why` is the reason these terms cannot be quoted, or "".
 * It holds the person on the first step (the amount is the cause) and on the
 * last question, where every term is set.
 */
export function stepView(flow: Flow, step: Step, p: Picks, ctx: Ctx, why: string): string {
  const steps = FLOW_STEPS[flow];
  const at = Math.max(0, steps.indexOf(step));
  const next = steps[at + 1] ?? "deal";
  const ready = at >= steps.length - 2;
  const landing = flow === "protect" && at === 0;
  const body = bodyFor(flow, step, p, ctx);
  const q = quote(flow, p, ctx);
  const cta = next === "deal" ? "See your deal" : "Continue";
  const held = why && (at === 0 || ready);
  const go = held
    ? `<p class="st-line warn-note">${why}</p><button type="button" class="btn" disabled>${cta}</button>`
    : `${body.line ? `<p class="st-line">${body.line}</p>` : ""}<a class="btn" href="${flowHref(flow, next)}">${cta}</a>`;
  const back = at === 0 ? "#/" : flowHref(flow, steps[at - 1]!);
  const done = at > 0
    ? `<nav class="st-done" aria-label="Your answers">${steps
        .slice(0, at)
        .map((s) => `<a href="${flowHref(flow, s)}" title="Change this"><span>${LABEL[flow][s]}</span> <b>${short(flow, s, p, ctx, q)}</b></a>`)
        .join("")}</nav>`
    : "";
  const head = landing
    ? `<div class="st-land">
    <h1 class="st-h1">Protect the dollar value of your Bitcoin</h1>
    <p class="st-lede">Hedge against a falling Bitcoin price. If it ends lower on the date you pick, the contract pays you the difference, up to a limit you set.</p>
  </div>`
    : `<div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>${TITLE[flow]}</b><span class="mono">${at + 1} of ${steps.length}</span></div>
  <div class="st-prog" aria-hidden="true">${steps.map((_, i) => `<i${i <= at ? ' class="on"' : ""}></i>`).join("")}</div>
  <div class="st-head"><h1 class="st-title">${TITLE[flow]}</h1>${ctx.spotHtml}</div>`;
  return `
<div class="st${landing ? " landing" : ""}">
  ${head}
  <div class="split ts-split st-cols">
    <section class="card split-main st-steps" aria-label="Steps">
      ${done}
      <div class="st-open">
        <div class="st-lab"><span class="st-n" aria-hidden="true">${at + 1}</span><span>${LABEL[flow][step] ?? ""}</span><span class="st-of">Step ${at + 1} of ${steps.length}</span></div>
        ${landing ? "" : `<p class="st-said">${saidHtml(flow, step, p, ctx, true)}</p>`}
        <h2 class="st-q">${body.ask}</h2>
        ${body.sub ? `<p class="st-sub">${body.sub}</p>` : ""}
        ${body.controls}
        ${body.caption ? `<p class="st-cap">${body.caption}</p>` : ""}
        <div class="st-go">${go}</div>
      </div>
    </section>
    ${sideHtml(flow, step, p, ctx, q, ready)}
  </div>
</div>`;
}

// ---------------------------------------------------------------------------
// Your deal: the outcomes, what the person takes on, and the firm price
// ---------------------------------------------------------------------------

export type Deal = {
  product: Product;
  terms: OptionTerms;
  /** The desk's estimate when the person reached this step. */
  indicative: bigint | null;
  spotCents: number;
  now: number;
  agreed: boolean;
  quoting: boolean;
  /** What the desk or the wallet last said, if anything. */
  note: string;
  /** A desk and an oracle are pinned, so firm prices can be asked for. */
  canQuote: boolean;
  connected: boolean;
  /** True when the user pasted a raw address without connecting a wallet signing key. */
  pastedAddress?: boolean;
  /** A firm price that still holds. */
  firm: { desk: string; premium: bigint; sendSats: bigint; until: number; keyMismatch: boolean } | null;
  /** A firm price was given and has run out. */
  lapsed: boolean;
  /** On a phone the deal is two screens: 1 the outcomes, 2 what you take on and the firm price. */
  part?: 1 | 2;
  /** Override where the "Change your choices" link returns. */
  backHref?: string;
};

/** The phone's split of a deal page: a Continue after the outcomes, a way back before the checks. */
export function partNext(): string {
  return `<div class="st-go st-part-next"><button type="button" class="btn" data-act="dealPart" data-v="2">Continue</button></div>`;
}
export function partBack(full: string): string {
  return `<div class="st-part-back"><button type="button" class="st-change" data-act="dealPart" data-v="1">${CHEV_L}Outcomes</button><a class="st-change st-full-link" href="${full}">Full terms${CHEV_R}</a></div>`;
}

function writes(product: Product): boolean {
  return product === "earn" || product === "underwrite";
}

function dealSaid(d: Deal, premium: bigint | null): string {
  const t = d.terms;
  const flow = PRODUCT_FLOW[d.product];
  const to = (text: string, step: Step) => term(text, flow ? flowHref(flow, step) : undefined);
  const date = dayLocal(t.expiry);
  const money = premium === null ? "" : `<span class="nowrap">${dollars(premium, d.spotCents)} today</span>`;
  if (d.product === "earn") {
    return `Lock ${to(btc(t.collateral), "amount")} until ${to(date, "date")} with a cap at ${to(price(t.strike), "cap")}${money ? `, and be paid ${money}` : ""}.`;
  }
  if (d.product === "underwrite") {
    return `Lock ${to(btc(t.collateral), "amount")} until ${to(date, "date")} and cover any drop in price from ${to(price(t.strike), "start")} down to ${to(price(t.floor), "stop")}${money ? `, and be paid ${money}` : ""}.`;
  }
  if (d.product === "protect") {
    return `Protect ${to(btc(t.notional), "amount")} until ${to(date, "date")}, from ${to(price(t.strike), "start")} down to ${to(price(t.floor), "stop")}${money ? `, for ${money}` : ""}.`;
  }
  return `Take part in a rise in price on ${term(btc(t.notional))} from ${term(price(t.strike))} up to ${term(price(t.floor))}, until ${term(date)}${money ? `, for ${money}` : ""}.`;
}

export function outcomes(d: Deal, money: string): Array<[string, string]> {
  const t = d.terms;
  const locked = btcShort(t.collateral);
  if (d.product === "earn") {
    return [
      [`If Bitcoin’s price ends at or below ${price(t.strike)}`, `All ${locked} comes back to your wallet, and the ${money} is yours to keep.`],
      [`If Bitcoin’s price ends above ${price(t.strike)}`, `You keep the ${money} and get back ${dollars(t.collateral, t.strike)} worth of Bitcoin, which is less than the ${locked} you locked.`],
    ];
  }
  if (d.product === "underwrite") {
    const mid = t.kind === 1 || t.kind === 4
      ? `You keep the ${money} and give up Bitcoin to cover the dollar fall on ${btcShort(derivedNotional(t))}, more of it the lower the price ends.`
      : `You keep the ${money} and lose Bitcoin for the fall in price, more of it the lower the price ends.`;
    return [
      [`If Bitcoin’s price ends at or above ${price(t.strike)}`, `All ${locked} comes back to your wallet, and the ${money} is yours to keep.`],
      [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, mid],
      [`If it ends at or below ${price(t.floor)}`, `You keep the ${money}, and none of the ${locked} you locked comes back.`],
    ];
  }
  if (d.product === "protect") {
    const mid = t.kind === 1 || t.kind === 4
      ? `The contract offsets the dollar fall on your BTC hedged in Bitcoin, reaching ${locked} (${dollars(t.collateral, t.floor)}) at ${price(t.floor)}.`
      : `The contract pays you in Bitcoin for the fall in price, reaching ${locked} (${dollars(t.collateral, t.floor)}) at ${price(t.floor)}.`;
    return [
      [`If Bitcoin’s price ends at or above ${price(t.strike)}`, `The contract pays nothing and the ${money} is not returned.`],
      [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, mid],
      [`If it ends below ${price(t.floor)}`, `You still receive the full ${locked}, whose dollar value moves with Bitcoin’s price; any further drop is yours.`],
    ];
  }
  return [
    [`If Bitcoin’s price ends at or below ${price(t.strike)}`, `The contract pays nothing and the ${money} is not returned.`],
    [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, `The contract pays you in Bitcoin for the rise in price, reaching ${dollars(t.collateral, t.floor)} at ${price(t.floor)}.`],
    [`If it ends above ${price(t.floor)}`, `You still receive the full ${locked}, which is worth more the higher the price ends.`],
  ];
}

export function takesOn(d: Deal, money: string): string {
  const t = d.terms;
  const date = dayLocal(t.expiry);
  const at = timeLocal(t.expiry);
  if (d.product === "earn") {
    return `Your Bitcoin is locked until ${date} with no early exit, so a fall in its price before then is yours in full, exactly as if you were holding it. Any rise in price above ${price(t.strike)} goes to the desk.`;
  }
  if (d.product === "underwrite") {
    const pace = t.kind === 1
      ? ", so you lose dollars twice as fast as you would by holding"
      : t.kind === 4 && t.strike > t.floor
        ? `, so you lose dollars ${(t.strike / (t.strike - t.floor)).toFixed(1).replace(/\.0$/, "")} times as fast as you would by holding`
        : "";
    return `Your Bitcoin is locked until ${date} with no early exit, and all of it is at risk. Below ${price(t.strike)} the desk takes Bitcoin from the contract as the price falls${pace}, and at ${price(t.floor)} none of it is left. A fall in price that recovers by the date costs you nothing.`;
  }
  if (d.product === "protect") {
    return `The ${money} is the most you can lose, and your Bitcoin stays in your wallet throughout. The payout depends only on the price at ${at} your time on ${date}, so a fall in price that recovers before then pays nothing.`;
  }
  return `The ${money} is the most you can lose. The payout depends only on the price at ${at} your time on ${date}, so a rise in price that fades before then pays nothing.`;
}

export function acknowledgment(d: Deal, money: string): string {
  const t = d.terms;
  const date = dayLocal(t.expiry);
  if (d.product === "earn") return `I understand that my ${btcShort(t.collateral)} is locked until ${date} and that above ${price(t.strike)} I get back less Bitcoin than I locked.`;
  if (d.product === "underwrite") {
    return `I understand that I can lose all ${btcShort(t.collateral)} if Bitcoin’s price ends at or below ${price(t.floor)} on ${date}, and that I lose Bitcoin at any ending price below ${price(t.strike)}.`;
  }
  if (d.product === "protect") return `I understand that this pays nothing at or above ${price(t.strike)}, that the Bitcoin payout caps at ${btcShort(t.collateral)} at or below ${price(t.floor)}, and that the ${money} is not returned.`;
  return `I understand that this pays nothing at or below ${price(t.strike)}, that the payout stops growing above ${price(t.floor)}, and that I can lose the whole ${money}.`;
}

export function kv(label: string, value: string, strong = false): string {
  return `<div class="kv${strong ? " tot" : ""}"><span>${label}</span><span class="${/\d/.test(value) ? "mono" : "txt"}">${value}</span></div>`;
}

/** The terms as a list, beside the deal on a desktop window. */
export function termRows(d: Deal, premium: bigint | null): string {
  const t = d.terms;
  const ends = `${dayLocal(t.expiry)}, ${timeLocal(t.expiry)} your time`;
  const money = premium === null ? "—" : dollars(premium, d.spotCents);
  const spread = DESK_SPREAD_BPS / 10_000;
  const sellerSide = writes(d.product);
  const spreadRow = premium === null ? "" : kv("Desk spread, already included", dollars(Number(premium) * (spread / (sellerSide ? 1 - spread : 1 + spread)), d.spotCents));
  if (sellerSide) {
    const rate = premium === null ? null : premiumRate(t, premium, d.now);
    return [
      kv("BTC locked", btc(t.collateral)),
      kv("Ends", ends),
      ...(d.product === "earn" ? [kv("Cap", price(t.strike))] : [kv("Losses start", price(t.strike)), kv("All is lost at", price(t.floor))]),
      kv("Paid to you today", money, true),
      kv("Upfront return", rate && premium !== null ? `${pct(rate.term)} for ${rate.days} days (${btcShort(premium)})` : "—"),
      spreadRow,
    ].join("");
  }
  return [
    kv(d.product === "upside" ? "Bitcoin exposure" : "BTC hedged", btc(t.notional)),
    kv("Ends", ends),
    ...(d.product === "upside"
      ? [kv("Starts paying", price(t.strike)), kv("Cap", price(t.floor))]
      : [kv("Protection starts", price(t.strike)), kv("Payout caps at", price(t.floor))]),
    kv("Most you can receive", `${btcShort(t.collateral)} (${dollars(t.collateral, t.floor)} at ${price(t.floor)})`),
    kv("You pay today", money, true),
    spreadRow,
  ].join("");
}

export function firmParts(d: Deal, firm: NonNullable<Deal["firm"]>): { body: string; actions: string } {
  const t = d.terms;
  const sells = writes(d.product);
  const money = dollars(firm.premium, d.spotCents);
  const date = dayLocal(t.expiry);
  const left = Math.max(0, firm.until - d.now);
  const moved = d.indicative !== null && d.indicative > 0n ? Number(firm.premium - d.indicative) / Number(d.indicative) : 0;
  const same = Math.abs(moved) < 0.005;
  const worse = sells ? moved < -0.2 : moved > 0.2;
  const against = d.indicative === null ? "" : same ? ", the same as the estimate you saw" : `, against an estimate of ${btc(d.indicative)}`;
  const steps = sells
    ? [
        `Your wallet sends ${btc(firm.sendSats)} to the contract.`,
        `The desk pays you ${money} in that same transaction.`,
        `On ${date} the contract settles on that day’s price and pays your wallet automatically.`,
      ]
    : [
        `Your wallet sends ${btc(firm.sendSats)}, the ${money} price, to the contract.`,
        `The desk locks the most it could owe you, ${btc(t.collateral)}, in that same transaction.`,
        `On ${date} the contract settles on that day’s price and pays your wallet automatically.`,
      ];
  const body = `
<h1 class="st-firm-h">${sells ? `The desk will pay you <span class="nowrap">${money} now</span>` : `Your firm price is <span class="nowrap">${money}</span>`}</h1>
<p class="st-sub">That is ${btc(firm.premium)}${against}. The price comes from ${esc(firm.desk)}.</p>
${worse ? `<p class="warn-note">This is ${Math.round(Math.abs(moved) * 100)}% ${sells ? "below" : "above"} the estimate. Check it before you send.</p>` : ""}
${firm.keyMismatch ? `<p class="warn-note">Your wallet did not return a usable signing key for this position, so recovering on your own, without any service, is not tied to your key.</p>` : d.pastedAddress ? `<p class="warn-note">Pasted address: payouts settle automatically, but recovering on your own without any service requires connecting your wallet.</p>` : ""}
<div class="st-hold">
  <p><span>This price holds for</span><b class="mono" data-until="${firm.until}">${clock(left)}</b></p>
  <div class="st-bar" aria-hidden="true"><i style="width: ${Math.min(100, Math.round((left / QUOTE_TTL_S) * 100))}%; animation-duration: ${left}s"></i></div>
</div>
<h2 class="st-h">What happens when you send</h2>
<ol class="st-list">${steps.map((s, i) => `<li><span class="st-n" aria-hidden="true">${i + 1}</span><span>${s}</span></li>`).join("")}</ol>`;
  const actions = `
  <button type="button" class="btn" data-act="place">Send ${btc(firm.sendSats)} from your wallet</button>
  <button type="button" class="textbtn" data-act="unfirm">Not now</button>
  <p class="st-fine">If the desk does not open the contract in time, the Bitcoin you sent comes straight back to you.</p>`;
  return { body, actions };
}

export function firmHtml(d: Deal, firm: NonNullable<Deal["firm"]>): string {
  const { body, actions } = firmParts(d, firm);
  return `${body}
<div class="st-go st-go-firm">${actions}
</div>`;
}

/** The last step of every flow, and the page Upside's term sheet leads to. */
export function dealView(d: Deal): string {
  const flow = PRODUCT_FLOW[d.product];
  const steps = flow ? FLOW_STEPS[flow] : [];
  const premium = d.firm ? d.firm.premium : d.indicative;
  const money = premium === null ? "price" : dollars(premium, d.spotCents);
  const back = d.backHref ?? (flow ? flowHref(flow, steps[steps.length - 2]!) : "#/upside");
  const full = flow ? flowHref(flow, "terms") : "#/upside";

  let button = "";
  let status = "";
  if (!d.canQuote) {
    button = `<button type="button" class="btn" disabled>Firm prices unavailable</button>`;
    status = "No desk is pinned for this page, so it shows estimates only.";
  } else if (!d.connected) {
    button = `<button type="button" class="btn" data-act="connect">Connect wallet</button>`;
    status = "Connect the wallet that will send and receive the Bitcoin.";
  } else if (d.quoting) {
    button = `<button type="button" class="btn" disabled>${WAIT}Asking the desk…</button>`;
  } else if (d.agreed) {
    button = `<button type="button" class="btn" data-act="ask">Get a firm price</button>`;
  } else {
    button = `<button type="button" class="btn" disabled>Get a firm price</button>`;
    status = "Tick the box above to ask for a firm price.";
  }
  if (d.note) status = esc(d.note);
  else if (d.lapsed && !d.quoting) status = "That price ran out. Ask again for a new one.";

  const takeOn = `<h2 class="st-h">What you take on</h2>
<p class="st-take">${takesOn(d, money)}</p>
<a class="st-full" href="${full}"><span>Full terms, four worked prices and how it settles</span>${CHEV_R}</a>`;
  const main = d.firm
    ? firmHtml(d, d.firm)
    : `
<div class="st-part-a">
  <h1 class="st-said-big">${dealSaid(d, premium)}</h1>
  <div class="st-outs">${outcomes(d, money).map(([head, text]) => `<div class="st-out"><b>${head}</b><p>${text}</p></div>`).join("")}</div>
  ${partNext()}
</div>
<div class="st-part-b">
  ${partBack(full)}
  <div class="st-narrow">${takeOn}</div>
  <label class="check"><input type="checkbox" data-act="agree"${d.agreed ? " checked" : ""}><span>${acknowledgment(d, money)}</span></label>
  <div class="st-go">
    ${button}
    <p class="st-fine">Nothing is sent at this step. The desk’s price holds for ${QUOTE_TTL_S} seconds once you ask.</p>
    ${d.pastedAddress ? `<p class="warn-note">Pasted address: payouts settle automatically, but recovering on your own without any service requires connecting your wallet.</p>` : ""}
    <p class="firm-line" role="status">${status}</p>
  </div>
</div>`;

  return `
<div class="st st-deal${d.firm ? " st-firm" : d.part === 2 ? " part-2" : ""}">
  <div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>${d.firm ? "Firm price" : "Your deal"}</b>${steps.length ? `<span class="mono">${steps.length} of ${steps.length}</span>` : ""}</div>
  ${steps.length ? `<div class="st-prog" aria-hidden="true">${steps.map(() => `<i class="on"></i>`).join("")}</div>` : ""}
  <div class="st-dhead"><a class="st-change" href="${back}">${CHEV_L}Change your choices</a></div>
  <div class="split ts-split st-cols">
    <div class="split-main st-main">${main}</div>
    <aside class="card split-side st-side st-terms" aria-label="Your terms">
      <div class="rows">${termRows(d, premium)}</div>
      ${d.firm ? "" : `<div class="st-wide">${takeOn}</div>`}
    </aside>
  </div>
</div>`;
}
