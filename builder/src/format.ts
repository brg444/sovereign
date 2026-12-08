export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

export function fmtBtc(sats: bigint | string): string {
  return `₿${(Number(sats) / 1e8).toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0"}`;
}
