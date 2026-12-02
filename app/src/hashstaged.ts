import { btcShort, esc } from "./format.ts";
import type { ClientPool } from "./hashprice.ts";
import { HASHRATE_SIZES } from "./hashprice.ts";
import { HP_STEPS, hpHref, type HashpriceMode, type Step } from "./routes.ts";
import { CHEV_L, CHEV_R, kv, optsHtml, term, type Opt } from "./staged.ts";

/**
 * Hashprice for miners, staged like Earn and Protect: a first screen that
 * chooses between the two positions, two questions (hashrate, then block
 * range), and a deal page. The firm price and the contract checks stay in the
 * pool review the deal page opens. Pure builders: main.ts passes the state in.
 */

export type HpCtx = {
  pools: ClientPool[];
  ph: number;
  days: number;
  /** Today's network hashprice, in sats per PH/s per day. */
  satsPerPhDay: number;
  spotHtml: string;
  feedNote: string;
};

export type HpDeal = HpCtx & {
  /** The review can be opened: a pool and a price exist. */
  ready: boolean;
  /** The pool is open for orders, not a preview awaiting the desk's float. */
  live: boolean;
};

const TITLE: Record<HashpriceMode, string> = {
  protect: "Protect your mining revenue",
  exposure: "Buy mining exposure",
};

const LABEL: Partial<Record<Step, string>> = { hashrate: "Hashrate", range: "Block range", deal: "Your deal" };

function poolFor(ctx: HpCtx, days = ctx.days): ClientPool | null {
  return ctx.pools.find((p) => p.days === days) ?? ctx.pools[0] ?? null;
}

/** What one PH/s costs today for this position, or null while the desk has no price. */
function askPerPh(pool: ClientPool, mode: HashpriceMode): bigint | null {
  if (!pool.quote) return null;
  return BigInt(mode === "exposure" ? pool.quote.longAsk : pool.quote.shortAsk);
}

type Figures = {
  pool: ClientPool;
  /** Paid today. */
  cost: bigint;
  /** The cap per PH/s across the range. */
  capPerPh: bigint;
  /** The cap for the whole hashrate. */
  cap: bigint;
  /** Protect: what mining and the contract bring together after the cost, at the least. */
  floor: bigint;
};

function figures(mode: HashpriceMode, ph: number, pool: ClientPool | null): Figures | null {
  if (!pool) return null;
  const unit = askPerPh(pool, mode);
  if (unit === null) return null;
  const capPerPh = BigInt(pool.collateralSats);
  const cost = unit * BigInt(ph);
  const cap = capPerPh * BigInt(ph);
  return { pool, cost, capPerPh, cap, floor: cap - cost };
}

function blocks(pool: ClientPool): string {
  return `#${pool.startBlock.toLocaleString("en-US")} to #${pool.endBlock.toLocaleString("en-US")}`;
}

function perDay(ctx: HpCtx, ph: number): string {
  return btcShort(Math.round(ctx.satsPerPhDay * ph));
}

// ---------------------------------------------------------------------------
// The first screen: the two positions, each led by what it gives a miner
// ---------------------------------------------------------------------------

