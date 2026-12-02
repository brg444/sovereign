import { DESK_SPREAD_BPS, QUOTE_TTL_S } from "../../protocol/constants.ts";
import type { SurfacePoint } from "../../protocol/deribit.ts";
import { apyText, btc, btcPlain, btcShort, clock, dayLocal, esc, pct, price, timeLocal, usd, usdOf } from "./format.ts";
import { FLOW_STEPS, flowHref, type Flow, type Product, type Step } from "./routes.ts";
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  chanceBeyond,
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
const ACT: Record<Flow, { amount: string; days: string; near: string; far: string }> = {
  cap: { amount: "earnAmount", days: "earnDays", near: "earnCap", far: "" },
  carry: { amount: "uwAmount", days: "uwDays", near: "uwStrike", far: "uwLimit" },
  protect: { amount: "protAmount", days: "protDays", near: "protStrike", far: "protLimit" },
};

export const FLOW_PRODUCT: Record<Flow, Product> = { cap: "earn", carry: "underwrite", protect: "protect" };
const PRODUCT_FLOW: Record<Product, Flow | null> = { earn: "cap", underwrite: "carry", protect: "protect", upside: null };

const TITLE: Record<Flow, string> = {
  cap: "Earn with capped upside",
  carry: "Earn with downside risk",
  protect: "Protect your Bitcoin",
};

const LABEL: Record<Flow, Partial<Record<Step, string>>> = {
  cap: { amount: "Amount", date: "Date", cap: "Cap", deal: "Your deal" },
  carry: { amount: "Amount", date: "Date", start: "Where losses start", stop: "Where all is lost", deal: "Your deal" },
  protect: { amount: "Amount", date: "Date", start: "Where it starts", stop: "Where it stops", deal: "Your deal" },
};

/** What a step will ask, shown on a desktop window before the person reaches it. */
const HINT: Record<Flow, Partial<Record<Step, string>>> = {
  cap: {
    date: "How long your Bitcoin stays locked.",
    cap: "The price above which your gains stop.",
    deal: "The two outcomes and what you take on, before anything is sent.",
  },
  carry: {
    date: "How long your Bitcoin stays locked.",
    start: "The price below which you start losing Bitcoin.",
    stop: "The lower price at which none of it comes back.",
    deal: "The three outcomes and what you take on, before anything is sent.",
  },
  protect: {
    date: "How long the protection lasts.",
    start: "The price below which the contract begins to pay.",
    stop: "The lower price at which the payout stops growing.",
    deal: "The three outcomes and what you take on, before anything is sent.",
  },
};

const CHEV_R = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`;
const CHEV_L = `<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`;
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

/** The lowest and highest yield a flow pays across its first price choice, for the picked amount and term. */
export function yieldRange(flow: "cap" | "carry", p: Picks, ctx: Ctx): { lo: number; hi: number; loSats: bigint; hiSats: bigint } | null {
  const found: Array<{ apy: number; sats: bigint }> = [];
  for (const near of flow === "cap" ? CAPS : UW_STRIKES) {
    const q = quote(flow, { ...p, near }, ctx);
    if (q && q.premium !== null) found.push({ apy: premiumRate(q.terms, q.premium, ctx.now).apy, sats: q.premium });
  }
  if (!found.length) return null;
  found.sort((a, b) => a.apy - b.apy);
  const lo = found[0]!;
  const hi = found[found.length - 1]!;
  return { lo: lo.apy, hi: hi.apy, loSats: lo.sats, hiSats: hi.sats };
}

function apyRangeText(r: { lo: number; hi: number }): string {
  const lo = Math.round(r.lo);
  const hi = Math.round(r.hi);
  return lo === hi ? `${apyText(r.hi)} APY` : `${lo} to ${hi}% APY`;
}

/** "15% chance", or "" when the market gives no reading. */
function chanceText(levelCents: number, above: boolean, expiry: number, ctx: Ctx): string {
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

function term(text: string, href?: string): string {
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
    ? `Lock ${amount} until ${date} and carry any fall in price from ${start} down to ${stop}.`
    : `Protect ${amount} until ${date}, from ${start} down to ${stop}.`;
}

// ---------------------------------------------------------------------------
// Earn's first screen: the two trade-offs, each led by what it pays
// ---------------------------------------------------------------------------

export function startView(ctx: Ctx, capped: Picks, downside: Picks): string {
  const a = yieldRange("cap", { ...capped, days: 30 }, ctx);
  const b = yieldRange("carry", { ...downside, days: 30 }, ctx);
  const rate = (r: { lo: number; hi: number } | null) => (r ? apyRangeText(r) : "—");
  const caption = a || b
    ? "APY annualizes today’s 30-day rate. Rates move with the market and are not guaranteed for later terms."
    : esc(ctx.feedNote || "Rates appear as soon as today’s prices load.");
  return `
