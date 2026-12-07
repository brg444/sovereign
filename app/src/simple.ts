import { QUOTE_TTL_S } from "../../protocol/constants.ts";
import { btc, btcPlain, btcShort, dayLocal, esc, pct, price, termPct, timeLocal, usd, usdOf } from "./format.ts";
import { NAV_ICON, type Flow, type Product } from "./routes.ts";
import {
  ACT,
  CHANCES,
  CHEV_L,
  CHEV_R,
  WAIT,
  acknowledgment,
  chanceText,
  firmParts,
  flowTerms,
  outcomes,
  takesOn,
  term,
  termRows,
  type Ctx,
  type Deal,
  type Picks,
} from "./staged.ts";
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  clientAt,
  clientBitcoinAt,
  expiryFor,
  indicativePremium,
  premiumRate,
  valueAt,
  type OptionTerms,
} from "./terms.ts";

/**
 * Simple mode: a single-sentence composer with inline clickable terms,
 * anchored popovers (bottom sheets on phones), an immediate live quote readout,
 * and a slide-over checkout drawer. Reuses Sovereign's wording, pricing, and
 * compliance disclosures verbatim alongside the Expanded full term sheet.
 *
 * Pure HTML builders: main.ts owns state, positioning, charts, and events.
 */

export type ViewMode = "simple" | "expanded";
export type SimpleChip = "amount" | "date" | "near" | "far";

const DAY = 86_400;
const CARET = `<svg class="sm-caret" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2.5 4.25L6 7.75l3.5-3.5"/></svg>`;
const CLOSE_X = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const ICON_CAP = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8">${NAV_ICON["#/"]}</svg>`;
const ICON_CARRY = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8">${NAV_ICON["#/underwrite"]}</svg>`;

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

function aChance(text: string): string {
  return /^(8|11|18)/.test(text) || text.startsWith("under") ? `an ${text}` : `a ${text}`;
}

function writes(product: Product): boolean {
  return product === "earn" || product === "underwrite";
}

/** Shared Simple / Expanded segmented switch placed beside today's price on Earn and Protect. */
export function viewModeToggleHtml(current: ViewMode): string {
  return `<span class="seg mode-view" role="radiogroup" aria-label="View mode">
  <button type="button" role="radio" aria-checked="${current === "simple"}" data-act="viewMode" data-v="simple">Simple</button>
  <button type="button" role="radio" aria-checked="${current === "expanded"}" data-act="viewMode" data-v="expanded">Expanded</button>
</span>`;
}

// ---------------------------------------------------------------------------
// Inline chip sentence
// ---------------------------------------------------------------------------

function chipBtn(chip: SimpleChip, value: string, tag: string, label: string, open: boolean): string {
  const full = tag ? `${value} (${tag})` : value;
  return `<button type="button" class="sm-chip" data-act="chip" data-v="${chip}" aria-haspopup="dialog" aria-expanded="${open}" aria-controls="sm-pop" aria-label="Change ${label}: ${esc(full)}"><span class="sm-chip-v">${esc(value)}</span>${tag ? `<small class="sm-chip-tag mono">${esc(tag)}</small>` : ""}${CARET}</button>`;
}

/** Keeps trailing punctuation attached to its chip so a comma or period never wraps alone. */
function join(html: string, punct: string): string {
  return `<span class="sm-join">${html}${punct}</span>`;
}

