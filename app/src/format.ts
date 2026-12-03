const WHOLE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const SATS = 100_000_000n;

/** ₿0.1 · ₿0.00412375 · ₿1.5 */
export function btc(sats: bigint | number): string {
  const v = typeof sats === "bigint" ? sats : BigInt(Math.round(sats));
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / SATS;
  const frac = (a % SATS).toString().padStart(8, "0").replace(/0+$/, "");
  return `${neg ? "−" : ""}₿${whole}${frac ? `.${frac}` : ""}`;
}

/** ₿0.0041 to four significant figures, for figures read at a glance. */
export function btcShort(sats: bigint | number): string {
  const n = Number(sats) / 1e8;
  if (n === 0) return "₿0";
  const abs = Math.abs(n);
  const digits = abs >= 1 ? 4 : Math.min(8, Math.max(2, 3 - Math.floor(Math.log10(abs))));
  const text = abs.toFixed(digits).replace(/\.?0+$/, "");
  return `${n < 0 ? "−" : ""}₿${text}`;
}

/** $97,450 · −$1,200 */
export function usd(value: number): string {
  // Under $10 the cents matter: a ₿0.00000527 premium is $0.32, not $0.
  if (value !== 0 && Math.abs(value) < 10) return `${value < 0 ? "−" : ""}$${Math.abs(value).toFixed(2)}`;
  const rounded = Math.round(value);
  return `${rounded < 0 ? "−" : ""}$${WHOLE.format(Math.abs(rounded))}`;
}

/** +$1,200 · −$1,200 · $0 */
export function usdSigned(value: number): string {
  const rounded = Math.round(value);
  return rounded > 0 ? `+${usd(rounded)}` : usd(rounded);
}

/** A price held in USD cents, as whole dollars. */
export function price(cents: bigint | number): string {
  return usd(Number(cents) / 100);
}

/** USD value of sats at a price in cents. */
export function usdOf(sats: bigint | number, cents: bigint | number): number {
  return (Number(sats) / 1e8) * (Number(cents) / 100);
}

/** 4.12% */
export function pct(value: number, digits = 2): string {
  return `${value.toFixed(digits)}%`;
}

/** Fri 2 Jan 2027 */
export function day(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Fri 2 Jan 2027, 08:00 UTC */
export function dayTime(unix: number): string {
  const time = new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${day(unix)}, ${time} UTC`;
}

/** 0:42 · 23:59:12 */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${rem}` : `${m}:${rem}`;
}

export function shortAddress(address: string): string {
  return address.length > 16 ? `${address.slice(0, 8)}…${address.slice(-4)}` : address;
}

export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

/** 0.1 · 0.00412375: an amount as a person would type it. */
export function btcPlain(sats: bigint): string {
  return btc(sats).replace("₿", "");
}

/** Sats from an amount a person typed in Bitcoin, or null when it is not a number. */
export function parseBtc(text: string): bigint | null {
  const clean = text.trim().replace(",", ".");
  if (!/^\d*\.?\d{0,8}$/.test(clean) || clean === "" || clean === ".") return null;
  const [whole = "0", frac = ""] = clean.split(".");
  return BigInt(whole || "0") * SATS + BigInt(frac.padEnd(8, "0") || "0");
}

/** Fri 1 Jan, in the reader's own time zone. */
export function dayLocal(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
}

/** 16:00, in the reader's own time zone. */
export function timeLocal(unix: number): string {
  return new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** 0.04% · 1.3% · 18%: a single-term return percentage, read at a glance. */
export function termPct(value: number): string {
  if (value > 0 && value < 0.1) return `${value.toFixed(2)}%`;
  if (value < 10) return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(value)}%`;
}

/** 15.3% · 122%: a yearly yield, without decimals once it is past 100. */
export function aprText(value: number): string {
  return value >= 100 ? `${Math.round(value)}%` : `${value.toFixed(1)}%`;
}
