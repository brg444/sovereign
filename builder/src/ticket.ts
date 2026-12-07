import {
  aggregateGreeks,
  computeBatchCashflow,
  OPTION_KIND_LABELS,
  optionGreeks,
  paymentUri,
  type BatchFirmQuote,
  type BuilderFeeConfig,
  type FirmQuote,
  type OptionKind,
} from "../../client/index.ts";
import { computePayoffCurve, renderPayoffSvg, type PayoffUnit } from "./payoff-chart.ts";
import { availablePresets, type DraftLeg } from "./templates.ts";

const YEAR = 365 * 24 * 60 * 60;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function fmtBtc(sats: bigint): string {
  return `₿${(Number(sats) / 1e8).toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0"}`;
}

export type ActiveFirmQuote =
  | { kind: "single"; quote: FirmQuote; cancelDelegated: boolean; delegating: boolean }
  | { kind: "batch"; quote: BatchFirmQuote; cancelDelegated: boolean; delegating: boolean };

export function parseBuilderQuery(search: string): BuilderFeeConfig | null {
  const raw = new URLSearchParams(search).get("builder")?.trim() ?? "";
  if (!raw) return null;
  const [bpsStr, pkScript] = raw.split(":");
  if (!bpsStr || !pkScript || !/^[1-9][0-9]{0,3}$/.test(bpsStr)) return null;
  const feeBps = Number(bpsStr);
  const cleanScript = pkScript.trim().toLowerCase();
  if (feeBps < 1 || feeBps > 1000 || !/^5120[0-9a-f]{64}$/.test(cleanScript)) return null;
  return { feeBps, pkScript: cleanScript };
}