export function simpleSentenceHtml(flow: Flow, p: Picks, ctx: Ctx, openChip: SimpleChip | null): string {
  const q = quote(flow, p, ctx);
  const expiry = expiryFor(p.days, ctx.now);
  const amount = chipBtn("amount", btc(p.amount), "", flow === "protect" ? "BTC hedged" : "BTC locked", openChip === "amount");
  const date = chipBtn("date", dayLocal(expiry), `${daysOf(expiry, ctx.now)}d`, "date", openChip === "date");

  if (flow === "cap") {
    const capVal = q ? price(q.terms.strike) : `+${p.near}%`;
    const capTag = q ? `+${p.near}%` : "";
    const cap = chipBtn("near", capVal, capTag, "cap price", openChip === "near");
    return `Lock ${amount} until ${date} <span class="sm-phrase">with a cap at ${join(cap, ".")}</span>`;
  }

  const startVal = q ? price(q.terms.strike) : p.near === 0 ? "Today" : `−${p.near}%`;
  const startTag = q ? (p.near === 0 ? "today" : `−${p.near}%`) : "";
  const stopVal = q ? price(q.terms.floor) : `−${p.far}%`;
  const stopTag = q ? (p.far >= 50 ? "half" : `−${p.far}%`) : "";

  if (flow === "carry") {
    const start = chipBtn("near", startVal, startTag, "where losses start", openChip === "near");
    const stop = chipBtn("far", stopVal, stopTag, "where all is lost", openChip === "far");
    return `Lock ${amount} until ${date} and carry any fall in price from ${start} down&nbsp;to&nbsp;${join(stop, ".")}`;
  }

  const start = chipBtn("near", startVal, startTag, "where protection starts", openChip === "near");
  const stop = chipBtn("far", stopVal, stopTag, "Protection Limit", openChip === "far");
  return `Protect ${amount} until ${join(date, ",")} from ${start} down&nbsp;to&nbsp;${join(stop, ".")}`;
}

/** Present-participle conjugation carried from compose into the checkout drawer. */
export function drawerSentenceHtml(d: Deal): string {
  const t = d.terms;
  const date = term(dayLocal(t.expiry));
  if (d.product === "earn") {
    return `You’re locking ${term(btc(t.collateral))} until ${date} with a cap at ${term(price(t.strike))}.`;
  }
  if (d.product === "underwrite") {
    return `You’re locking ${term(btc(t.collateral))} until ${date} and carrying any fall in price from ${term(price(t.strike))} down to ${term(price(t.floor))}.`;
  }
  if (d.product === "protect") {
    return `You’re protecting ${term(btc(t.notional))} until ${date}, from ${term(price(t.strike))} down to ${term(price(t.floor))}.`;
  }
  return `You’re taking part in a rise in price on ${term(btc(t.notional))} from ${term(price(t.strike))} up to ${term(price(t.floor))}, until ${date}.`;
}

// ---------------------------------------------------------------------------
// Anchored chip popovers (bottom sheet on phones)
// ---------------------------------------------------------------------------

type PopRow = { act: string; v: string | number; on: boolean; main: string; sub: string; lead: string; tail: string; mono?: boolean };

function popRowsHtml(aria: string, rows: PopRow[]): string {
  return `<div class="sm-pop-list" role="radiogroup" aria-label="${aria}">${rows
    .map(
      (r) => `<button type="button" role="radio" aria-checked="${r.on}" class="sm-pop-row" data-act="${r.act}" data-v="${String(r.v)}" data-pop-pick="1">
  <span class="st-radio" aria-hidden="true"></span>
  <span class="sm-pl"><b${r.mono ? ' class="mono"' : ""}>${r.main}</b><span>${r.sub}</span></span>
  <span class="sm-pr"><b class="mono">${r.lead}</b>${r.tail ? `<span>${r.tail}</span>` : ""}</span>
</button>`,
    )
    .join("")}</div>`;
}

function popShell(title: string, sub: string, body: string, foot = ""): string {
  return `<div class="sm-pop-head">
  <div><h2 id="sm-pop-title" class="sm-pop-t">${title}</h2>${sub ? `<p class="sm-pop-sub">${sub}</p>` : ""}</div>
  <button type="button" class="sm-pop-x" data-act="closeChip" aria-label="Close">${CLOSE_X}</button>
</div>
${body}
${foot ? `<p class="sm-pop-cap">${foot}</p>` : ""}`;
}