<div class="st-start">
  <h1 class="st-h1">Be paid today on Bitcoin you hold</h1>
  <p class="st-lede">Lock Bitcoin in a contract until a date you choose and earn a yield on it, paid to you up front.</p>
  <h2 class="st-h2">What would you give up in return?</h2>
  <div class="st-cards">
    <a class="st-card" href="${flowHref("cap", "amount")}">
      <span class="st-apy mono">${rate(a)}</span>
      <b>Capped upside</b>
      <span class="st-card-p">You keep all your Bitcoin if the price falls and stop gaining above a cap you set.</span>
      <span class="st-card-go">Start${CHEV_R}</span>
    </a>
    <a class="st-card" href="${flowHref("carry", "amount")}">
      <span class="st-apy mono">${rate(b)}</span>
      <b>Downside risk</b>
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
  <p class="st-miners"><a href="#/hashprice">Hashprice positions for miners</a></p>
</div>`;
}

// ---------------------------------------------------------------------------
// One step: its question, its choices and what each choice pays or costs
// ---------------------------------------------------------------------------

type Opt = { act: string; v: string | number | bigint; on: boolean; main: string; sub: string; lead: string; tail: string; mono?: boolean };

function optsHtml(aria: string, opts: Opt[]): string {
  return `<div class="st-opts" role="radiogroup" aria-label="${aria}">${opts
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
  <input class="mono" data-input="amount" data-flow="${flow}" inputmode="decimal" autocomplete="off" spellcheck="false" aria-label="${flow === "protect" ? "Bitcoin to protect" : "Bitcoin to lock"}" value="${btcPlain(p.amount)}">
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
    if (r) line = `Locking ${btcShort(p.amount)} for ${days} days earns <b>${apyRangeText(r)}</b>, which is ${dollars(r.loSats, ctx.spot)} to ${dollars(r.hiSats, ctx.spot)} paid to you today.`;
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
    if (flow === "protect") {
      const q = quote(flow, { ...p, days }, ctx);
      if (q && q.premium !== null && ctx.spot !== null) lead = `about ${dollars(q.premium, ctx.spot)}`;
    } else {
      const r = yieldRange(flow, { ...p, days }, ctx);
      if (r) lead = `up to ${apyText(r.hi)} APY`;
    }
    return { act: ACT[flow].days, v: days, on: days === p.days, main: `${daysOf(expiry, ctx.now)} days`, sub: `until ${dayLocal(expiry)}`, lead, tail: "" };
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
      ? `These costs assume protection that starts ${p.near === 0 ? "at today’s price" : `${p.near}% below today’s price`}, which you set in the next step.`
      : "",
    line: "",
  };
}

const CHANCES = "These chances are what option prices imply today, not a forecast.";

function todayLine(ctx: Ctx): string {
  return ctx.spot === null ? "" : `Bitcoin’s price is ${price(ctx.spot)} today. `;
}

