import type { OptionKind, OptionSide } from "../protocol/constants.ts";
import type { IntentPhase } from "../protocol/intent-state.ts";
import type { NetworkProfile } from "../protocol/network.ts";

export type SovereignDeskConfig = {
  name: string;
  pubkey: string;
};

export type SovereignClientConfig = {
  network: string;
  desks: SovereignDeskConfig[];
  oraclePubkey: string | null;
  backupPubkey?: string | null;
  relays?: string[];
  arkUrl?: string;
  emulatorUrl?: string;
  executorUrl?: string;
  oracleFixingUrl?: string;
  /** Default "indexeddb" (standalone web app); pass "memory" inside arkade-wallet to avoid ServiceWorker IndexedDB contention. */
  storageMode?: "indexeddb" | "memory";
};

export type ResolvedSovereignConfig = {
  profile: NetworkProfile;
  desks: SovereignDeskConfig[];
  oraclePubkey: string | null;
  backupPubkey: string | null;
  relays: string[];
  arkUrl: string;
  emulatorUrl: string;
  executorUrl: string;
  oracleFixingUrl: string;
  storageMode: "indexeddb" | "memory";
};

export type FundRequest = {
  side: OptionSide;
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  premium: bigint;
  expiry: bigint;
  deadline: bigint;
  userAddress: string;
  userPubkey?: string;
  deskPkHex: string;
  oraclePkHex: string;
  backupPkHex?: string;
  voidAfter?: bigint;
  fallbackDelay?: bigint;
  finalExitDelay?: bigint;
  exit?: bigint;
  programId?: string;
};

export type ExecutorRenewalTemplate = {
  exitDelay: number;
  renewalWindow: number;
  maxFee: number;
  cosignerPubKey: Uint8Array;
  serverPubKey: Uint8Array;
  emulatorPubKey: Uint8Array;
};

export type SignerScriptOptions = {
  delegateKeys?: readonly Uint8Array[];
  executorTemplates?: readonly ExecutorRenewalTemplate[];
  exitDelays?: readonly bigint[];
};

export type SignerBindingKind = "default" | "delegate" | "executor" | "wallet" | "pasted" | "invalid";

export type SignerBinding = {
  kind: SignerBindingKind;
  signerKey?: Uint8Array;
  payoutKey: Uint8Array;
};

export type UserBinding = {
  pubkey: string;
  pkScript: string;
  address: string;
  network: string;
  signerKey?: Uint8Array;
  payoutKey: Uint8Array;
  bindingKind?: SignerBindingKind;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
};

export type StoredTerms = {
  side: OptionSide;
  kind: OptionKind;
  strike: string;
  limit: string;
  collateral: string;
  premium: string;
  expiry: number;
  deadline: number;
  exit: number;
  voidAfter: number;
  fallbackDelay: number;
  finalExitDelay: number;
  writerPubkey: string;
  writerPkScript: string;
  holderPubkey: string;
  holderPkScript: string;
  oraclePubkey: string;
  backupPubkey: string;
  programId?: string;
};

/** A firm quote that passed every check, ready to fund. */
export type FirmQuote = StoredTerms & {
  rfqId: string;
  desk: string;
  deskPubkey: string;
  validUntil: number;
  intentAddress: string;
  vaultAddress: string;
  userAddress: string;
  userPubkey: string;
  userPkScript: string;
  /** True when the wallet sent an unusable pubkey and the quote fell back to `vtxoTaprootKey`. */
  keyUnverified?: boolean;
  /** Sats the client sends to the intent address. */
  sendSats: string;
};

export type Status =
  | "sending"
  | "deposited"
  | "missed"
  | "lapsed"
  | "returned"
  | "active"
  | "fixing"
  | "settled"
  | "refunded"
  | "checking";

export type PositionDelegations = {
  cancel: boolean;
  reboard: boolean;
};

export type Position = FirmQuote & {
  status: Status;
  refundable: boolean;
  createdAt: number;
  /** Bitcoin price when the terms were set, in cents. */
  spotCents: string;
  /** Set synchronously before an integrated wallet broadcasts funds so UI knows a transfer was attempted. */
  sendAttemptedAt?: number;
  fundingTxid: string;
  /** Immutable txid that spent the OptionIntent into the OptionVault (never overwritten by cancel-refunds or vault renewals). */
  fillTxid: string;
  /** Txid that returned an unfilled OptionIntent deposit to the user (`phase === "refunded"`). */
  refundTxid: string;
  /** Current live/spent OptionVault coin txid (may change across round renewals / reboards). */
  vaultTxid: string;
  settleTxid: string;
  walletTxid: string;
  /** Sats the settlement or refund paid the client. */
  received: string;
  fixCents: string;
  unrolled: boolean;
  delegations?: PositionDelegations;
  uri: string;
  /** The client's Bitcoin the terms were set on. Absent for positions recovered from an announcement. */
  notional?: string;
};

export type WatchRow = {
  side: OptionSide;
  /** The OptionIntent the client funds. Empty for a position recovered from the desk's announcement. */
  intentAddress: string;
  vaultAddress: string;
  userPkScript: string;
  writerPkScript?: string;
  holderPkScript?: string;
  /** Known fill txid for recovered announcements (used to backfill fundingTxid from input 0 when available). */
  fillTxid?: string;
  collateral: bigint;
  premium: bigint;
  deadline: number;
  /** Register the intent with the contract manager. Returns its pkScript. */
  register?: () => Promise<string>;
};

export type ChainUpdate = {
  phase: IntentPhase;
  refundable: boolean;
  fundingTxid: string;
  /** Txid that spent the intent: fill when `phase === "filled"`, cancel-refund when `phase === "refunded"`. */
  closeTxid: string;
  /** Immutable intent-fill txid (non-empty only when `phase === "filled"`). */
  fillTxid: string;
  /** Intent cancel-refund txid (non-empty only when `phase === "refunded"`). */
  refundTxid: string;
  /** Current live or spent OptionVault coin txid (tracks renewals/reboards independently of `fillTxid`). */
  vaultTxid: string;
  /** The vault: live, spent by a settlement or a refund, or not found. */
  vault: "none" | "live" | "spent";
  unrolled: boolean;
  settleTxid: string;
  /** What the settlement paid the client, and the fixing it carried. */
  received: string;
  fixCents: string;
};

export type SettleVaultOutcome =
  | { result: "settled"; txid: string; price?: bigint; holder?: bigint; writer?: bigint }
  | { result: "waiting"; reason: "early" | "vault" }
  | { result: "unfixed" }
  | { result: "unavailable"; status?: number; error?: string }
  | { result: "mismatch"; error?: string };

export type SovereignErrorCode =
  | "no_coin"
  | "invalid_signature"
  | "already_spent"
  | "unrolled"
  | "script_refused_settle"
  | "script_refused_refund"
  | "script_refused_cancel"
  | "script_refused_reboard"
  | "script_refused"
  | "network"
  | "unknown";

export type SovereignRefusalCode =
  | "collateral"
  | "expiry"
  | "kind"
  | "side"
  | "limit"
  | "premium"
  | "unquotable"
  | "spot_unavailable"
  | "deribit_unavailable"
  | "oracle"
  | "oracle_mismatch"
  | "draining"
  | "rate_limit"
  | "float_short"
  | "exposure"
  | "user_script"
  | "desk_script"
  | "backup_key"
  | "register"
  | "expired"
  | "too_many_open_quotes"
  | "desk_busy"
  | "oracle_stale"
  | "price_basis"
  | "rfq_id_used"
  | "invalid_request"
  | "no_answer"
  | "unknown";
