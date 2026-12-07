import {
  createRestClient,
  createSovereignClient,
  DEFAULT_DESK_KINDS,
  pkScriptOf,
  quoteOptionPremium,
  type ApiPositionRow,
  type BuilderFeeConfig,
  type DeskPublicInfo,
  type OptionChainSnapshot,
  type OptionKind,
  type OptionSide,
  type RfqQuoteTerms,
  type SovereignClient,
} from "../../client/index.ts";
import { renderChainView } from "./chain-view.ts";
import { computePayoffCurve, type PayoffUnit } from "./payoff-chart.ts";
import { renderPositionsView } from "./positions.ts";
import { ALL_PRESETS, type DraftLeg } from "./templates.ts";
import { parseBuilderQuery, renderTicketView, type ActiveFirmQuote } from "./ticket.ts";

declare const __SOVEREIGN_BUILDER__: {
  network?: string;
  apiUrl?: string;
  desks?: Array<{ name: string; pubkey: string }>;
  oraclePubkey?: string;
  backupPubkey?: string;
  relays?: string[];
  arkUrl?: string;
  emulatorUrl?: string;
  executorUrl?: string;
};

type Tab = "chain" | "ticket" | "positions";

const YEAR = 365 * 24 * 60 * 60;
const buildCfg = typeof __SOVEREIGN_BUILDER__ !== "undefined" ? __SOVEREIGN_BUILDER__ : {};
const keysUnpinned = !buildCfg.desks?.length || !buildCfg.oraclePubkey;
const NON_MAINNET_NETWORKS = new Set(["mutinynet", "regtest", "signet", "testnet"]);
// Fail closed: only allow unpinned `/api/v1/info` keys when the build itself pins a test network.
const pinnedNetwork = buildCfg.network?.trim().toLowerCase() ?? "";
const unpinnedBlocked = keysUnpinned && !NON_MAINNET_NETWORKS.has(pinnedNetwork);
const apiOrigin = (buildCfg.apiUrl || window.location.origin).replace(/\/+$/, "");
const rest = createRestClient(apiOrigin);

/** Interpolate per-strike implied volatility from the cached chain snapshot (matching desk `resolveVolForKind`). */
function sliceStrikeVol(
  slice: OptionChainSnapshot["expiries"][number],
  strikeCents: number,
  isCall: boolean,
): number | null {
  const pts: Array<{ k: number; iv: number }> = [];
  for (const row of slice.rows) {
    const iv = isCall ? row.call?.iv : row.put?.iv;
    if (typeof iv === "number" && Number.isFinite(iv) && iv > 0) {
      pts.push({ k: row.strikeCents, iv });
    }
  }
  if (!pts.length) return slice.atmIv && slice.atmIv > 0 ? slice.atmIv : null;
  pts.sort((a, b) => a.k - b.k);
  if (strikeCents <= pts[0]!.k) return pts[0]!.iv;
  if (strikeCents >= pts[pts.length - 1]!.k) return pts[pts.length - 1]!.iv;
  for (let i = 1; i < pts.length; i += 1) {
    const lo = pts[i - 1]!;
    const hi = pts[i]!;
    if (strikeCents <= hi.k) {
      if (hi.k === lo.k) return lo.iv;
      const t = (strikeCents - lo.k) / (hi.k - lo.k);
      return lo.iv + t * (hi.iv - lo.iv);
    }
  }
  return pts[pts.length - 1]!.iv;
}

function chainVolForSide(chain: OptionChainSnapshot, expiry: number, strikeCents: number, isCall: boolean, nowSec: number): number | null {
  const exps = [...chain.expiries].sort((a, b) => a.expiry - b.expiry);
  if (!exps.length) return null;
  const exact = exps.find((e) => e.expiry === expiry);
  if (exact) return sliceStrikeVol(exact, strikeCents, isCall);
  if (expiry <= exps[0]!.expiry) return sliceStrikeVol(exps[0]!, strikeCents, isCall);
  if (expiry >= exps[exps.length - 1]!.expiry) return sliceStrikeVol(exps[exps.length - 1]!, strikeCents, isCall);
  for (let i = 1; i < exps.length; i += 1) {
    const lo = exps[i - 1]!;
    const hi = exps[i]!;
    if (expiry <= hi.expiry) {
      const vLo = sliceStrikeVol(lo, strikeCents, isCall);
      const vHi = sliceStrikeVol(hi, strikeCents, isCall);
      if (vLo == null) return vHi;
      if (vHi == null) return vLo;
      const tLo = Math.max(lo.expiry - nowSec, 1);
      const tHi = Math.max(hi.expiry - nowSec, 1);
      const t = Math.max(expiry - nowSec, 1);
      if (tHi <= tLo) return vLo;
      const w = (t - tLo) / (tHi - tLo);
      const totalVar = (vLo * vLo * tLo) * (1 - w) + (vHi * vHi * tHi) * w;
      return totalVar > 0 ? Math.sqrt(totalVar / t) : vLo;
    }
  }
  return null;
}