function liveLead(flow: Flow, q: Quoted | null, ctx: Ctx): string {
  if (!q || ctx.spot === null) return "Waiting";
  if (q.premium === null) return ctx.points ? "Too small" : "Unavailable";
  return flow === "protect" ? dollars(q.premium, ctx.spot) : `${dollars(q.premium, ctx.spot)} today`;
}

function shareTail(q: Quoted | null, extra: string, ctx: Ctx): string {
  const share = q && q.premium !== null ? termPct(premiumRate(q.terms, q.premium, ctx.now).term) : "";
  return [share, extra].filter(Boolean).join(" · ");
}

export function simplePopoverHtml(flow: Flow, chip: SimpleChip, p: Picks, ctx: Ctx, amountError: string): string {
  if (chip === "amount") {
    const act = ACT[flow].amount;
    const presets = AMOUNTS.filter((a) => a >= ctx.min && a <= ctx.max);
    const max = ctx.balance !== null && ctx.balance >= ctx.min ? (ctx.balance < ctx.max ? ctx.balance : ctx.max) : null;
    const chips =
      presets
        .map((a) => `<button type="button" aria-pressed="${a === p.amount}" data-act="${act}" data-v="${a}" data-pop-pick="1">${btcShort(a)}</button>`)
        .join("") +
      (max !== null
        ? `<button type="button" aria-pressed="${max === p.amount && !presets.includes(max)}" data-act="${act}" data-v="${max}" data-pop-pick="1">Max</button>`
        : "");
    const title = flow === "protect" ? "How much Bitcoin do you want to protect?" : "How much Bitcoin do you want to lock?";
    const help =
      flow === "protect"
        ? "This Bitcoin never leaves your wallet. You send only the price of the protection."
        : `${ctx.balance !== null ? `You have ${btcShort(ctx.balance)} in your wallet. ` : ""}A single contract takes between ${btcShort(ctx.min)} and ${btcShort(ctx.max)}.`;
    const body = `<label class="st-amt sm-amt">
  <span class="mono st-cur" aria-hidden="true">₿</span>
  <input class="mono" data-input="amount" data-flow="${flow}" inputmode="decimal" autocomplete="off" spellcheck="false" aria-label="${flow === "protect" ? "BTC hedged" : "BTC locked"}" value="${btcPlain(p.amount)}">
  <span class="st-usd" data-amt-usd>${amountError || ctx.spot === null ? "" : `${dollars(p.amount, ctx.spot)} today`}</span>
</label>
<div class="st-chips sm-presets">${chips}</div>
<p class="sm-pop-err warn-note" data-amt-err role="status">${esc(amountError)}</p>
<div class="sm-pop-foot">
  <p class="sm-pop-cap">${help}</p>
  <button type="button" class="btn sm" data-act="closeChip">Done</button>
</div>`;
    return popShell(title, "", body);
  }

  if (chip === "date") {
    const rows: PopRow[] = TENORS.map((days) => {
      const expiry = expiryFor(days, ctx.now);
      const q = quote(flow, { ...p, days }, ctx);
      const tail =
        flow === "protect"
          ? q && q.premium !== null
            ? `${termPct((Number(q.premium) / Number(q.terms.notional)) * 100)} of BTC hedged`
            : ""
          : q && q.premium !== null
            ? termPct(premiumRate(q.terms, q.premium, ctx.now).term)
            : "";
      return {
        act: ACT[flow].days,
        v: days,
        on: days === p.days,
        main: `${daysOf(expiry, ctx.now)} days`,
        sub: `until ${dayLocal(expiry)}`,
        lead: liveLead(flow, q, ctx),
        tail,
      };
    });
    const at = timeLocal(expiryFor(p.days, ctx.now));
    const title = flow === "protect" ? "How long do you want protection for?" : "How long can you leave it locked?";
    const foot =
      flow === "protect"
        ? `Only the price at ${at} your time on the last day counts. A fall in price that recovers before then pays nothing.`
        : `No early exit before ${at} your time on the date. Figures reflect your current price choices.`;
    return popShell(title, "", popRowsHtml("Term", rows), foot);
  }

  if (flow === "cap") {
    const rows: PopRow[] = CAPS.map((cap) => {
      const q = quote("cap", { ...p, near: cap }, ctx);
      const chance = q ? chanceText(q.terms.strike, true, q.terms.expiry, ctx) : "";
      return {
        act: ACT.cap.near,
        v: cap,
        on: cap === p.near,
        main: q ? price(q.terms.strike) : `+${cap}%`,
        sub: `${cap}% above today`,
        lead: liveLead("cap", q, ctx),
        tail: shareTail(q, chance, ctx),
        mono: true,
      };
    });
    const sub = ctx.spot !== null ? `Bitcoin’s price is ${price(ctx.spot)} today. A cap closer to today’s pays more.` : "A cap closer to today’s price pays more.";
    return popShell("Where should your gains stop?", sub, popRowsHtml("Cap", rows), CHANCES);
  }

  if (flow === "carry") {
    if (chip === "near") {
      const rows: PopRow[] = UW_STRIKES.map((strike) => {
        const q = quote("carry", { ...p, near: strike }, ctx);
        const chance = q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "";
        return {
          act: ACT.carry.near,
          v: strike,
          on: strike === p.near,
          main: q ? price(q.terms.strike) : `−${strike}%`,
          sub: `${strike}% below today`,
          lead: liveLead("carry", q, ctx),
          tail: shareTail(q, chance, ctx),
          mono: true,
        };
      });
      const sub = ctx.spot !== null ? `Bitcoin’s price is ${price(ctx.spot)} today. Closer to today pays more.` : "A price closer to today’s pays more.";
      return popShell("Below what price would you start losing Bitcoin?", sub, popRowsHtml("Where losses start", rows), CHANCES);
    }
    const rows: PopRow[] = LIMITS.map((limit) => {
      const q = quote("carry", { ...p, far: limit }, ctx);
      const chance = q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "";
      return {
        act: ACT.carry.far,
        v: limit,
        on: limit === p.far,
        main: q ? price(q.terms.floor) : `−${limit}%`,
        sub: limit >= 50 ? "half the start price" : `${limit}% below the start`,
        lead: liveLead("carry", q, ctx),
        tail: shareTail(q, chance, ctx),
        mono: true,
      };
    });
    return popShell(
      "At what price is all of it lost?",
      "Between the two prices you offset the buyer’s dollar fall from your locked Bitcoin. At this lower price none comes back.",
      popRowsHtml("Where all is lost", rows),
      CHANCES,
    );
  }

  // protect
  if (chip === "near") {
    const rows: PopRow[] = STRIKES.map((strike) => {
      const q = quote("protect", { ...p, near: strike }, ctx);
      return {
        act: ACT.protect.near,
        v: strike,
        on: strike === p.near,
        main: q ? price(q.terms.strike) : strike === 0 ? "Today" : `−${strike}%`,
        sub: strike === 0 ? "today’s price" : `${strike}% below today`,
        lead: liveLead("protect", q, ctx),
        tail: strike === 0 ? "pays from the first dollar" : `you absorb the first ${strike}%`,
        mono: true,
      };
    });
    const q = quote("protect", p, ctx);
    const chance = q ? chanceText(q.terms.strike, false, q.terms.expiry, ctx) : "";
    const foot = q && chance ? `Option prices imply ${aChance(chance)} that Bitcoin’s price ends below ${price(q.terms.strike)}, which is not a forecast.` : "";
    const sub = ctx.spot !== null ? `Bitcoin’s price is ${price(ctx.spot)} today. Starting closer to today costs more.` : "Protection starting closer to today costs more.";
    return popShell("At what price should it start paying?", sub, popRowsHtml("Where protection starts", rows), foot);
  }

  const rows: PopRow[] = LIMITS.map((limit) => {
    const q = quote("protect", { ...p, far: limit }, ctx);
    return {
      act: ACT.protect.far,
      v: limit,
      on: limit === p.far,
      main: q ? price(q.terms.floor) : `−${limit}%`,
      sub: limit >= 50 ? "half the start price" : `${limit}% below the start`,
      lead: liveLead("protect", q, ctx),
      tail: q ? `caps at ${btcShort(q.terms.collateral)} (${dollars(q.terms.collateral, q.terms.floor)} here)` : "",
      mono: true,
    };
  });
  const q = quote("protect", p, ctx);
  const chance = q ? chanceText(q.terms.floor, false, q.terms.expiry, ctx) : "";
  const foot = q && chance
    ? `Option prices imply ${aChance(chance)} that Bitcoin’s price ends below ${price(q.terms.floor)}, which is not a forecast.`
    : "The Protection Limit caps the Bitcoin payout; below it you still receive that full Bitcoin payout.";
  return popShell(
    "How far down should the payout grow?",
    "The Protection Limit. Down to this price the contract offsets the full dollar fall on your BTC hedged in Bitcoin.",
    popRowsHtml("Where payout caps", rows),
    foot,
  );
}

