import {
  backupKeyMatches as clientBackupKeyMatches,
  oracleKeyMatches as clientOracleKeyMatches,
} from "../../client/rfq.ts";
import { refusalSentence } from "../../client/explain.ts";
import type { FirmQuote } from "../../client/types.ts";
import { CONFIG } from "./config.ts";
import { ACTIVE_PROFILE, DEFAULT_CLIENT } from "./fund.ts";

export { refusalSentence, type FirmQuote };

export function oracleKeyMatches(quoted: string, pinned: string | null = CONFIG.oraclePubkey): boolean {
  return clientOracleKeyMatches(quoted, pinned);
}

export function backupKeyMatches(
  quoted: string,
  deskPk: string,
  emulatorKey: Uint8Array,
  pinned: string | null = CONFIG.backupPubkey,
): boolean {
  return clientBackupKeyMatches(quoted, deskPk, emulatorKey, pinned, ACTIVE_PROFILE.isMainnet);
}

export const requestQuotes = DEFAULT_CLIENT.requestQuotes;
export const watchMyPositions = DEFAULT_CLIENT.watchMyPositions;
