import {
  FILL_GRACE_S,
  fromAnnouncement,
  fromQuote,
  LAPSE_WATCH_S,
  nextStatus,
  RANK,
  shouldKeepBeforeForget,
  TERMINAL,
} from "../../client/store.ts";
import type { Position, Status } from "../../client/types.ts";
import { ACTIVE_PROFILE } from "./fund.ts";

export {
  FILL_GRACE_S,
  fromAnnouncement,
  fromQuote,
  LAPSE_WATCH_S,
  nextStatus,
  RANK,
  shouldKeepBeforeForget,
  TERMINAL,
  type Position,
  type Status,
};

const KEY = `sovereign-positions${ACTIVE_PROFILE.isMainnet ? "-mainnet" : ""}-v1`;

export function loadPositions(): Position[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(rows)
      ? rows
          .filter((row) => row && typeof row.rfqId === "string")
          .map((row) => ({
            refundTxid: "",
            vaultTxid: row.fillTxid || "",
            ...row,
          }))
      : [];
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