export function hpStartView(ctx: HpCtx): string {
  const p = figures("protect", 1, poolFor(ctx, 30));
  const e = figures("exposure", 1, poolFor(ctx, 30));
  const caption = p || e
    ? `Figures are for 1 PH/s over about 30 days, at today’s network hashprice of ${Math.round(ctx.satsPerPhDay).toLocaleString("en-US")} sats per PH/s a day.`
    : esc(ctx.feedNote || "Figures appear as soon as today’s network data loads.");
  return `
<div class="st-start">
  <div class="st-shead"><h1 class="st-h1">Hashprice contracts for Bitcoin miners</h1>${ctx.spotHtml}</div>
  <p class="st-lede">Settle in advance what your hashrate earns over the next block range, or buy what a machine would mine without running one. Everything is paid in Bitcoin.</p>
  <h2 class="st-h2">What would you like to do?</h2>
  <div class="st-cards">
    <a class="st-card" href="${hpHref("protect", "hashrate")}">
      <span class="st-apy mono">${p ? `${btcShort(p.floor)} or more` : "—"}</span>
      <b>Protect your mining revenue</b>
      <span class="st-card-p">If difficulty rises or fees fall, the contract makes up the difference, so what each PH/s brings you over the range cannot drop below this.</span>
      <span class="st-card-go">Start${CHEV_R}</span>
    </a>
    <a class="st-card" href="${hpHref("exposure", "hashrate")}">
      <span class="st-apy mono">${e ? `${btcShort(e.cost)} today` : "—"}</span>
      <b>Buy mining exposure</b>
      <span class="st-card-p">Receive the Bitcoin 1 PH/s mines over the range, up to ${e ? btcShort(e.capPerPh) : "a cap"}, without owning a machine.</span>
      <span class="st-card-go">Start${CHEV_R}</span>
    </a>
  </div>
  <p class="st-cap">${caption} Already holding contracts? <a href="${hpHref("protect", "terms")}">Sell them back from the full terms</a></p>
  <div class="st-facts">
    <div><b>Settled on the network’s numbers</b><span>The contract pays on what one PH/s earned across the whole network over the range, so your own pool and uptime do not change it.</span></div>
    <div><b>Paid in Bitcoin</b><span>The cost, the payout and the cap are all in Bitcoin, so the dollar price does not enter into it.</span></div>
    <div><b>Fully funded</b><span>Every payout the contract can make is locked in Bitcoin from the day it opens.</span></div>
  </div>
</div>`;
}

// ---------------------------------------------------------------------------
// The two questions
// ---------------------------------------------------------------------------

function saidHp(mode: HashpriceMode, step: Step, ctx: HpCtx, links: boolean): string {
  const at = HP_STEPS.indexOf(step);
  const to = (s: Step) => (links && s !== step ? hpHref(mode, s) : undefined);
  const pool = poolFor(ctx);
  const rate = term(`${ctx.ph} PH/s`, to("hashrate"));
  const range = at >= 1 && pool ? term(`about ${pool.days} days`, to("range")) : `<span class="st-blank">a block range</span>`;
  return mode === "protect"
    ? `Protect what ${rate} earns over ${range}.`
    : `Receive what ${rate} mines over ${range}.`;
}

function hpSide(mode: HashpriceMode, step: Step, ctx: HpCtx): string {
  const f = figures(mode, ctx.ph, poolFor(ctx));
  const last = step === "range";
  let rest = "";
  if (f && last) {
    rest = mode === "protect"
      ? `<p class="st-hero"><span class="mono">${btcShort(f.floor)}</span> or more</p>
<p class="sub">What mining and the contract bring you over the range, after the ${btcShort(f.cost)} it costs today.</p>`
      : `<p class="st-hero"><span class="mono">${btcShort(f.cost)}</span> today</p>
<p class="sub">For what ${ctx.ph} PH/s mines over the range, paid in Bitcoin, up to ${btcShort(f.cap)}.</p>`;
    rest += `<div class="chart" data-chart="hashprice" data-mode="${mode}"></div>
<p class="legend mono">${mode === "protect" ? `<span><i class="l-unprot"></i>Mining alone</span><span><i class="l-prot"></i>With the contract</span>` : `<span><i class="l-prot"></i>Your result, after the cost</span><span><i class="l-unprot"></i>Not trading</span>`}</p>
<p class="st-hint">The contract settles at block #${f.pool.endBlock.toLocaleString("en-US")}, with no way out before then.</p>`;
  } else if (f) {
    rest = `<p class="st-hint">${mode === "protect" ? `At ${ctx.ph} PH/s over about ${f.pool.days} days, you keep at least ${btcShort(f.floor)} after the cost.` : `At ${ctx.ph} PH/s over about ${f.pool.days} days, it costs ${btcShort(f.cost)} today.`} The next question sets the range.</p>`;
  } else {
    rest = `<p class="st-hint">${esc(ctx.feedNote || "Figures appear as soon as today’s network data loads.")}</p>`;
  }
  return `<aside class="card split-side fit st-side" aria-label="Your deal so far">
  <p class="st-said">${saidHp(mode, step, ctx, false)}</p>
  ${rest}
</aside>`;
}