/** "$120 today · 15% chance" under a yield. */
function paidTail(q: Quoted | null, chance: string, ctx: Ctx): string {
  const paid = q && q.premium !== null && ctx.spot !== null ? `${dollars(q.premium, ctx.spot)} today` : "";
  return [paid, chance].filter(Boolean).join(" · ");
}

function yieldLead(q: Quoted | null, ctx: Ctx): string {
  return q && q.premium !== null ? `${apyText(premiumRate(q.terms, q.premium, ctx.now).apy)} APY` : "—";
}

function earnsLine(what: string, q: Quoted | null, ctx: Ctx): string {
  if (!q || q.premium === null || ctx.spot === null) return "";
  return `${what} <b>${yieldLead(q, ctx)}</b>, which is ${dollars(q.premium, ctx.spot)} paid to you today.`;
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
    line: earnsLine("This cap earns", quote("cap", p, ctx), ctx),
  };
}

function carryStartBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = UW_STRIKES.map((strike) => {
    const q = quote("carry", { ...p, near: strike }, ctx);
    return {
      act: ACT.carry.near,
      v: strike,
      on: strike === p.near,
      main: q ? price(q.terms.strike) : `−${strike}%`,
      sub: `${strike}% below today`,
      lead: yieldLead(q, ctx),
      tail: paidTail(q, q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "", ctx),
      mono: true,
    };
  });
  return {
    ask: "Below what price would you start losing Bitcoin?",
    sub: `${todayLine(ctx)}A price closer to today’s pays more and is more likely to be reached.`,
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
      sub: q ? `${limit}% below ${price(q.terms.strike)}` : `${limit}% lower`,
      lead: yieldLead(q, ctx),
      tail: paidTail(q, q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "", ctx),
      mono: true,
    };
  });
  return {
    ask: "At what price is all of it lost?",
    sub: "Between the two prices you lose Bitcoin as the price falls, and at this lower price none of it comes back.",
    controls: optsHtml("Where all is lost", opts),
    caption: CHANCES,
    line: earnsLine("These prices earn", quote("carry", p, ctx), ctx),
  };
}

function costLead(q: Quoted | null, ctx: Ctx): string {
  return q && q.premium !== null && ctx.spot !== null ? dollars(q.premium, ctx.spot) : "—";
}