// ---------------------------------------------------------------------------
// Simple page view
// ---------------------------------------------------------------------------

function liveReadoutHtml(flow: Flow, p: Picks, ctx: Ctx, why: string, pastedAddress: boolean): string {
  const q = quote(flow, p, ctx);
  const ready = Boolean(q && q.premium !== null && ctx.spot !== null && !why);
  let metric = "";
  let cue = "";

  if (q && q.premium !== null && ctx.spot !== null) {
    if (flow === "protect") {
      const share = (Number(q.premium) / Number(q.terms.notional)) * 100;
      metric = `<p class="sm-k">Estimated cost, paid once today</p>
<p class="sm-hero"><b class="mono">${dollars(q.premium, ctx.spot)}</b><span>once, today</span></p>
<p class="sm-meta mono">${btcShort(q.premium)} · ${pct(share)} of BTC hedged · max payout ${btcShort(q.terms.collateral)}</p>`;
      cue = `Your ${btcShort(q.terms.notional)} stays in your wallet. Down to ${price(q.terms.floor)}, the Protection Limit, the contract offsets the dollar fall in Bitcoin.`;
    } else {
      const rate = premiumRate(q.terms, q.premium, ctx.now);
      metric = `<p class="sm-k">Estimated payout, paid up front</p>
<p class="sm-hero"><b class="mono">${dollars(q.premium, ctx.spot)}</b><span>paid today</span></p>
<p class="sm-meta mono">${btcShort(q.premium)} · ${pct(rate.term)} of your BTC locked for ${rate.days} days</p>`;
      const date = dayLocal(q.terms.expiry);
      cue =
        flow === "cap"
          ? `At or below ${price(q.terms.strike)} on ${date}, all ${btcShort(q.terms.collateral)} comes back. Gains stop above that cap.`
          : `At or above ${price(q.terms.strike)} on ${date}, all ${btcShort(q.terms.collateral)} comes back. At or below ${price(q.terms.floor)}, none comes back.`;
    }
  } else {
    metric = `<p class="sm-k">${flow === "protect" ? "Estimated cost, paid once today" : "Estimated payout, paid up front"}</p>
<p class="sm-hero sm-hero-wait"><span>${esc(ctx.feedNote || "Reading live option prices…")}</span></p>`;
  }

  const note = why
    ? `<p class="sm-note warn-note">${esc(why)}</p>`
    : pastedAddress
      ? `<p class="sm-note warn-note">Pasted address: payouts settle automatically, but recovering on your own without any service requires connecting your wallet.</p>`
      : `<p class="sm-note">Estimate from Deribit’s Bitcoin options. Nothing is sent until you ask for a firm 60-second price.</p>`;

  return `<div class="sm-quote" aria-live="polite">
  ${metric}
  ${cue ? `<p class="sm-cue">${cue}</p>` : ""}
  <div class="sm-act">
    <button type="button" class="btn" data-act="simpleReview" data-v="${flow}"${ready ? "" : " disabled"}>See your deal${CHEV_R}</button>
    ${note}
  </div>
</div>`;
}

