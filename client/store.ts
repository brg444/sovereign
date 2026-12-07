import type { OptionPosition } from "../protocol/messages.ts";
import type { ChainUpdate, FirmQuote, Position, Status } from "./types.ts";

export function fromQuote(
  quote: FirmQuote,
  spotCents: number,
  uri: string,
  notional: bigint,
  nowSec = Math.floor(Date.now() / 1000),
): Position {
  return {
    ...quote,
    notional: notional.toString(),
    status: "sending",
    refundable: false,
    createdAt: nowSec,
    spotCents: String(Math.round(spotCents)),
    fundingTxid: "",
    fillTxid: "",
    refundTxid: "",
    vaultTxid: "",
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
    userPubkey: a.side === 0 ? a.writer_pubkey : a.holder_pubkey,
    userPkScript: a.side === 0 ? a.writer_pk_script : a.holder_pk_script,
    sendSats: a.side === 0 ? a.collateral : a.premium,
    status: "checking",
    refundable: false,
    createdAt: 0,
    spotCents: "",
    fundingTxid: "",
    fillTxid: a.fill_txid,
    refundTxid: "",
    vaultTxid: a.fill_txid,
    settleTxid: a.closed_txid ?? "",
    ...(a.closed_txid ? { closeTxid: a.closed_txid } : {}),
    ...(a.batch_id ? { batchId: a.batch_id } : {}),
    walletTxid: "",
    received: "",
    fixCents: "",
    unrolled: false,
    uri: "",
  };
}

export const TERMINAL: Status[] = ["returned", "settled", "refunded", "closed"];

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
  closed: 6,
};

/** A lapsed price is still watched this long, in case a slow deposit lands after all. */
export const LAPSE_WATCH_S = 86_400;
/** A fill sent just before the deadline can take a few seconds to reach the indexer. */
export const FILL_GRACE_S = 45;

function awaitingDeposit(p: Pick<Position, "deadline" | "walletTxid" | "sendAttemptedAt">, t: number): boolean {
  const sent = Boolean(p.walletTxid || p.sendAttemptedAt);
  return t < p.deadline + FILL_GRACE_S || (sent && t < p.deadline + LAPSE_WATCH_S);
}

/** Map a chain read onto the client's position status. */
export function nextStatus(
  p: Pick<Position, "deadline" | "expiry" | "walletTxid" | "sendAttemptedAt">,
  u: Pick<ChainUpdate, "phase" | "refundable" | "fundingTxid" | "vault" | "fixCents" | "closed">,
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
      if (u.vault === "spent") {
        if (u.closed) return "closed";
        return u.fixCents ? "settled" : "refunded";
      }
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