function protectStartBody(p: Picks, ctx: Ctx): Body {
  const opts: Opt[] = STRIKES.map((strike) => {
    const q = quote("protect", { ...p, near: strike }, ctx);
    return {
      act: ACT.protect.near,
      v: strike,
      on: strike === p.near,
      main: q ? price(q.terms.strike) : strike === 0 ? "Today" : `−${strike}%`,
      sub: strike === 0 ? "today’s price" : `${strike}% below today`,
      lead: costLead(q, ctx),
      tail: strike === 0 ? "pays from the first dollar" : `you absorb the first ${strike}%`,
      mono: true,
    };
  });
  const q = quote("protect", p, ctx);
  const chance = q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "";
  return {
    ask: "At what price should it start paying?",
    sub: `${todayLine(ctx)}Protection that starts closer to today’s price costs more.`,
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
      tail: q ? `pays up to ${dollars(q.terms.collateral, q.terms.floor)}` : "",
      mono: true,
    };
  });
  const q = quote("protect", p, ctx);
  const chance = q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "";
  return {
    ask: "How far down should it keep paying?",
    sub: "Below this price the payout stops growing, and any further fall in price is yours again.",
    controls: optsHtml("Where protection stops", opts),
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

/** An answered step, as the one line a desktop window keeps above the open step. */
function answered(flow: Flow, step: Step, p: Picks, ctx: Ctx, q: Quoted | null): string {
  if (step === "amount") return `${btc(p.amount)}${ctx.spot === null ? "" : `, worth ${dollars(p.amount, ctx.spot)} today`}`;
  if (step === "date") {
    const expiry = expiryFor(p.days, ctx.now);
    return `${daysOf(expiry, ctx.now)} days, until ${dayLocal(expiry)}`;
  }
  if (!q) return "";
  if (step === "cap") return `${price(q.terms.strike)}, which is ${p.near}% above today`;
  if (step === "start") return p.near === 0 ? `${price(q.terms.strike)}, today’s price` : `${price(q.terms.strike)}, which is ${p.near}% below today`;
  return price(q.terms.floor);
}

const LEGEND: Record<Flow, string> = { cap: "Capped upside", carry: "Downside risk", protect: "With protection" };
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
<p class="sub">${pct(share)} of the Bitcoin protected, and the most you can lose</p>
${chartHtml(CHART[flow], LEGEND[flow])}`;
    } else {
      const rate = premiumRate(q.terms, q.premium, ctx.now);
      rest = `<p class="st-hero"><span class="mono">${apyText(rate.apy)}</span> APY</p>
<p class="sub">${dollars(q.premium, ctx.spot)} paid to you today, which is ${pct(rate.term)} for the ${rate.days} days</p>
${chartHtml(CHART[flow], LEGEND[flow])}
<p class="st-hint">Your Bitcoin stays locked until ${dayLocal(q.terms.expiry)}, with no way out before then.</p>`;
    }
  } else {
    rest = `<p class="st-hint">Your deal takes shape here as you answer, and ${
      flow === "protect" ? "its cost appears" : "what it pays appears"
    } once you have picked ${flow === "cap" ? "a cap" : "both prices"}.</p>`;
  }
  return `<aside class="card st-side" aria-label="Your deal so far">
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
  const done = steps
    .slice(0, at)
    .map((s, i) => `<div class="st-row"><span class="st-n" aria-hidden="true">${i + 1}</span><b>${LABEL[flow][s]}</b><span class="st-val">${answered(flow, s, p, ctx, q)}</span><a href="${flowHref(flow, s)}">Change</a></div>`)
    .join("");
  const later = steps
    .slice(at + 1)
    .map((s, i) => `<div class="st-row next"><span class="st-n" aria-hidden="true">${at + 2 + i}</span><b>${LABEL[flow][s]}</b><span class="st-val">${HINT[flow][s] ?? ""}</span></div>`)
    .join("");
  const head = landing
    ? `<div class="st-land">
    <h1 class="st-h1">Protect the dollar value of your Bitcoin</h1>
    <p class="st-lede">You pay once, today. If the price of Bitcoin has fallen by the date you choose, the contract pays you for that fall between two prices that you set.</p>
  </div>`
    : `<div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>${TITLE[flow]}</b><span class="mono">${at + 1} of ${steps.length}</span></div>
  <div class="st-prog" aria-hidden="true">${steps.map((_, i) => `<i${i <= at ? ' class="on"' : ""}></i>`).join("")}</div>
  <div class="st-head"><h1 class="st-title">${TITLE[flow]}</h1>${ctx.spotHtml}</div>`;
  return `
<div class="st${landing ? " landing" : ""}">
  ${head}
  <div class="st-cols">
    <section class="card st-steps" aria-label="Steps">
      ${done}
      <div class="st-open">
        <div class="st-lab"><span class="st-n" aria-hidden="true">${at + 1}</span><span>${LABEL[flow][step] ?? ""}</span></div>
        ${landing ? "" : `<p class="st-said">${saidHtml(flow, step, p, ctx, true)}</p>`}
        <h2 class="st-q">${body.ask}</h2>
        ${body.sub ? `<p class="st-sub">${body.sub}</p>` : ""}
        ${body.controls}
        ${body.caption ? `<p class="st-cap">${body.caption}</p>` : ""}
        <div class="st-go">${go}</div>
      </div>
      ${later}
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
  /** A firm price that still holds. */
  firm: { desk: string; premium: bigint; sendSats: bigint; until: number; keyMismatch: boolean } | null;
  /** A firm price was given and has run out. */
  lapsed: boolean;
};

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
    return `Lock ${to(btc(t.collateral), "amount")} until ${to(date, "date")} and carry any fall in price from ${to(price(t.strike), "start")} down to ${to(price(t.floor), "stop")}${money ? `, and be paid ${money}` : ""}.`;
  }
  if (d.product === "protect") {
    return `Protect ${to(btc(t.notional), "amount")} until ${to(date, "date")}, from ${to(price(t.strike), "start")} down to ${to(price(t.floor), "stop")}${money ? `, for ${money}` : ""}.`;
  }
  return `Take part in a rise in price on ${term(btc(t.notional))} from ${term(price(t.strike))} up to ${term(price(t.floor))}, until ${term(date)}${money ? `, for ${money}` : ""}.`;
}

function outcomes(d: Deal, money: string): Array<[string, string]> {
  const t = d.terms;
  const locked = btcShort(t.collateral);
  if (d.product === "earn") {
    return [
      [`If Bitcoin’s price ends at or below ${price(t.strike)}`, `All ${locked} comes back to your wallet, and the ${money} is yours to keep.`],
      [`If Bitcoin’s price ends above ${price(t.strike)}`, `You keep the ${money} and get back ${dollars(t.collateral, t.strike)} worth of Bitcoin, which is less than the ${locked} you locked.`],
    ];
  }
  if (d.product === "underwrite") {
    return [
      [`If Bitcoin’s price ends at or above ${price(t.strike)}`, `All ${locked} comes back to your wallet, and the ${money} is yours to keep.`],
      [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, `You keep the ${money} and lose Bitcoin for the fall in price, more of it the lower the price ends.`],
      [`If it ends at or below ${price(t.floor)}`, `You keep the ${money}, and none of the ${locked} you locked comes back.`],
    ];
  }
  if (d.product === "protect") {
    return [
      [`If Bitcoin’s price ends at or above ${price(t.strike)}`, `The contract pays nothing and the ${money} is not returned.`],
      [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, `The contract pays you in Bitcoin for the fall in price, reaching ${dollars(t.collateral, t.floor)} at ${price(t.floor)}.`],
      [`If it ends below ${price(t.floor)}`, `You still receive the full ${locked}, and any further fall in price is yours.`],
    ];
  }
  return [
    [`If Bitcoin’s price ends at or below ${price(t.strike)}`, `The contract pays nothing and the ${money} is not returned.`],
    [`If it ends between ${price(t.strike)} and ${price(t.floor)}`, `The contract pays you in Bitcoin for the rise in price, reaching ${dollars(t.collateral, t.floor)} at ${price(t.floor)}.`],
    [`If it ends above ${price(t.floor)}`, `You still receive the full ${locked}, which is worth more the higher the price ends.`],
  ];
}

function takesOn(d: Deal, money: string): string {
  const t = d.terms;
  const date = dayLocal(t.expiry);
  const at = timeLocal(t.expiry);
  if (d.product === "earn") {
    return `Your Bitcoin is locked until ${date} with no early exit, so a fall in its price before then is yours in full, exactly as if you were holding it. Any rise in price above ${price(t.strike)} goes to the desk.`;
  }
  if (d.product === "underwrite") {
    return `Your Bitcoin is locked until ${date} with no early exit, and all of it is at risk. Below ${price(t.strike)} the desk takes Bitcoin from the contract as the price falls${
      t.kind === 1 ? ", so you lose dollars twice as fast as you would by holding" : ""
    }, and at ${price(t.floor)} none of it is left. A fall in price that recovers by the date costs you nothing.`;
  }
  if (d.product === "protect") {
    return `The ${money} is the most you can lose, and your Bitcoin stays in your wallet throughout. The payout depends only on the price at ${at} your time on ${date}, so a fall in price that recovers before then pays nothing.`;
  }
  return `The ${money} is the most you can lose. The payout depends only on the price at ${at} your time on ${date}, so a rise in price that fades before then pays nothing.`;
}

function acknowledgment(d: Deal, money: string): string {
  const t = d.terms;
  const date = dayLocal(t.expiry);
  if (d.product === "earn") return `I understand that my ${btcShort(t.collateral)} is locked until ${date} and that above ${price(t.strike)} I get back less Bitcoin than I locked.`;
  if (d.product === "underwrite") {
    return `I understand that I can lose all ${btcShort(t.collateral)} if Bitcoin’s price ends at or below ${price(t.floor)} on ${date}, and that I lose Bitcoin at any ending price below ${price(t.strike)}.`;
  }
  if (d.product === "protect") return `I understand that this pays nothing at or above ${price(t.strike)}, that the payout stops growing below ${price(t.floor)}, and that the ${money} is not returned.`;
  return `I understand that this pays nothing at or below ${price(t.strike)}, that the payout stops growing above ${price(t.floor)}, and that I can lose the whole ${money}.`;
}

function kv(label: string, value: string, strong = false): string {
  return `<div class="kv${strong ? " tot" : ""}"><span>${label}</span><span class="${/\d/.test(value) ? "mono" : "txt"}">${value}</span></div>`;
}

/** The terms as a list, beside the deal on a desktop window. */
function termRows(d: Deal, premium: bigint | null): string {
  const t = d.terms;
  const ends = `${dayLocal(t.expiry)}, ${timeLocal(t.expiry)} your time`;
  const money = premium === null ? "—" : dollars(premium, d.spotCents);
  const spread = DESK_SPREAD_BPS / 10_000;
  const sellerSide = writes(d.product);
  const spreadRow = premium === null ? "" : kv("Desk spread, already included", dollars(Number(premium) * (spread / (sellerSide ? 1 - spread : 1 + spread)), d.spotCents));
  if (sellerSide) {
    const rate = premium === null ? null : premiumRate(t, premium, d.now);
    return [
      kv("Bitcoin locked", btc(t.collateral)),
      kv("Ends", ends),
      ...(d.product === "earn" ? [kv("Cap", price(t.strike))] : [kv("Losses start", price(t.strike)), kv("All is lost at", price(t.floor))]),
      kv("Paid to you today", money, true),
      kv("Yield", rate ? `${apyText(rate.apy)} APY` : "—"),
      spreadRow,
    ].join("");
  }
  return [
    kv(d.product === "upside" ? "Bitcoin exposure" : "Bitcoin protected", btc(t.notional)),
    kv("Ends", ends),
    ...(d.product === "upside"
      ? [kv("Starts paying", price(t.strike)), kv("Cap", price(t.floor))]
      : [kv("Protection starts", price(t.strike)), kv("Protection stops", price(t.floor))]),
    kv("Most you can receive", `${dollars(t.collateral, t.floor)} of Bitcoin`),
    kv("You pay today", money, true),
    spreadRow,
  ].join("");
}

function dealChart(d: Deal): string {
  const legend = d.product === "earn" ? "Capped upside" : d.product === "underwrite" ? "Downside risk" : d.product === "protect" ? "With protection" : "Your result, after the cost";
  if (d.product === "upside") {
    return `<div class="chart" data-chart="upside"></div>
<p class="legend mono"><span><i class="l-prot"></i>${legend}</span><span><i class="l-unprot"></i>Not trading</span></p>`;
  }
  return chartHtml(d.product, legend);
}

function firmHtml(d: Deal, firm: NonNullable<Deal["firm"]>): string {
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
  return `
<h1 class="st-firm-h">${sells ? `The desk will pay you <span class="nowrap">${money} now</span>` : `Your firm price is <span class="nowrap">${money}</span>`}</h1>
<p class="st-sub">That is ${btc(firm.premium)}${against}. The price comes from ${esc(firm.desk)}.</p>
${worse ? `<p class="warn-note">This is ${Math.round(Math.abs(moved) * 100)}% ${sells ? "below" : "above"} the estimate. Check it before you send.</p>` : ""}
${firm.keyMismatch ? `<p class="warn-note">Your wallet’s signing key does not produce this address, so recovering this position on your own, without any service, is not tied to your key.</p>` : ""}
<div class="st-hold">
  <p><span>This price holds for</span><b class="mono" data-until="${firm.until}">${clock(left)}</b></p>
  <div class="st-bar" aria-hidden="true"><i style="width: ${Math.min(100, Math.round((left / QUOTE_TTL_S) * 100))}%; animation-duration: ${left}s"></i></div>
</div>
<h2 class="st-h">What happens when you send</h2>
<ol class="st-list">${steps.map((s, i) => `<li><span class="st-n" aria-hidden="true">${i + 1}</span><span>${s}</span></li>`).join("")}</ol>
<div class="st-go st-go-firm">
  <button type="button" class="btn" data-act="place">Send ${btc(firm.sendSats)} from your wallet</button>
  <button type="button" class="textbtn" data-act="unfirm">Not now</button>
  <p class="st-fine">If the desk does not open the contract in time, the Bitcoin you sent comes straight back to you.</p>
</div>`;
}

/** The last step of every flow, and the page Upside's term sheet leads to. */
export function dealView(d: Deal): string {
  const flow = PRODUCT_FLOW[d.product];
  const steps = flow ? FLOW_STEPS[flow] : [];
  const premium = d.firm ? d.firm.premium : d.indicative;
  const money = premium === null ? "price" : dollars(premium, d.spotCents);
  const back = flow ? flowHref(flow, steps[steps.length - 2]!) : "#/upside";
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
    button = `<button type="button" class="btn" disabled>Asking the desk…</button>`;
  } else if (d.agreed) {
    button = `<button type="button" class="btn" data-act="ask">Get a firm price</button>`;
  } else {
    button = `<button type="button" class="btn" disabled>Get a firm price</button>`;
    status = "Tick the box above to ask for a firm price.";
  }
  if (d.note) status = esc(d.note);
  else if (d.lapsed && !d.quoting) status = "That price ran out. Ask again for a new one.";

  const main = d.firm
    ? firmHtml(d, d.firm)
    : `
<a class="st-change" href="${back}">${CHEV_L}Change your choices</a>
<h1 class="st-said-big">${dealSaid(d, premium)}</h1>
<div class="st-outs">${outcomes(d, money).map(([head, text]) => `<div class="st-out"><b>${head}</b><p>${text}</p></div>`).join("")}</div>
<h2 class="st-h">What you take on</h2>
<p class="st-take">${takesOn(d, money)}</p>
<a class="st-full" href="${full}"><span>Full terms, four worked prices and how it settles</span>${CHEV_R}</a>
<label class="check"><input type="checkbox" data-act="agree"${d.agreed ? " checked" : ""}><span>${acknowledgment(d, money)}</span></label>
<div class="st-go">
  ${button}
  <p class="st-fine">Nothing is sent at this step. The desk’s price holds for ${QUOTE_TTL_S} seconds once you ask.</p>
  <p class="firm-line" role="status">${status}</p>
</div>`;

  return `
<div class="st st-deal${d.firm ? " st-firm" : ""}">
  <div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>${d.firm ? "Firm price" : "Your deal"}</b>${steps.length ? `<span class="mono">${steps.length} of ${steps.length}</span>` : ""}</div>
  ${steps.length ? `<div class="st-prog" aria-hidden="true">${steps.map(() => `<i class="on"></i>`).join("")}</div>` : ""}
  <div class="st-cols">
    <div class="st-main">${main}</div>
    <aside class="card st-side st-terms" aria-label="Your terms">
      <div class="rows">${termRows(d, premium)}</div>
      ${dealChart(d)}
    </aside>
  </div>
</div>`;
}