function hashrateBody(mode: HashpriceMode, ctx: HpCtx): { ask: string; sub: string; controls: string; line: string } {
  const pool = poolFor(ctx);
  const opts: Opt[] = HASHRATE_SIZES.map((ph) => {
    const f = figures(mode, ph, pool);
    return {
      act: "hpPh",
      v: ph,
      on: ph === ctx.ph,
      main: `${ph} PH/s`,
      sub: `mines about ${perDay(ctx, ph)} a day`,
      lead: f ? (mode === "protect" ? btcShort(f.floor) : btcShort(f.cost)) : "—",
      tail: f ? (mode === "protect" ? `or more<i class="st-sep"> · </i>costs ${btcShort(f.cost)} today` : `today<i class="st-sep"> · </i>pays up to ${btcShort(f.cap)}`) : "",
    };
  });
  const f = figures(mode, ctx.ph, pool);
  return {
    ask: mode === "protect" ? "How much of your hashrate do you want to protect?" : "How much hashrate do you want exposure to?",
    sub: mode === "protect"
      ? "Pick the share of your machines’ output to cover. The rest stays exposed to difficulty and fees."
      : "You pay for it today and receive what it mined once the range ends.",
    controls: optsHtml("Hashrate", opts, "four"),
    line: f
      ? mode === "protect"
        ? `Over about ${f.pool.days} days, ${ctx.ph} PH/s brings you <b>${btcShort(f.floor)} or more</b> after the cost.`
        : `${ctx.ph} PH/s costs <b>${btcShort(f.cost)} today</b> and pays up to ${btcShort(f.cap)}.`
      : "",
  };
}

function rangeBody(mode: HashpriceMode, ctx: HpCtx): { ask: string; sub: string; controls: string; line: string } {
  const opts: Opt[] = ctx.pools.map((pool) => {
    const f = figures(mode, ctx.ph, pool);
    return {
      act: "hpDays",
      v: pool.days,
      on: pool.days === (poolFor(ctx)?.days ?? ctx.days),
      main: `About ${pool.days} days`,
      sub: `blocks ${blocks(pool)}`,
      lead: f ? (mode === "protect" ? btcShort(f.floor) : btcShort(f.cost)) : "—",
      tail: f ? (mode === "protect" ? `or more<i class="st-sep"> · </i>costs ${btcShort(f.cost)} today` : `today<i class="st-sep"> · </i>pays up to ${btcShort(f.cap)}`) : "",
    };
  });
  const f = figures(mode, ctx.ph, poolFor(ctx));
  return {
    ask: "Over which block range?",
    sub: "The contract settles once the last block of the range is mined, on what one PH/s earned across the network in that range.",
    controls: optsHtml("Block range", opts, opts.length === 2 ? "two" : ""),
    line: f
      ? mode === "protect"
        ? `This range brings you <b>${btcShort(f.floor)} or more</b> for ${btcShort(f.cost)} today.`
        : `This range costs <b>${btcShort(f.cost)} today</b> and pays up to ${btcShort(f.cap)}.`
      : "",
  };
}

