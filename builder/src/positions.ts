import { OPTION_KIND_LABELS, type ApiPositionRow } from "../../client/index.ts";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function fmtBtc(sats: string): string {
  return `₿${(Number(sats) / 1e8).toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0"}`;
}

export function renderPositionsView(input: {
  userAddress: string;
  positions: readonly ApiPositionRow[];
  loading: boolean;
  error: string;
  actionNote: string;
  nowS: number;
}): string {
  if (!input.userAddress.trim()) {
    return `<div class="panel"><p class="note">Paste your Arkade address in the top bar to load filled and closed positions.</p></div>`;
  }
  const rows = input.positions
    .map((p) => {
      const expStr = new Date(p.expiry * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const limitPart = Number(p.limit) > 0 ? ` / $${(Number(p.limit) / 100).toLocaleString("en-US")}` : "";
      const isClosed = p.status === "closed";
      const dueSettle = !isClosed && input.nowS >= p.expiry + 60;
      const dueRefund = !isClosed && input.nowS >= p.expiry + p.void_after;
      const canReboard = !isClosed && Boolean(p.vault_coin?.inRenewalWindow);
      const badge = isClosed
        ? `<span class="badge ok">Closed early</span>`
        : dueSettle
          ? `<span class="badge warn">Due settlement</span>`
          : `<span class="badge accent">Active</span>`;
      const renewalText = p.vault_coin?.expiresAt
        ? `VTXO expires in ${Math.max(0, Math.round((p.vault_coin.expiresAt - input.nowS) / 3600))}h${canReboard ? " (renewal window open)" : ""}`
        : isClosed && p.close_txid
          ? `Close tx: ${p.close_txid.slice(0, 12)}…`
          : "Vault coin refreshed on poll";

      return `
        <div class="pos-row">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>${p.side === 0 ? "SHORT" : "LONG"} ${esc(OPTION_KIND_LABELS[p.kind])}</strong>
              ${badge}
              <span class="badge mono">${esc(p.program_id)}</span>
              ${p.batch_id ? `<span class="badge mono">Batch ${esc(p.batch_id.slice(0, 8))}</span>` : ""}
            </div>
            <div class="note mono" style="margin-top:4px">
              Strike $${(Number(p.strike) / 100).toLocaleString("en-US")}${limitPart} · Collateral ${fmtBtc(p.collateral)} · Premium ${fmtBtc(p.premium)} · Exp ${expStr}
            </div>
            <div class="note" style="margin-top:2px">${esc(renewalText)}</div>
          </div>
          <div class="controls">
            ${canReboard ? `<button type="button" class="btn" data-pos-action="reboard" data-rfq-id="${esc(p.rfq_id)}">Reboard</button>` : ""}
            ${dueSettle ? `<button type="button" class="btn primary" data-pos-action="settle" data-rfq-id="${esc(p.rfq_id)}">Settle</button>` : ""}
            ${dueRefund ? `<button type="button" class="btn" data-pos-action="refund" data-rfq-id="${esc(p.rfq_id)}">Refund</button>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="panel">
      <div class="toolbar">
        <strong>Positions (${input.positions.length})</strong>
        <button type="button" class="btn" data-refresh-positions="1" ${input.loading ? "disabled" : ""}>${input.loading ? "Refreshing…" : "Refresh"}</button>
      </div>
      <p class="note" style="margin-top:0">
        Non-interactive VTXO batch renewal runs automatically via <code>executord</code>. Early cooperative close requires an in-process BIP-340 transaction signer via <code>@arkade-os/sovereign-client</code> (read-only here for pasted/external wallet-link sessions).
      </p>
      ${input.error ? `<p class="note err">${esc(input.error)}</p>` : ""}
      ${input.actionNote ? `<p class="note ok">${esc(input.actionNote)}</p>` : ""}
      <div class="pos-list">
        ${rows || `<p class="note">${input.loading ? "Loading positions…" : "No filled or closed positions found for this address."}</p>`}
      </div>
    </div>
  `;
}