export type SimpleViewOpts = {
  chip: SimpleChip | null;
  why: string;
  amountError: string;
  pastedAddress?: boolean;
  helpHtml?: string;
};

export function simpleView(flow: Flow, p: Picks, ctx: Ctx, opts: SimpleViewOpts): string {
  const openerLead =
    flow === "protect"
      ? "Hedge against a falling price and pay once today. Select any highlighted term to change "
      : "Lock Bitcoin until a date you choose and get paid today. Select any highlighted term to change ";
  const opener = `${openerLead}<span class="sm-join">it.${opts.helpHtml ?? ""}</span>`;

  const strat =
    flow === "protect"
      ? ""
      : `<div class="sm-strat" role="radiogroup" aria-label="Strategy">
  <button type="button" role="radio" aria-checked="${flow === "cap"}" data-act="earnMode" data-v="cap">${ICON_CAP}<span>Sell your upside</span></button>
  <button type="button" role="radio" aria-checked="${flow === "carry"}" data-act="earnMode" data-v="carry">${ICON_CARRY}<span>Sell downside protection</span></button>
</div>`;

  const pop =
    opts.chip !== null
      ? `<div class="sm-pop-scrim" data-act="closeChip" aria-hidden="true"></div>
<div class="sm-pop" id="sm-pop" data-chip="${opts.chip}" role="dialog" aria-modal="false" aria-labelledby="sm-pop-title">${simplePopoverHtml(flow, opts.chip, p, ctx, opts.amountError)}</div>`
      : "";

  const facts =
    flow === "protect"
      ? `<div class="sm-facts">
  <div><b>Bitcoin stays with you</b><span>Only the protection price leaves your wallet. There are no margin calls.</span></div>
  <div><b>One closing price</b><span>Settled on the 08:00 UTC price on the date, automatically in Bitcoin.</span></div>
  <div><b>Payout locked up front</b><span>The desk locks the full maximum payout in the contract when it opens.</span></div>
</div>`
      : `<div class="sm-facts">
  <div><b>Held by a contract</b><span>Your Bitcoin sits in a Bitcoin contract until the date, never in the desk’s account.</span></div>
  <div><b>Nothing to liquidate</b><span>One price on the last day decides the outcome, so there are no margin calls before then.</span></div>
  <div><b>Paid automatically</b><span>Payouts arrive in your wallet in Bitcoin, and both sides are refunded if no price arrives.</span></div>
</div>`;

  return `<div class="sm" data-flow="${flow}">
  <div class="sm-head">
    <p class="sm-open">${opener}</p>
    <div class="head-meta">${ctx.spotHtml}${viewModeToggleHtml("simple")}</div>
  </div>
  ${strat}
  <div class="sm-stage">
    <h1 class="sm-sentence" id="sm-sentence">${simpleSentenceHtml(flow, p, ctx, opts.chip)}</h1>
    ${pop}
  </div>
  ${liveReadoutHtml(flow, p, ctx, opts.why, Boolean(opts.pastedAddress))}
  ${facts}
  <p class="st-miners"><a href="#/hashprice">Hashprice contracts for miners</a></p>
</div>`;
}