export function hpStepView(mode: HashpriceMode, step: Step, ctx: HpCtx): string {
  const steps = HP_STEPS;
  const at = Math.max(0, steps.indexOf(step));
  const next = steps[at + 1] ?? "deal";
  const body = step === "range" ? rangeBody(mode, ctx) : hashrateBody(mode, ctx);
  const ready = figures(mode, ctx.ph, poolFor(ctx)) !== null;
  const cta = next === "deal" ? "See your deal" : "Continue";
  const go = ready
    ? `${body.line ? `<p class="st-line">${body.line}</p>` : ""}<a class="btn" href="${hpHref(mode, next)}">${cta}</a>`
    : `<p class="st-line warn-note">${esc(ctx.feedNote || "Waiting for today’s network data.")}</p><button type="button" class="btn" disabled>${cta}</button>`;
  const back = at === 0 ? "#/hashprice" : hpHref(mode, steps[at - 1]!);
  const pool = poolFor(ctx);
  const done = at > 0
    ? `<nav class="st-done" aria-label="Your answers"><a href="${hpHref(mode, "hashrate")}" title="Change this"><span>Hashrate</span> <b>${ctx.ph} PH/s</b></a>${pool ? `<span class="st-done-fact"><span>Today</span> <b>${Math.round(ctx.satsPerPhDay).toLocaleString("en-US")} sats/PH/d</b></span>` : ""}</nav>`
    : "";
  return `
<div class="st">
  <div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>${TITLE[mode]}</b><span class="mono">${at + 1} of ${steps.length}</span></div>
  <div class="st-prog" aria-hidden="true">${steps.map((_, i) => `<i${i <= at ? ' class="on"' : ""}></i>`).join("")}</div>
  <div class="st-head"><h1 class="st-title">${TITLE[mode]}</h1>${ctx.spotHtml}</div>
  <div class="split ts-split st-cols">
    <section class="card split-main st-steps" aria-label="Steps">
      ${done}
      <div class="st-open">
        <div class="st-lab"><span class="st-n" aria-hidden="true">${at + 1}</span><span>${LABEL[step] ?? ""}</span><span class="st-of">Step ${at + 1} of ${steps.length}</span></div>
        <p class="st-said">${saidHp(mode, step, ctx, true)}</p>
        <h2 class="st-q">${body.ask}</h2>
        <p class="st-sub">${body.sub}</p>
        ${body.controls}
        <div class="st-go">${go}</div>
      </div>
    </section>
    ${hpSide(mode, step, ctx)}
  </div>
</div>`;
}

// ---------------------------------------------------------------------------
// The deal
// ---------------------------------------------------------------------------

