import type { OptionPosition } from "../../protocol/messages.ts";
import { ACTIVE_PROFILE } from "./fund.ts";
import type { FirmQuote } from "./rfq.ts";
import type { ChainUpdate } from "./watch.ts";

/**
 * Where a position stands, in the client's words:
 *   sending   the price is fixed and the page waits for the wallet's deposit
 *   deposited the deposit arrived and the desk is filling it
 *   missed    the desk did not fill in time; the deposit can be taken back
 *   lapsed    the price lapsed before anything was sent
 *   returned  the deposit went back to the wallet
 *   active    the vault holds the terms until the fixing
 *   fixing    the date has passed and the vault waits for its settlement
 *   settled   the vault paid out on the oracle's fixing
 *   refunded  no fixing came within the void window and the vault refunded both sides
 *   checking  announced by the desk, not yet seen on Arkade
 */
export type Status = "sending" | "deposited" | "missed" | "lapsed" | "returned" | "active" | "fixing" | "settled" | "refunded" | "checking";

export type Position = FirmQuote & {
  status: Status;
  refundable: boolean;
  createdAt: number;
  /** Bitcoin price when the terms were set, in cents. */
  spotCents: string;
  fundingTxid: string;
  fillTxid: string;
  settleTxid: string;
  walletTxid: string;
  /** Sats the settlement or refund paid the client. */
  received: string;
  fixCents: string;
  unrolled: boolean;
  uri: string;
  /** The client's Bitcoin the terms were set on. Absent for positions recovered from an announcement. */
  notional?: string;
};

const KEY = `sovereign-positions${ACTIVE_PROFILE.isMainnet ? "-mainnet" : ""}-v1`;

export function loadPositions(): Position[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(rows) ? rows.filter((row) => row && typeof row.rfqId === "string") : [];
  } catch {
    return [];
  }
}

export function savePositions(rows: Position[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(rows));
  } catch {
    // Positions come back from the chain and the desk's announcements.
  }
}

export function fromQuote(quote: FirmQuote, spotCents: number, uri: string, notional: bigint): Position {
  return {
    ...quote,
    notional: notional.toString(),
    status: "sending",
    refundable: false,
    createdAt: Math.floor(Date.now() / 1000),
    spotCents: String(Math.round(spotCents)),
    fundingTxid: "",
    fillTxid: "",
    settleTxid: "",
    walletTxid: "",
    received: "",
    fixCents: "",
    unrolled: false,
    uri,
  };
}

/** A filled vault the desk announced, for a wallet that opened it elsewhere. */
export function fromAnnouncement(a: OptionPosition, user: { address: string; pubkey: string; pkScript: string }): Position {
  return {
    rfqId: a.rfq_id,
    desk: "",
    deskPubkey: a.side === 0 ? a.holder_pubkey : a.writer_pubkey,
    validUntil: 0,
    side: a.side,
    kind: a.kind,
    strike: a.strike,
    limit: a.limit,
    collateral: a.collateral,
    premium: a.premium,
    expiry: a.expiry,
    deadline: 0,
    exit: a.exit,
    voidAfter: a.void_after,
    fallbackDelay: a.fallback_delay,
    finalExitDelay: a.final_exit_delay,
    writerPubkey: a.writer_pubkey,
    writerPkScript: a.writer_pk_script,
    holderPubkey: a.holder_pubkey,
    holderPkScript: a.holder_pk_script,
    oraclePubkey: a.oracle_pubkey,
    backupPubkey: a.backup_pubkey,
    programId: a.program_id,
    intentAddress: "",
    vaultAddress: a.vault_address,
    userAddress: user.address,
    userPubkey: user.pubkey,
    userPkScript: user.pkScript,
    sendSats: a.side === 0 ? a.collateral : a.premium,
    status: "checking",
    refundable: false,
    createdAt: 0,
    spotCents: "",
    fundingTxid: "",
    fillTxid: a.fill_txid,
    settleTxid: "",
    walletTxid: "",
    received: "",
    fixCents: "",
    unrolled: false,
    uri: "",
  };
}

export const TERMINAL: Status[] = ["returned", "settled", "refunded"];
export const RANK: Record<Status, number> = {
  checking: 0,
  sending: 0,
  deposited: 1,
  lapsed: 1,
  missed: 2,
  returned: 3,
  active: 4,
  fixing: 5,
  settled: 6,
  refunded: 6,
};
/** A lapsed price is still watched this long, in case a slow deposit lands after all. */
export const LAPSE_WATCH_S = 86_400;
/** A fill sent just before the deadline can take a few seconds to reach the indexer. */
export const FILL_GRACE_S = 45;

function awaitingDeposit(p: Pick<Position, "deadline" | "walletTxid">, t: number): boolean {
  return t < p.deadline + FILL_GRACE_S || (Boolean(p.walletTxid) && t < p.deadline + LAPSE_WATCH_S);
}

/** Map a chain read onto the client's position status. */
export function nextStatus(
  p: Pick<Position, "deadline" | "expiry" | "walletTxid">,
  u: Pick<ChainUpdate, "phase" | "refundable" | "fundingTxid" | "vault" | "fixCents">,
  t: number,
): Status {
  switch (u.phase) {
    case "open":
      return awaitingDeposit(p, t) ? "sending" : "lapsed";
    case "funded":
      return "deposited";
    case "expired":
      if (u.fundingTxid && t < p.deadline + FILL_GRACE_S) return "deposited";
      return u.refundable ? "missed" : awaitingDeposit(p, t) ? "sending" : "lapsed";
    case "refunded":
      return "returned";
    case "filled":
      if (u.vault === "spent") return u.fixCents ? "settled" : "refunded";
      if (u.vault === "none") return "checking";
      return t < p.expiry ? "active" : "fixing";
  }
}

/** Keep a row instead of deleting it when a final chain read shows an unreturned or newly arrived deposit. */
export function shouldKeepBeforeForget(
  status: Status,
  latest: Pick<ChainUpdate, "phase" | "refundable" | "fundingTxid">,
): boolean {
  if (latest.refundable || latest.phase === "funded" || latest.phase === "filled") return true;
  if (latest.phase === "refunded") return status !== "returned";
  return Boolean(latest.fundingTxid);
}