// ---------------------------------------------------------------------------
// Slide-over checkout drawer
// ---------------------------------------------------------------------------

function workedRowsHtml(d: Deal, premium: bigint | null): string {
  const t = d.terms;
  const spot = d.spotCents;
  const pay = premium ?? 0n;
  if (d.product === "earn") {
    const pts: Array<[number, string]> = [
      [spot * 0.8, "20% below today"],
      [spot, "Today’s price"],
      [t.strike, "The cap"],
      [t.strike * 1.15, "15% above the cap"],
    ];
    return `<div class="sm-whead"><span>If Bitcoin’s price ends at</span><span>You end with</span></div>
<div class="sm-wrows">${pts
      .map(([cents, label]) => {
        const end = clientBitcoinAt(t, pay, cents);
        const tone = cents <= t.strike ? " pos" : "";
        return `<div class="sm-wrow"><span class="sm-wat"><b class="mono">${price(cents)}</b><small>${label}</small></span><span class="sm-wval${tone}"><b class="mono">${btcShort(end)}</b><small class="mono">${usd(valueAt(t, pay, cents, spot).with)}</small></span></div>`;
      })
      .join("")}</div>`;
  }
  if (d.product === "underwrite") {
    const pts: Array<[number, string]> = [
      [spot, "Today’s price"],
      [t.strike, "Losses start"],
      [(t.strike + t.floor) / 2, "Midway"],
      [t.floor, "All is lost at"],
    ];
    return `<div class="sm-whead"><span>If Bitcoin’s price ends at</span><span>You end with</span></div>
<div class="sm-wrows">${pts
      .map(([cents, label]) => {
        const end = clientBitcoinAt(t, pay, cents);
        const tone = cents >= t.strike ? " pos" : " neg";
        return `<div class="sm-wrow"><span class="sm-wat"><b class="mono">${price(cents)}</b><small>${label}</small></span><span class="sm-wval${tone}"><b class="mono">${btcShort(end)}</b><small class="mono">${usd(valueAt(t, pay, cents, spot).with)}</small></span></div>`;
      })
      .join("")}</div>`;
  }
  const pts: Array<[number, string, string]> = [
    [t.strike * 1.08, "Above the strike", "Cost not returned"],
    [(t.strike + t.floor) / 2, "Midway", ""],
    [t.floor, t.kind === 1 ? "Half the strike" : "Protection Limit", "The most it pays"],
    [t.floor * 0.8, "Further below", "Nothing more paid"],
  ];
  return `<div class="sm-whead"><span>If Bitcoin’s price ends at</span><span>The contract pays</span></div>
<div class="sm-wrows">${pts
    .map(([cents, label, fallback]) => {
      const paid = clientAt(t, cents);
      const tone = paid > 0n ? " pos" : "";
      return `<div class="sm-wrow"><span class="sm-wat"><b class="mono">${price(cents)}</b><small>${label}</small></span><span class="sm-wval${tone}"><b class="mono">${btcShort(paid)}</b><small${paid > 0n ? ' class="mono"' : ""}>${paid > 0n ? usd(usdOf(paid, cents)) : fallback}</small></span></div>`;
    })
    .join("")}</div>`;
}