export function hpDealView(mode: HashpriceMode, d: HpDeal): string {
  const f = figures(mode, d.ph, poolFor(d));
  const back = hpHref(mode, "range");
  const full = hpHref(mode, "terms");
  if (!f) {
    return `<div class="st st-deal"><p class="st-take">${esc(d.feedNote || "Waiting for today’s network data.")}</p><p><a class="textbtn" href="${back}">Change your choices</a></p></div>`;
  }
  const pool = f.pool;
  const end = `#${pool.endBlock.toLocaleString("en-US")}`;
  const capPh = `${btcShort(f.capPerPh)}/PH`;
  const said = mode === "protect"
    ? `Protect what ${term(`${d.ph} PH/s`, hpHref(mode, "hashrate"))} earns from block ${term(`#${pool.startBlock.toLocaleString("en-US")}`, back)} to ${term(end, back)}, for <span class="nowrap">${btcShort(f.cost)} today</span>.`
    : `Receive what ${term(`${d.ph} PH/s`, hpHref(mode, "hashrate"))} mines from block ${term(`#${pool.startBlock.toLocaleString("en-US")}`, back)} to ${term(end, back)}, for <span class="nowrap">${btcShort(f.cost)} today</span>.`;
  const outs: Array<[string, string]> = mode === "protect"
    ? [
        [`If hashprice ends at or below ${capPh}`, `Your mining and the contract together come to ${btcShort(f.cap)}, so after the ${btcShort(f.cost)} you paid you keep ${btcShort(f.floor)}, however far difficulty rose or fees fell.`],
        [`If hashprice ends above ${capPh}`, `The contract pays nothing and everything you mined is yours, which leaves you with more than ${btcShort(f.floor)}.`],
      ]
    : [
        [`If hashprice ends at or below ${capPh}`, `The contract pays exactly what ${d.ph} PH/s earned across the network over the range. You come out ahead when that is more than the ${btcShort(f.cost)} you paid.`],
        [`If hashprice ends above ${capPh}`, `The contract pays its cap, ${btcShort(f.cap)}, and what was mined above that is not part of it.`],
      ];
  const takes = mode === "protect"
    ? `You pay ${btcShort(f.cost)} today and the contract settles once block ${end} is mined. It pays on what one PH/s earned across the whole network, not on your own machines, so downtime or your pool’s fees are not covered. Above ${capPh} the contract pays nothing, and the ${btcShort(f.cost)} is not returned.`
    : `The ${btcShort(f.cost)} is the most you can lose. If difficulty rises or fees fall, the range pays less than you paid, and nothing is paid before block ${end} is mined.`;
  const takeOn = `<h2 class="st-h">What you take on</h2>
<p class="st-take">${takes}</p>
<a class="st-full" href="${full}"><span>Full terms, four worked outcomes and the contract’s legs</span>${CHEV_R}</a>`;
  const button = d.ready
    ? `<button type="button" class="btn" data-act="hpReview" data-v="${mode}">${d.live ? "Review and get a firm price" : "Review the contract"}</button>`
    : `<button type="button" class="btn" disabled>Review and get a firm price</button>`;
  const fine = d.live
    ? "Nothing is sent at this step. The desk’s price holds for 60 seconds once you ask, after the contract is checked."
    : "This range is a preview while the desk funds it, so you can read the contract but not yet trade it.";
  const rows = [
    kv("Hashrate", `${d.ph} PH/s`),
    kv("Block range", `#${pool.startBlock.toLocaleString("en-US")} to ${end}`),
    kv("Length", `about ${pool.days} days`),
    kv(mode === "protect" ? "Covers hashprice up to" : "Cap", capPh),
    kv(mode === "protect" ? "Brings you at least" : "Most it can pay", btcShort(mode === "protect" ? f.floor : f.cap)),
    kv("You pay today", btcShort(f.cost), true),
  ].join("");
  return `
<div class="st st-deal">
  <div class="st-top"><a class="st-back" href="${back}" aria-label="Back">${CHEV_L}</a><b>Your deal</b><span class="mono">3 of 3</span></div>
  <div class="st-prog" aria-hidden="true"><i class="on"></i><i class="on"></i><i class="on"></i></div>
  <div class="split ts-split st-cols">
    <div class="split-main st-main">
      <a class="st-change" href="${back}">${CHEV_L}Change your choices</a>
      <h1 class="st-said-big">${said}</h1>
      <div class="st-outs">${outs.map(([h, t]) => `<div class="st-out"><b>${h}</b><p>${t}</p></div>`).join("")}</div>
      <div class="st-narrow">${takeOn}</div>
      <div class="st-go">
        ${button}
        <p class="st-fine">${fine}</p>
      </div>
    </div>
    <aside class="card split-side st-side st-terms" aria-label="Your terms">
      <div class="rows">${rows}</div>
      <div class="st-wide">${takeOn}</div>
    </aside>
  </div>
  <section class="st-more" aria-label="What it pays at each hashprice">
    <h2 class="st-more-h">What it pays at each hashprice</h2>
    <div class="chart" data-chart="hashprice" data-mode="${mode}"></div>
    <p class="legend mono">${mode === "protect" ? `<span><i class="l-unprot"></i>Mining alone</span><span><i class="l-prot"></i>With the contract</span>` : `<span><i class="l-prot"></i>Your result, after the cost</span><span><i class="l-unprot"></i>Not trading</span>`}</p>
  </section>
</div>`;
}
