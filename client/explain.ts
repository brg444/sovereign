import type { SovereignErrorCode, SovereignRefusalCode } from "./types.ts";

const REFUSAL_CODES: Record<string, SovereignRefusalCode> = {
  collateral: "collateral",
  expiry: "expiry",
  kind: "kind",
  side: "side",
  limit: "limit",
  premium: "premium",
  unquotable: "unquotable",
  "spot unavailable": "spot_unavailable",
  "deribit unavailable": "deribit_unavailable",
  oracle: "oracle",
  "oracle mismatch": "oracle_mismatch",
  draining: "draining",
  "rate limit": "rate_limit",
  "float short": "float_short",
  exposure: "exposure",
  "user script": "user_script",
  "desk script": "desk_script",
  "backup key": "backup_key",
  register: "register",
  expired: "expired",
  "too many open quotes": "too_many_open_quotes",
  "desk busy": "desk_busy",
  "oracle stale": "oracle_stale",
  "price basis": "price_basis",
  "rfq_id used": "rfq_id_used",
  "invalid request": "invalid_request",
  "unsupported program": "unsupported_program",
  "builder fee": "builder_fee",
  "builder script": "builder_script",
  "close cutoff": "close_cutoff",
  "dust payout": "dust_payout",
  unauthorized: "unauthorized",
  outside_renewal_window: "outside_renewal_window",
  "duplicate leg": "duplicate_leg",
  "price moved": "price_moved",
  "vault moved": "vault_moved",
  "already closed": "already_closed",
  "close_id used": "close_id_used",
  no_answer: "no_answer",
};

const REFUSAL_SENTENCES: Record<SovereignRefusalCode, string> = {
  collateral: "the amount is outside what it quotes",
  expiry: "it does not quote that date",
  kind: "it does not quote this product today",
  side: "it does not quote this side today",
  limit: "the Protection Limit is outside what it quotes",
  premium: "the price came out too small to quote",
  unquotable: "it could not price these terms",
  spot_unavailable: "its Bitcoin price feed is down",
  deribit_unavailable: "its volatility feed is down",
  oracle: "its oracle is unavailable",
  oracle_mismatch: "its oracle key changed",
  draining: "it is not taking new positions",
  rate_limit: "too many requests came from this page",
  float_short: "it has no Bitcoin free to lock for these terms right now",
  exposure: "it is at its limit for this strike",
  user_script: "your wallet address did not match its derivation",
  desk_script: "its own address did not match",
  backup_key: "its backup key is misconfigured",
  register: "it could not register the contract",
  expired: "the request lapsed before it could quote",
  too_many_open_quotes: "this wallet has too many prices open; let one lapse first",
  desk_busy: "it is busy; try again in a moment",
  oracle_stale: "the oracle’s price is out of date",
  price_basis: "the oracle and the exchanges disagree on the price",
  rfq_id_used: "that quote request was already used; ask again for a fresh price",
  invalid_request: "those quote terms are not valid",
  unsupported_program: "this client and desk do not share a contract version for that product",
  builder_fee: "the builder fee is outside the desk’s allowed range or below dust",
  builder_script: "the builder payout script is not valid",
  close_cutoff: "it is within 15 minutes of expiry; wait for automatic fixing settlement",
  dust_payout: "the early-close payout is at or below dust (330 sats)",
  unauthorized: "your signature did not match the position owner key",
  outside_renewal_window: "this vault is not inside its renewal window yet",
  duplicate_leg: "two legs in the batch resolve to the same vault",
  price_moved: "the Bitcoin price moved before execution; request a fresh quote",
  vault_moved: "the vault coin was renewed or spent; refresh and try again",
  already_closed: "this position was already closed",
  close_id_used: "that close quote was already used; request a fresh quote",
  no_answer: "the desk did not answer",
  unknown: "it could not quote these terms",
};

export function normalizeRefusalCode(reason: string): SovereignRefusalCode {
  return REFUSAL_CODES[reason.trim().toLowerCase()] ?? "unknown";
}

export function refusalSentence(reason: string): string {
  const code = normalizeRefusalCode(reason);
  if (code === "no_answer") return "The desk did not answer. Try again in a moment.";
  const said = code === "unknown" ? reason : REFUSAL_SENTENCES[code];
  return `The desk declined: ${said}.`;
}

/** Classify raw Arkade/emulator/network errors into machine-readable codes for localized UIs. */
export function classifyError(action: string, err: unknown): SovereignErrorCode {
  const message = err instanceof Error ? err.message : String(err);
  const has = (...parts: string[]) => parts.some((part) => message.includes(part));
  if (has("No coin on this address")) return "no_coin";
  if (has("signature verification failed")) return "invalid_signature";
  if (has("ALREADY_SPENT", "already spent", "double spend")) return "already_spent";
  if (has("VTXO_ALREADY_UNROLLED")) return "unrolled";
  if (has("failed to execute arkade script")) {
    if (action === "settle") return "script_refused_settle";
    if (action === "refund") return "script_refused_refund";
    if (action === "cancel") return "script_refused_cancel";
    if (action === "reboard") return "script_refused_reboard";
    return "script_refused";
  }
  if (has("Failed to fetch", "fetch failed", "ECONNREFUSED", "NetworkError")) return "network";
  return "unknown";
}

/** Maps raw Arkade/emulator/network errors into short English user-facing sentences. */
export function explainError(action: string, err: unknown): string {
  const code = classifyError(action, err);
  switch (code) {
    case "no_coin":
      return "Nothing has arrived at this address yet.";
    case "invalid_signature":
      return "This key is not allowed to do that.";
    case "already_spent":
      return "That coin was already used by another transaction. Refreshing.";
    case "unrolled":
      return "This vault was unrolled on Bitcoin. Attempting to bring it back offchain.";
    case "script_refused_settle":
      return "This position cannot settle at that fixing yet.";
    case "script_refused_refund":
      return "Too early to void this vault. Try again after the void window.";
    case "script_refused_cancel":
      return "The deadline hasn’t passed yet. Try again in a moment.";
    case "script_refused_reboard":
      return "Couldn’t reboard this vault right now.";
    case "script_refused":
      return "The contract refused this transaction.";
    case "network":
      return "Cannot reach the server. Check your connection and try again.";
    case "unknown": {
      const message = err instanceof Error ? err.message : String(err);
      return message ? `${message.charAt(0).toUpperCase()}${message.slice(1)}` : "Something went wrong. Try again.";
    }
  }
}