export function simpleDrawerHtml(d: Deal, opts?: { noAnim?: boolean }): string {
  const anim = opts?.noAnim ? " no-anim" : "";
  const premium = d.firm ? d.firm.premium : d.indicative;
  const money = premium === null ? "price" : dollars(premium, d.spotCents);
  const sells = writes(d.product);

  if (d.firm) {
    const parts = firmParts(d, d.firm);
    return `<div class="scrim${anim}" data-act="close"></div>
<aside class="drawer sm-drawer sm-drawer-firm${anim}" role="dialog" aria-modal="true" aria-labelledby="sm-said">
  <div class="sm-dtop">
    <button type="button" class="back" data-act="unfirm">${CHEV_L}Back to deal</button>
    <button type="button" class="sm-pop-x" data-act="close" aria-label="Close">${CLOSE_X}</button>
  </div>
  <div class="scroll">
    <p id="sm-said" class="said sm-dsaid-quiet">${drawerSentenceHtml(d)}</p>
    ${parts.body}
    <details class="more"><summary>All terms and desk spread</summary><div class="rows">${termRows(d, d.firm.premium)}</div></details>
  </div>
  <div class="stick sm-stick-firm">${parts.actions}</div>
</aside>`;
  }

  let button = "";
  let status = "";
  if (!d.canQuote) {
    button = `<button type="button" class="btn wide" disabled>Firm prices unavailable</button>`;
    status = "No desk is pinned for this page, so it shows estimates only.";
  } else if (!d.connected) {
    button = `<button type="button" class="btn wide" data-act="connect">Connect wallet</button>`;
    status = "Connect the wallet that will send and receive the Bitcoin.";
  } else if (d.quoting) {
    button = `<button type="button" class="btn wide" disabled>${WAIT}Asking the desk…</button>`;
  } else if (d.agreed) {
    button = `<button type="button" class="btn wide" data-act="ask">Get a firm price</button>`;
  } else {
    button = `<button type="button" class="btn wide" disabled>Get a firm price</button>`;
    status = "Tick the box above to ask for a firm price.";
  }
  if (d.note) status = esc(d.note);
  else if (d.lapsed && !d.quoting) status = "That price ran out. Ask again for a new one.";

  const rate = sells && premium !== null ? premiumRate(d.terms, premium, d.now) : null;
  const share = !sells && premium !== null ? (Number(premium) / Number(d.terms.notional)) * 100 : null;
  const sub =
    premium === null
      ? "Indicative terms until the desk confirms."
      : sells && rate
        ? `${btcShort(premium)} · ${pct(rate.term)} of your BTC locked for ${rate.days} days · estimate`
        : `${btcShort(premium)} · ${pct(share ?? 0)} of BTC hedged · the most you can lose`;
  const legend = d.product === "earn" ? "Sell your upside" : d.product === "underwrite" ? "Sell downside protection" : "With protection";
  const chartHint = sells
    ? "Upfront payout valued at today’s price on the chart; settled in Bitcoin."
    : "Cost valued at today’s price on the chart; settled in Bitcoin.";
  const canOpenTerms = d.product === "earn" || d.product === "underwrite" || d.product === "protect";

  return `<div class="scrim${anim}" data-act="close"></div>
<aside class="drawer sm-drawer${anim}" role="dialog" aria-modal="true" aria-labelledby="sm-said">
  <div class="sm-dtop">
    <button type="button" class="back" data-act="close">${CHEV_L}Change</button>
    ${canOpenTerms ? `<button type="button" class="sm-dterms" data-act="openTerms">Full term sheet${CHEV_R}</button>` : ""}
  </div>
  <div class="scroll">
    <p id="sm-said" class="said">${drawerSentenceHtml(d)}</p>
    <div class="sm-dpay">
      <h2 class="h2">${sells ? "Paid to you today" : "You pay once, today"} <span class="mono accent">${premium === null ? "Pending" : money}</span></h2>
      <p class="sub">${sub}</p>
    </div>
    ${workedRowsHtml(d, premium)}
    <div class="sm-outs">${outcomes(d, money).map(([head, text]) => `<div class="sm-out"><b>${head}</b><p>${text}</p></div>`).join("")}</div>
    <section class="sm-dchart" aria-label="Payoff chart">
      <h3 class="sm-dchart-t">Dollar value on the date</h3>
      <div class="chart" data-chart="review"></div>
      <p class="legend mono"><span><i class="l-unprot"></i>Holding only</span><span><i class="l-prot"></i>${legend}</span></p>
      <p class="fine">${chartHint}</p>
    </section>
    <details class="more"><summary>All terms and desk spread</summary><div class="rows">${termRows(d, premium)}</div></details>
    <div class="riskbox sm-risk"><b>What you take on</b><p>${takesOn(d, money)}</p></div>
  </div>
  <div class="stick">
    <label class="check"><input type="checkbox" data-act="agree"${d.agreed ? " checked" : ""}><span>${acknowledgment(d, money)}</span></label>
    ${button}
    ${d.pastedAddress ? `<p class="warn-note sm-dwarn">Pasted address: payouts settle automatically, but recovering on your own without any service requires connecting your wallet.</p>` : ""}
    <p class="fine sm-dfine">Nothing is sent at this step. The desk’s price holds for ${QUOTE_TTL_S} seconds once you ask.</p>
    <p class="firm-line" role="status">${status}</p>
  </div>
</aside>`;
}