export function renderTicketView(input: {
  legs: readonly DraftLeg[];
  allowedKinds: readonly OptionKind[];
  expiries: readonly number[];
  spotUsd: number;
  nowS: number;
  unit: PayoffUnit;
  userAddress: string;
  builder: BuilderFeeConfig | null;
  quoting: boolean;
  quoteError: string;
  activeQuote: ActiveFirmQuote | null;
}): string {
  const presets = availablePresets(input.allowedKinds);
  const presetHtml = presets
    .map((p) => `<button type="button" class="preset-chip" data-preset="${p.id}" title="${esc(p.summary)}">${esc(p.label)}</button>`)
    .join("");

  const legsHtml = input.legs
    .map((leg, i) => {
      const needsLimit = leg.kind === 2 || leg.kind === 3 || leg.kind === 4 || leg.kind === 5 || leg.kind === 6;
      const limitLabel = leg.kind === 2 || leg.kind === 4 ? "Protection Limit ($)" : leg.kind === 6 ? "Call Strike ($)" : "Cap ($)";
      const kindOpts = input.allowedKinds
        .map((k) => `<option value="${k}"${k === leg.kind ? " selected" : ""}>${k}: ${esc(OPTION_KIND_LABELS[k])}</option>`)
        .join("");
      const expOpts = (input.expiries.length ? input.expiries : [leg.expiry])
        .map((e) => {
          const d = new Date(e * 1000).toISOString().slice(0, 10);
          return `<option value="${e}"${e === leg.expiry ? " selected" : ""}>${d}</option>`;
        })
        .join("");
      return `
        <div class="leg-card" data-leg-idx="${i}">
          <div class="field">
            <label>Direction</label>
            <select class="select" data-leg-field="side" data-leg-idx="${i}">
              <option value="0"${leg.side === 0 ? " selected" : ""}>Write (Short)</option>
              <option value="1"${leg.side === 1 ? " selected" : ""}>Buy (Long)</option>
            </select>
          </div>
          <div class="field">
            <label>Payoff Kind</label>
            <select class="select" data-leg-field="kind" data-leg-idx="${i}">${kindOpts}</select>
          </div>
          <div class="field">
            <label>${leg.kind === 6 ? "Put Strike ($)" : "Strike ($)"}</label>
            <input type="number" class="input mono" step="500" min="100" value="${leg.strikeUsd}" data-leg-field="strikeUsd" data-leg-idx="${i}" />
          </div>
          ${needsLimit
            ? `<div class="field">
                <label>${limitLabel}</label>
                <input type="number" class="input mono" step="500" min="100" value="${leg.limitUsd}" data-leg-field="limitUsd" data-leg-idx="${i}" />
              </div>`
            : ""}
          <div class="field">
            <label>Expiry (UTC)</label>
            <select class="select mono" data-leg-field="expiry" data-leg-idx="${i}">${expOpts}</select>
          </div>
          <div class="field">
            <label>Collateral (BTC)</label>
            <input type="number" class="input mono" step="0.01" min="0.0005" max="10" value="${leg.collateralBtc}" data-leg-field="collateralBtc" data-leg-idx="${i}" />
          </div>
          <div class="field" style="align-items:flex-end">
            <button type="button" class="btn" data-remove-leg="${i}" title="Remove leg">×</button>
          </div>
        </div>
      `;
    })
    .join("");

  const legGreeks = input.legs.map((leg) => ({
    side: leg.side,
    greeks: optionGreeks({
      kind: leg.kind,
      side: leg.side,
      collateral: BigInt(Math.max(1, Math.round(leg.collateralBtc * 1e8))),
      spotCents: input.spotUsd * 100,
      strikeCents: leg.strikeUsd * 100,
      limitCents: leg.limitUsd * 100,
      years: Math.max(leg.expiry - input.nowS, 1) / YEAR,
      vol: leg.iv > 0 ? leg.iv : 0.6,
    }),
  }));
  const net = aggregateGreeks(legGreeks);

  const summary = computePayoffCurve({
    legs: input.legs,
    spotUsd: input.spotUsd,
    nowS: input.nowS,
    unit: input.unit,
  });

  // Indicative netted cashflow preview for 2–4 legs.
  let netNote = "";
  if (input.legs.length >= 2 && input.legs.every((l) => l.premiumSats > 330n)) {
    const cf = computeBatchCashflow(
      input.legs.map((l) => ({
        side: l.side,
        collateral: BigInt(Math.round(l.collateralBtc * 1e8)),
        premium: l.premiumSats,
      })),
      input.builder?.feeBps ?? 0,
    );
    if (cf.ok) {
      netNote = `Atomic ${input.legs.length}-leg batch · Est. deposit ${fmtBtc(cf.flow.userDeposit)}` +
        (cf.flow.userPayout > 0n ? ` · Est. upfront payout ${fmtBtc(cf.flow.userPayout)}` : "") +
        (cf.flow.builderFee > 0n ? ` · Builder fee ${fmtBtc(cf.flow.builderFee)}` : "") +
        (cf.flow.dustSnapped ? " · Zero-cost collar dust snapped" : "");
    }
  } else if (input.legs.length === 1 && input.legs[0]!.premiumSats > 0n) {
    const l = input.legs[0]!;
    const col = BigInt(Math.round(l.collateralBtc * 1e8));
    const rate = col > 0n ? (Number(l.premiumSats) / Number(col)) * 100 : 0;
    netNote = `Single-leg RFQ · Indicative upfront rate ${rate.toFixed(2)}% (${fmtBtc(l.premiumSats)})`;
  }

  let quoteBox = "";
  if (input.activeQuote) {
    const aq = input.activeQuote;
    const remS = Math.max(0, aq.quote.validUntil - input.nowS);
    if (aq.kind === "single") {
      const q = aq.quote;
      const send = BigInt(q.sendSats);
      const uri = paymentUri(q.intentAddress, send);
      const feeLine = q.builder
        ? `<div class="note">Builder fee (${(q.builder.feeBps / 100).toFixed(2)}%): <span class="mono">${fmtBtc(BigInt(q.builder.feeSats))}</span> · Vault premium: <span class="mono">${fmtBtc(BigInt(q.premium))}</span></div>`
        : "";
      quoteBox = `
        <div class="quote-box">
          <div class="toolbar" style="margin:0">
            <strong>Verified Firm Quote (${esc(q.programId ?? "V2")})</strong>
            <span class="badge accent mono">Valid ${remS}s</span>
          </div>
          <div class="note">Send <strong class="mono">${fmtBtc(send)}</strong> to locally derived intent contract.</div>
          ${feeLine}
          ${aq.delegating
            ? `<div class="note">Registering executor auto-cancel &amp; renewal delegations…</div>`
            : `<div class="note ${aq.cancelDelegated ? "ok" : ""}">${aq.cancelDelegated ? "✓ Auto-cancel delegation active." : "Auto-cancel delegation unavailable — you can still permissionlessly cancel after deadline."}</div>
               <div class="uri-box mono">${esc(uri)}</div>
               <div class="controls">
                 <button type="button" class="btn primary" data-copy-uri="${esc(uri)}">Copy Arkade payment URI</button>
                 <button type="button" class="btn" data-copy-uri="${esc(q.intentAddress)}">Copy address</button>
               </div>`}
        </div>
      `;
    } else {
      const q = aq.quote;
      const send = BigInt(q.userDeposit);
      const payout = BigInt(q.userPayout);
      const uri = paymentUri(q.batchIntentAddress, send);
      const feeLine = q.builder
        ? `<div class="note">Builder fee (${(q.builder.feeBps / 100).toFixed(2)}%): <span class="mono">${fmtBtc(BigInt(q.builder.feeSats))}</span></div>`
        : "";
      const legsSummary = q.legs
        .map((l, i) => `<div class="note mono">Leg ${i + 1}: ${l.side === 0 ? "WRITE" : "BUY"} k${l.kind} $${Number(l.strike) / 100}${Number(l.limit) ? ` / $${Number(l.limit) / 100}` : ""} · prem ${fmtBtc(BigInt(l.premium))} · ${esc(l.programId ?? "V2")}</div>`)
        .join("");
      quoteBox = `
        <div class="quote-box">
          <div class="toolbar" style="margin:0">
            <strong>Verified Atomic Batch Quote (${q.legs.length} legs)</strong>
            <span class="badge accent mono">Valid ${remS}s</span>
          </div>
          <div class="note">Deposit <strong class="mono">${fmtBtc(send)}</strong>${payout > 0n ? ` · Receive <strong class="mono">${fmtBtc(payout)}</strong> upfront` : ""}${q.dustSnapped ? " · Collar sub-dust netted" : ""}</div>
          ${feeLine}
          ${legsSummary}
          ${aq.delegating
            ? `<div class="note">Awaiting executor auto-cancel delegation before exposing funding URI…</div>`
            : !aq.cancelDelegated
              ? `<div class="note err">Executor auto-cancel delegation could not be confirmed. Wait or confirm manual cancel readiness before funding.</div>
                 <button type="button" class="btn" data-reveal-batch-uri="1">Reveal funding URI anyway</button>`
              : `<div class="note ok">✓ Batch auto-cancel delegation confirmed with executor.</div>
                 <div class="uri-box mono">${esc(uri)}</div>
                 <div class="controls">
                   <button type="button" class="btn primary" data-copy-uri="${esc(uri)}">Copy Arkade payment URI</button>
                   <button type="button" class="btn" data-copy-uri="${esc(q.batchIntentAddress)}">Copy address</button>
                 </div>`}
        </div>
      `;
    }
  }

  return `
    <div class="panel">
      <div class="toolbar">
        <div class="pill-row">${presetHtml}</div>
        <div class="controls">
          <button type="button" class="btn" data-add-blank-leg="1" ${input.legs.length >= 4 ? "disabled" : ""}>+ Add leg (${input.legs.length}/4)</button>
          <button type="button" class="btn" data-clear-legs="1" ${input.legs.length === 0 ? "disabled" : ""}>Clear</button>
        </div>
      </div>
      <div class="ticket-grid">
        <div>
          ${legsHtml || `<p class="note">Pick a preset above or select a quote from the Chain tab (1–4 legs).</p>`}
          ${netNote ? `<p class="note mono">${esc(netNote)}</p>` : ""}
          ${input.builder
            ? `<p class="note">Active builder code: <span class="mono">${(input.builder.feeBps / 100).toFixed(2)}%</span> → <span class="mono">${esc(input.builder.pkScript.slice(0, 14))}…</span></p>`
            : ""}
          <div class="controls" style="margin-top:10px">
            <button type="button" class="btn primary" data-request-rfq="1" ${input.quoting || input.legs.length === 0 || !input.userAddress.trim() ? "disabled" : ""}>
              ${input.quoting ? "Requesting firm RFQ…" : input.legs.length >= 2 ? `Request Atomic ${input.legs.length}-Leg RFQ` : "Request Firm RFQ"}
            </button>
            ${!input.userAddress.trim() ? `<span class="note">Enter your Arkade receive address in the top bar first.</span>` : ""}
          </div>
          ${input.quoteError ? `<p class="note err" style="margin-top:8px">${esc(input.quoteError)}</p>` : ""}
          ${quoteBox}
          <div class="greeks-bar">
            <div class="stat"><div class="k">Net Δ (BTC)</div><div class="v mono">${net.delta >= 0 ? "+" : ""}${net.delta.toFixed(3)}</div></div>
            <div class="stat"><div class="k">Net Γ (/$)</div><div class="v mono">${net.gamma.toExponential(2)}</div></div>
            <div class="stat"><div class="k">Net Θ ($/day)</div><div class="v mono">${net.thetaUsdPerDay >= 0 ? "+" : ""}$${net.thetaUsdPerDay.toFixed(1)}</div></div>
            <div class="stat"><div class="k">Net ν ($/1% IV)</div><div class="v mono">${net.vegaUsdPerIvPt >= 0 ? "+" : ""}$${net.vegaUsdPerIvPt.toFixed(1)}</div></div>
          </div>
        </div>
        <div class="chart-box">
          <div class="toolbar" style="margin:0 0 6px">
            <strong style="font-size:12px">Payoff &amp; P&amp;L</strong>
            <div class="tabs">
              <button type="button" class="tab-btn${input.unit === "usd" ? " active" : ""}" data-unit="usd">USD</button>
              <button type="button" class="tab-btn${input.unit === "btc" ? " active" : ""}" data-unit="btc">BTC</button>
            </div>
          </div>
          ${renderPayoffSvg(summary, input.spotUsd)}
        </div>
      </div>
    </div>
  `;
}
