import type { ChainExpirySlice, ChainQuoteSide, OptionChainSnapshot, OptionSide } from "../../client/index.ts";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function fmtDate(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

function fmtScaled(satsStr: string | null, sizeBtc: number, spotUsd: number): string {
  if (!satsStr) return "—";
  const btc = (Number(satsStr) / 1e8) * sizeBtc;
  const usd = btc * spotUsd;
  return `₿${btc.toFixed(4)} <span style="opacity:.7">($${usd >= 100 ? Math.round(usd).toLocaleString("en-US") : usd.toFixed(1)})</span>`;
}

function sideCell(
  q: ChainQuoteSide | null,
  side: OptionSide,
  sizeBtc: number,
  spotUsd: number,
): string {
  if (!q) return `<td class="mono" style="color:var(--muted)">—</td>`;
  const raw = side === 0 ? q.bidSats : q.askSats;
  if (!raw) return `<td class="mono" style="color:var(--muted)">—</td>`;
  const cls = side === 0 ? "bid" : "ask";
  const label = side === 0 ? "Sell" : "Buy";
  return `<td>
    <button type="button" class="chain-cell ${cls}"
      data-add-leg="1"
      data-kind="${q.kind}"
      data-side="${side}"
      data-strike="${q.strikeCents}"
      data-expiry="${q.expiry}"
      data-iv="${q.iv}"
      title="${label} ${esc(q.instrument)} (${sizeBtc} BTC)">
      ${fmtScaled(raw, sizeBtc, spotUsd)}
    </button>
  </td>`;
}

export function renderChainView(input: {
  chain: OptionChainSnapshot | null;
  selectedExpiry: number | null;
  sizeBtc: number;
  loading: boolean;
  error: string;
}): string {
  if (input.error) {
    return `<div class="panel"><p class="note err">${esc(input.error)}</p></div>`;
  }
  if (!input.chain) {
    return `<div class="panel"><p class="note">${input.loading ? "Loading 1-BTC normalized Bitcoin options chain…" : "No chain data available."}</p></div>`;
  }
  const expiries = input.chain.expiries;
  if (!expiries.length) {
    return `<div class="panel"><p class="note">No active expiries returned by the desk.</p></div>`;
  }
  const slice: ChainExpirySlice = expiries.find((e) => e.expiry === input.selectedExpiry) ?? expiries[0]!;
  const spotUsd = input.chain.spotUsd;
  const closestStrike = slice.rows.reduce(
    (best, row) => (Math.abs(row.strikeUsd - spotUsd) < Math.abs(best - spotUsd) ? row.strikeUsd : best),
    slice.rows[0]?.strikeUsd ?? spotUsd,
  );

  const expiryPills = expiries
    .map((e) => {
      const active = e.expiry === slice.expiry ? " active" : "";
      const iv = e.atmIv != null ? ` · ${(e.atmIv * 100).toFixed(0)}%` : "";
      return `<button type="button" class="preset-chip mono${active}" data-select-expiry="${e.expiry}">${fmtDate(e.expiry)} (${e.daysToExpiry.toFixed(0)}d${iv})</button>`;
    })
    .join("");

  const rowsHtml = slice.rows
    .map((r) => {
      const atm = r.strikeUsd === closestStrike ? " class=\"atm\"" : "";
      const c = r.call;
      const p = r.put;
      return `<tr${atm}>
        <td class="mono">${c ? c.greeks.delta.toFixed(2) : "—"}</td>
        <td class="mono">${c ? `${(c.iv * 100).toFixed(1)}%` : "—"}</td>
        ${sideCell(c, 0, input.sizeBtc, spotUsd)}
        ${sideCell(c, 1, input.sizeBtc, spotUsd)}
        <td class="strike-col mono">$${r.strikeUsd.toLocaleString("en-US")}</td>
        ${sideCell(p, 0, input.sizeBtc, spotUsd)}
        ${sideCell(p, 1, input.sizeBtc, spotUsd)}
        <td class="mono">${p ? `${(p.iv * 100).toFixed(1)}%` : "—"}</td>
        <td class="mono">${p ? p.greeks.delta.toFixed(2) : "—"}</td>
      </tr>`;
    })
    .join("");

  return `
    <div class="panel">
      <div class="toolbar">
        <div class="pill-row">${expiryPills}</div>
        <div class="controls">
          <span class="note">Normalized 1-BTC cache scaled to</span>
          <input type="number" class="input mono" style="width:86px" step="0.01" min="0.001" max="10"
            value="${input.sizeBtc}" data-chain-size="1" aria-label="Ticket size in Bitcoin" />
          <span class="note">BTC · Click green Bid (write) or red Ask (buy) to add leg</span>
        </div>
      </div>
      <div class="table-wrap">
        <table class="chain">
          <thead>
            <tr>
              <th colspan="4">Calls (Kind 0 · Upfront rate)</th>
              <th>Strike</th>
              <th colspan="4">Puts (Kind 1 · Inverse 50% floor)</th>
            </tr>
            <tr>
              <th>Δ</th>
              <th>IV</th>
              <th>Bid (Write)</th>
              <th>Ask (Buy)</th>
              <th>USD</th>
              <th>Bid (Write)</th>
              <th>Ask (Buy)</th>
              <th>IV</th>
              <th>Δ</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;
}
