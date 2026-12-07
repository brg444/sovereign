import type { OptionPosition } from "../protocol/messages.ts";
import {
  fromAnnouncement,
  LAPSE_WATCH_S,
  nextStatus,
  RANK,
  shouldKeepBeforeForget,
  TERMINAL,
} from "./store.ts";
import type { ChainUpdate, Position, WatchRow } from "./types.ts";

export type ApplyResult =
  | { action: "drop" }
  | { action: "noop"; missCount: number }
  | { action: "update"; position: Position; changed: boolean; needsReboard: boolean; missCount: number };

const ANNOUNCEMENT_MAX_MISSES = 3;

/**
 * Pure position state transition shared by standalone Sovereign and wallet integrations.
 * Enforces:
 *   - 3-miss eviction for unbacked NIP-78 announcements (`checking` with no vault coin)
 *   - monotonic `RANK` ratchet (indexer lag never rewinds a position)
 *   - `lapsed` only reachable from `sending`
 *   - strict separation of `fillTxid` (immutable fill), `refundTxid` (intent cancel), and `vaultTxid` (current vault coin)
 */
export function applyUpdate(
  p: Position,
  u: ChainUpdate,
  nowSec = Math.floor(Date.now() / 1000),
  priorMisses = 0,
): ApplyResult {
  if (p.status === "checking" && !p.intentAddress && u.vault === "none") {
    const missCount = priorMisses + 1;
    if (missCount >= ANNOUNCEMENT_MAX_MISSES) return { action: "drop" };
    return { action: "noop", missCount };
  }

  const status = nextStatus(p, u, nowSec);
  if (RANK[status] < RANK[p.status]) {
    return { action: "noop", missCount: 0 };
  }
  if (status === "lapsed" && p.status !== "sending") {
    return { action: "noop", missCount: 0 };
  }

  const fillTxid = p.fillTxid || (u.phase === "filled" ? u.fillTxid : "");
  const refundTxid = p.refundTxid || (u.phase === "refunded" ? u.refundTxid : "");
  const vaultTxid = u.vaultTxid || p.vaultTxid;
  const fundingTxid = u.fundingTxid || p.fundingTxid;
  const settleTxid = u.settleTxid || p.settleTxid;
  const closeTxid = (u.closed && u.settleTxid) ? u.settleTxid : (p.closeTxid ?? "");
  const received = u.received || p.received;
  const fixCents = u.fixCents || p.fixCents;

  const changed =
    status !== p.status ||
    u.refundable !== p.refundable ||
    fundingTxid !== p.fundingTxid ||
    fillTxid !== p.fillTxid ||
    refundTxid !== p.refundTxid ||
    vaultTxid !== p.vaultTxid ||
    settleTxid !== p.settleTxid ||
    closeTxid !== (p.closeTxid ?? "") ||
    received !== p.received ||
    fixCents !== p.fixCents ||
    u.unrolled !== p.unrolled;

  const position: Position = changed
    ? {
        ...p,
        status,
        refundable: u.refundable,
        fundingTxid,
        fillTxid,
        refundTxid,
        vaultTxid,
        settleTxid,
        ...(closeTxid ? { closeTxid } : {}),
        received,
        fixCents,
        unrolled: u.unrolled,
      }
    : p;

  return {
    action: "update",
    position,
    changed,
    needsReboard: Boolean(u.unrolled),
    missCount: 0,
  };
}

/** Whether a position still needs active chain watching / polling. */
export function isWatched(p: Position, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (TERMINAL.includes(p.status) && !(p.refundable && p.intentAddress)) return false;
  if (p.status === "lapsed" && nowSec > p.deadline + LAPSE_WATCH_S) return false;
  return Boolean(p.vaultAddress && p.userPkScript);
}

/** Build a `WatchRow` from a stored position (supply `register` when watching intent events). */
export function watchRowFor(p: Position, register?: () => Promise<string>): WatchRow {
  return {
    side: p.side,
    intentAddress: p.intentAddress,
    vaultAddress: p.vaultAddress,
    userPkScript: p.userPkScript,
    writerPkScript: p.writerPkScript,
    holderPkScript: p.holderPkScript,
    fillTxid: p.fillTxid || undefined,
    collateral: BigInt(p.collateral),
    premium: BigInt(p.premium),
    ...(p.intentPremium ? { intentPremium: BigInt(p.intentPremium) } : {}),
    deadline: p.deadline,
    register: p.intentAddress ? register : undefined,
  };
}

/**
 * Merge a verified NIP-78 `OptionPosition` announcement into a list of positions
 * without overwriting immutable terms of a locally created position.
 */
export function recoverAnnouncement(
  positions: readonly Position[],
  announcement: OptionPosition,
  user: { address: string; pubkey: string; pkScript: string },
): { positions: Position[]; added: boolean; updated: boolean } {
  const idx = positions.findIndex(
    (p) => p.rfqId === announcement.rfq_id || (announcement.vault_address && p.vaultAddress === announcement.vault_address),
  );
  if (idx >= 0) {
    const existing = positions[idx]!;
    if (existing.vaultAddress && existing.vaultAddress !== announcement.vault_address) {
      return { positions: [...positions], added: false, updated: false };
    }
    const nextFill = existing.fillTxid || announcement.fill_txid;
    const nextVault = existing.vaultTxid || announcement.fill_txid;
    const nextClose = existing.closeTxid || announcement.closed_txid || "";
    const nextBatch = existing.batchId || announcement.batch_id || "";
    if (
      nextFill === existing.fillTxid &&
      nextVault === existing.vaultTxid &&
      nextClose === (existing.closeTxid ?? "") &&
      nextBatch === (existing.batchId ?? "")
    ) {
      return { positions: [...positions], added: false, updated: false };
    }
    const copy = [...positions];
    copy[idx] = {
      ...existing,
      fillTxid: nextFill,
      vaultTxid: nextVault,
      ...(nextClose ? { closeTxid: nextClose, settleTxid: existing.settleTxid || nextClose } : {}),
      ...(nextBatch ? { batchId: nextBatch } : {}),
    };
    return { positions: copy, added: false, updated: true };
  }
  const next = [...positions, fromAnnouncement(announcement, user)].sort((a, b) => b.expiry - a.expiry);
  return { positions: next, added: true, updated: true };
}

/** True when removing a row is safe (no unreturned, funded, or filled coins found on its intent). */
export function canForget(
  p: Pick<Position, "status">,
  latest: Pick<ChainUpdate, "phase" | "refundable" | "fundingTxid">,
): boolean {
  return !shouldKeepBeforeForget(p.status, latest);
}