function lookupChainLegVol(chain: OptionChainSnapshot | null, leg: DraftLeg, nowSec: number): number | null {
  if (!chain || !chain.expiries.length) return null;
  const strikeCents = Math.round(leg.strikeUsd * 100);
  if (leg.kind === 6) {
    const cIv = chainVolForSide(chain, leg.expiry, Math.round(leg.limitUsd * 100) || strikeCents, true, nowSec);
    const pIv = chainVolForSide(chain, leg.expiry, strikeCents, false, nowSec);
    if (cIv != null && pIv != null) return leg.side === 0 ? Math.min(cIv, pIv) : Math.max(cIv, pIv);
    return cIv ?? pIv;
  }
  const isCall = leg.kind === 0 || leg.kind === 3 || leg.kind === 5;
  return chainVolForSide(chain, leg.expiry, strikeCents, isCall, nowSec);
}

function escHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const state: {
  tab: Tab;
  theme: "dark" | "light";
  info: DeskPublicInfo | null;
  chain: OptionChainSnapshot | null;
  chainLoading: boolean;
  chainError: string;
  selectedExpiry: number | null;
  sizeBtc: number;
  legs: DraftLeg[];
  unit: PayoffUnit;
  userAddress: string;
  userPubkey: string;
  builder: BuilderFeeConfig | null;
  quoting: boolean;
  quoteError: string;
  activeQuote: ActiveFirmQuote | null;
  positions: ApiPositionRow[];
  posLoading: boolean;
  posError: string;
  posNote: string;
} = {
  tab: "chain",
  theme: "dark",
  info: null,
  chain: null,
  chainLoading: true,
  chainError: "",
  selectedExpiry: null,
  sizeBtc: 0.1,
  legs: [],
  unit: "usd",
  userAddress: "",
  userPubkey: "",
  builder: parseBuilderQuery(window.location.search),
  quoting: false,
  quoteError: "",
  activeQuote: null,
  positions: [],
  posLoading: false,
  posError: "",
  posNote: "",
};

let client: SovereignClient | null = null;

function ensureClient(): SovereignClient | null {
  if (client) return client;
  if (unpinnedBlocked) return null;
  const desks = buildCfg.desks?.length
    ? buildCfg.desks
    : state.info?.deskPubkey
      ? [{ name: "Sovereign", pubkey: state.info.deskPubkey }]
      : [];
  const oraclePubkey = buildCfg.oraclePubkey ?? state.info?.oraclePubkey ?? null;
  if (!desks.length || !oraclePubkey) return null;
  client = createSovereignClient({
    network: buildCfg.network || state.info?.network || "mutinynet",
    desks,
    oraclePubkey,
    backupPubkey: buildCfg.backupPubkey ?? state.info?.backupPubkey ?? null,
    relays: buildCfg.relays?.length ? buildCfg.relays : state.info?.relays,
    arkUrl: buildCfg.arkUrl || state.info?.arkUrl,
    emulatorUrl: buildCfg.emulatorUrl,
    executorUrl: buildCfg.executorUrl ?? state.info?.executorUrl ?? "",
    apiUrl: apiOrigin,
    transport: "http",
    storageMode: "memory",
  });
  return client;
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

function allowedKinds(): readonly OptionKind[] {
  return state.info?.allowedKinds?.length ? state.info.allowedKinds : DEFAULT_DESK_KINDS;
}

function spotUsd(): number {
  if (state.chain?.spotUsd) return state.chain.spotUsd;
  if (state.info?.spotCents) return Number(state.info.spotCents) / 100;
  return 100_000;
}

function refreshIndicativePremiums() {
  const sCents = spotUsd() * 100;
  const t = nowS();
  const spreadBps = state.info?.spreadBps ?? state.chain?.spreadBps ?? 500;
  for (const leg of state.legs) {
    const col = BigInt(Math.max(1000, Math.round(leg.collateralBtc * 1e8)));
    const q = quoteOptionPremium({
      kind: leg.kind,
      side: leg.side,
      collateral: col,
      spotCents: sCents,
      strikeCents: Math.round(leg.strikeUsd * 100),
      limitCents: Math.round(leg.limitUsd * 100),
      years: Math.max(leg.expiry - t, 60) / YEAR,
      vol: leg.iv > 0 ? leg.iv : 0.6,
      spreadBps,
    });
    leg.premiumSats = q ? q.premiumSats : 0n;
  }
}

function bindScrub() {
  const svg = document.querySelector<SVGSVGElement>('svg[data-payoff-svg="1"]');
  const line = document.querySelector<SVGLineElement>('line[data-scrub-line="1"]');
  const readout = document.querySelector<HTMLElement>('[data-scrub-readout="1"]');
  if (!svg || !line || !readout || !state.legs.length) return;
  const summary = computePayoffCurve({
    legs: state.legs,
    spotUsd: spotUsd(),
    nowS: nowS(),
    unit: state.unit,
  });
  const padL = 56;
  const padR = 14;
  const W = 540;
  svg.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * W;
    const clamped = Math.max(padL, Math.min(W - padR, relX));
    const frac = (clamped - padL) / (W - padL - padR);
    const idx = Math.min(summary.points.length - 1, Math.max(0, Math.round(frac * (summary.points.length - 1))));
    const pt = summary.points[idx];
    if (!pt) return;
    line.setAttribute("x1", clamped.toFixed(1));
    line.setAttribute("x2", clamped.toFixed(1));
    line.setAttribute("opacity", "0.85");
    const fmt = (v: number) =>
      state.unit === "usd"
        ? `${v >= 0 ? "+" : "−"}$${Math.round(Math.abs(v)).toLocaleString("en-US")}`
        : `${v >= 0 ? "+" : "−"}₿${Math.abs(v).toFixed(4)}`;
    readout.textContent = `$${Math.round(pt.spotUsd).toLocaleString("en-US")} · Exp ${fmt(pt.expiryPnl)} · Now ${fmt(pt.nowPnl)}`;
  });
  svg.addEventListener("pointerleave", () => {
    line.setAttribute("opacity", "0");
    readout.textContent = `Spot $${Math.round(spotUsd()).toLocaleString("en-US")}`;
  });
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;
  document.documentElement.setAttribute("data-theme", state.theme);
  const expiries = state.chain?.expiries.map((e) => e.expiry) ?? [];
  const netLabel = escHtml((state.info?.network || buildCfg.network || "mutinynet").toUpperCase());
  const spotLabel = `$${Math.round(spotUsd()).toLocaleString("en-US")}`;
  const unpinnedBadge = keysUnpinned
    ? `<span class="badge warn mono" title="Desk/oracle keys loaded from /api/v1/info instead of build-time pins">UNPINNED KEYS</span>`
    : "";

  let mainHtml = "";
  if (state.tab === "chain") {
    mainHtml = renderChainView({
      chain: state.chain,
      selectedExpiry: state.selectedExpiry,
      sizeBtc: state.sizeBtc,
      loading: state.chainLoading,
      error: state.chainError,
    });
  } else if (state.tab === "ticket") {
    refreshIndicativePremiums();
    mainHtml = renderTicketView({
      legs: state.legs,
      allowedKinds: allowedKinds(),
      expiries,
      spotUsd: spotUsd(),
      nowS: nowS(),
      unit: state.unit,
      userAddress: state.userAddress,
      builder: state.builder,
      quoting: state.quoting,
      quoteError: state.quoteError,
      activeQuote: state.activeQuote,
    });
  } else {
    mainHtml = renderPositionsView({
      userAddress: state.userAddress,
      positions: state.positions,
      loading: state.posLoading,
      error: state.posError,
      actionNote: state.posNote,
      nowS: nowS(),
    });
  }

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <span>Sovereign Builder</span>
        <span class="badge accent mono">${netLabel}</span>
        ${unpinnedBadge}
        <span class="badge mono">BTC ${spotLabel}</span>
        ${state.builder ? `<span class="badge ok mono">Fee ${(state.builder.feeBps / 100).toFixed(2)}%</span>` : ""}
      </div>
      <nav class="tabs" aria-label="Workspace">
        <button type="button" class="tab-btn${state.tab === "chain" ? " active" : ""}" data-tab="chain">Chain</button>
        <button type="button" class="tab-btn${state.tab === "ticket" ? " active" : ""}" data-tab="ticket">Ticket${state.legs.length ? ` (${state.legs.length})` : ""}</button>
        <button type="button" class="tab-btn${state.tab === "positions" ? " active" : ""}" data-tab="positions">Positions</button>
      </nav>
      <div class="controls">
        <input type="text" class="input mono" style="width:210px" placeholder="Arkade address (ark1… / tark1…)"
          value="${escHtml(state.userAddress)}" data-user-address="1" aria-label="Your Arkade address" />
        <button type="button" class="btn" data-toggle-theme="1" title="Toggle light/dark theme">${state.theme === "dark" ? "Light" : "Dark"}</button>
      </div>
    </header>
    <main>${mainHtml}</main>
  `;
  bindScrub();
}

async function loadInfoAndChain() {
  try {
    if (!state.info) state.info = await rest.getInfo();
  } catch (err) {
    state.chainError = err instanceof Error ? err.message : "Could not reach desk /api/v1/info";
  }
  try {
    state.chain = await rest.getChain();
    state.chainError = "";
    if (!state.selectedExpiry && state.chain.expiries.length) {
      state.selectedExpiry = state.chain.expiries[0]!.expiry;
    }
  } catch (err) {
    state.chainError = err instanceof Error ? err.message : "Could not load /api/v1/chain";
  } finally {
    state.chainLoading = false;
    render();
  }
}

async function loadPositions() {
  const addr = state.userAddress.trim();
  if (!addr) {
    state.positions = [];
    render();
    return;
  }
  state.posLoading = true;
  state.posError = "";
  render();
  try {
    const script = pkScriptOf(addr);
    state.positions = await rest.getPositions({ script });
  } catch (err) {
    state.posError = err instanceof Error ? err.message : "Could not load positions";
  } finally {
    state.posLoading = false;
    render();
  }
}

async function requestFirmRfq() {
  const c = ensureClient();
  if (!c) {
    state.quoteError = unpinnedBlocked
      ? "Refusing firm RFQ: desk and oracle keys must be pinned at build time unless built explicitly for a test network."
      : "Desk keys are not loaded yet.";
    render();
    return;
  }
  state.quoting = true;
  state.quoteError = "";
  state.activeQuote = null;
  render();
  try {
    const toTerms = (l: DraftLeg): RfqQuoteTerms => ({
      side: l.side,
      kind: l.kind,
      strike: Math.round(l.strikeUsd * 100),
      limit: l.kind === 0 || l.kind === 1 ? 0 : Math.round(l.limitUsd * 100),
      collateral: BigInt(Math.round(l.collateralBtc * 1e8)),
      expiry: l.expiry,
    });

    if (state.legs.length === 1) {
      const res = await c.requestQuotes({
        terms: toTerms(state.legs[0]!),
        userAddress: state.userAddress.trim(),
        userPubkey: state.userPubkey.trim() || undefined,
        builder: state.builder ?? undefined,
        transport: "http",
      });
      if (!res.quotes.length) {
        state.quoteError = res.note || "No firm quote returned.";
        return;
      }
      const quote = res.quotes[0]!;
      state.legs[0]!.premiumSats = BigInt(quote.premium);
      state.activeQuote = { kind: "single", quote, cancelDelegated: false, delegating: true };
      render();
      const del = await c.registerExecutorDelegations(quote, 5_000);
      state.activeQuote = { kind: "single", quote, cancelDelegated: del.cancel, delegating: false };
    } else {
      const nowSec = nowS();
      const referenceVols: number[] = [];
      for (const l of state.legs) {
        const iv = lookupChainLegVol(state.chain, l, nowSec);
        if (iv == null || !(iv > 0) || !Number.isFinite(iv)) {
          state.quoteError = "Chain volatility surface is unavailable for one or more strikes — refresh the chain before requesting a batch quote.";
          return;
        }
        referenceVols.push(iv);
      }
      const referenceSpreadBps = state.info?.spreadBps ?? state.chain?.spreadBps;
      const res = await c.requestBatchQuote({
        legs: state.legs.map(toTerms),
        userAddress: state.userAddress.trim(),
        userPubkey: state.userPubkey.trim() || undefined,
        builder: state.builder ?? undefined,
        referenceSpotCents: Math.round(spotUsd() * 100),
        referenceVols,
        ...(referenceSpreadBps !== undefined ? { referenceSpreadBps } : {}),
      });
      if (!res.quote) {
        state.quoteError = res.note || "No batch quote returned.";
        return;
      }
      res.quote.legs.forEach((ql, i) => {
        if (state.legs[i]) state.legs[i]!.premiumSats = BigInt(ql.premium);
      });
      state.activeQuote = { kind: "batch", quote: res.quote, cancelDelegated: false, delegating: true };
      render();
      // Await executor cancel delegation precondition before revealing batch funding URI.
      const okDel = res.boundBatch ? await c.registerBatchCancelDelegation(res.boundBatch, 5_000) : false;
      state.activeQuote = { kind: "batch", quote: res.quote, cancelDelegated: okDel, delegating: false };
    }
  } catch (err) {
    state.quoteError = err instanceof Error ? err.message : "RFQ request failed.";
  } finally {
    state.quoting = false;
    render();
  }
}

document.addEventListener("click", (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-tab],[data-toggle-theme],[data-select-expiry],[data-add-leg],[data-preset],[data-remove-leg],[data-add-blank-leg],[data-clear-legs],[data-unit],[data-request-rfq],[data-copy-uri],[data-reveal-batch-uri],[data-refresh-positions],[data-pos-action]");
  if (!target) return;

  if (target.dataset.tab) {
    state.tab = target.dataset.tab as Tab;
    render();
    if (state.tab === "positions") void loadPositions();
    return;
  }
  if (target.dataset.toggleTheme) {
    state.theme = state.theme === "dark" ? "light" : "dark";
    render();
    return;
  }
  if (target.dataset.selectExpiry) {
    state.selectedExpiry = Number(target.dataset.selectExpiry);
    render();
    return;
  }
  if (target.dataset.addLeg) {
    if (state.legs.length >= 4) {
      state.tab = "ticket";
      state.quoteError = "Maximum 4 legs per atomic batch.";
      render();
      return;
    }
    state.legs.push({
      id: `chain-${Date.now()}-${state.legs.length}`,
      kind: Number(target.dataset.kind) as OptionKind,
      side: Number(target.dataset.side) as OptionSide,
      strikeUsd: Number(target.dataset.strike) / 100,
      limitUsd: 0,
      expiry: Number(target.dataset.expiry),
      collateralBtc: state.sizeBtc,
      iv: Number(target.dataset.iv) || 0.6,
      premiumSats: 0n,
    });
    state.activeQuote = null;
    state.quoteError = "";
    state.tab = "ticket";
    render();
    return;
  }
  if (target.dataset.preset) {
    const preset = ALL_PRESETS.find((p) => p.id === target.dataset.preset);
    if (!preset) return;
    const exps = state.chain?.expiries ?? [];
    const front = state.selectedExpiry ?? exps[0]?.expiry ?? Math.ceil((nowS() + 14 * 86_400) / 3600) * 3600;
    const far = exps.find((e) => e.expiry > front)?.expiry ?? front + 14 * 86_400;
    const atmIv = exps.find((e) => e.expiry === front)?.atmIv ?? 0.62;
    state.legs = preset.build({ spotUsd: spotUsd(), expiry: front, farExpiry: far, sizeBtc: state.sizeBtc, atmIv });
    state.activeQuote = null;
    state.quoteError = "";
    render();
    return;
  }
  if (target.dataset.removeLeg !== undefined) {
    state.legs.splice(Number(target.dataset.removeLeg), 1);
    state.activeQuote = null;
    render();
    return;
  }
  if (target.dataset.addBlankLeg) {
    if (state.legs.length >= 4) return;
    const front = state.selectedExpiry ?? state.chain?.expiries[0]?.expiry ?? Math.ceil((nowS() + 14 * 86_400) / 3600) * 3600;
    state.legs.push({
      id: `blank-${Date.now()}`,
      side: 1,
      kind: 0,
      strikeUsd: Math.round((spotUsd() * 1.05) / 1000) * 1000,
      limitUsd: 0,
      expiry: front,
      collateralBtc: state.sizeBtc,
      iv: 0.62,
      premiumSats: 0n,
    });
    state.activeQuote = null;
    render();
    return;
  }
  if (target.dataset.clearLegs) {
    state.legs = [];
    state.activeQuote = null;
    state.quoteError = "";
    render();
    return;
  }
  if (target.dataset.unit) {
    state.unit = target.dataset.unit as PayoffUnit;
    render();
    return;
  }
  if (target.dataset.requestRfq) {
    void requestFirmRfq();
    return;
  }
  if (target.dataset.copyUri) {
    void navigator.clipboard?.writeText(target.dataset.copyUri).catch(() => undefined);
    target.textContent = "Copied!";
    return;
  }
  if (target.dataset.revealBatchUri && state.activeQuote?.kind === "batch") {
    state.activeQuote = { ...state.activeQuote, cancelDelegated: true };
    render();
    return;
  }
  if (target.dataset.refreshPositions) {
    void loadPositions();
    return;
  }
  if (target.dataset.posAction && target.dataset.rfqId) {
    const id = target.dataset.rfqId;
    const act = target.dataset.posAction;
    void (async () => {
      state.posError = "";
      state.posNote = "";
      const res = act === "reboard"
        ? await rest.reboardPosition(id)
        : act === "settle"
          ? await rest.settlePosition(id)
          : await rest.refundPosition(id);
      if (res.ok) state.posNote = `${act} succeeded: ${JSON.stringify(res.body)}`;
      else state.posError = `${act} refused (${res.status}): ${String(res.body.error ?? JSON.stringify(res.body))}`;
      await loadPositions();
    })();
  }
});

document.addEventListener("change", (ev) => {
  const el = ev.target as HTMLInputElement | HTMLSelectElement | null;
  if (!el) return;
  if (el.dataset.userAddress) {
    state.userAddress = el.value.trim();
    state.activeQuote = null;
    render();
    if (state.tab === "positions") void loadPositions();
    return;
  }
  if (el.dataset.chainSize) {
    const v = Number(el.value);
    if (Number.isFinite(v) && v >= 0.0005 && v <= 10) state.sizeBtc = v;
    render();
    return;
  }
  if (el.dataset.legField && el.dataset.legIdx !== undefined) {
    const leg = state.legs[Number(el.dataset.legIdx)];
    if (!leg) return;
    const f = el.dataset.legField;
    if (f === "side") leg.side = Number(el.value) as OptionSide;
    else if (f === "kind") {
      leg.kind = Number(el.value) as OptionKind;
      if (leg.kind === 0 || leg.kind === 1) leg.limitUsd = 0;
      else if (leg.kind === 2 || leg.kind === 4) leg.limitUsd = Math.round((leg.strikeUsd * 0.8) / 500) * 500;
      else if (leg.kind === 3 || leg.kind === 5) leg.limitUsd = Math.round((leg.strikeUsd * 1.2) / 500) * 500;
      else if (leg.kind === 6) leg.limitUsd = Math.max(leg.strikeUsd, Math.round((leg.strikeUsd * 1.15) / 500) * 500);
    } else if (f === "strikeUsd") leg.strikeUsd = Math.max(100, Number(el.value) || leg.strikeUsd);
    else if (f === "limitUsd") leg.limitUsd = Math.max(0, Number(el.value) || 0);
    else if (f === "expiry") leg.expiry = Number(el.value) || leg.expiry;
    else if (f === "collateralBtc") leg.collateralBtc = Math.max(0.0005, Math.min(10, Number(el.value) || leg.collateralBtc));
    state.activeQuote = null;
    render();
  }
});

render();
void loadInfoAndChain();
setInterval(() => {
  if (state.tab === "chain") void loadInfoAndChain();
}, 10_000);
