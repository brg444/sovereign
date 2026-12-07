import type { OptionKind, OptionSide } from "../protocol/constants.ts";
import type { IntentPhase } from "../protocol/intent-state.ts";
import type { NetworkProfile } from "../protocol/network.ts";

export type SovereignDeskConfig = {
  name: string;
  pubkey: string;
};

export type SovereignTransportMode = "nostr" | "http" | "auto";

export type BuilderFeeConfig = {
  /** Fee in basis points of option premium (`1..1000`, capped by desk policy). */
  feeBps: number;
  /** Canonical P2TR script (`5120<32B>`) receiving the builder fee on fill. */
  pkScript: string;
};

export type BuilderFeeApplied = BuilderFeeConfig & {
  /** Exact builder fee paid in satoshis on fill. */
  feeSats: string;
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
  /** Optional REST gateway base URL (e.g. `https://sovereign.example` serving `/api/v1/*`). */
  apiUrl?: string;
  /** RFQ transport selection: `"nostr"` (default), `"http"`, or `"auto"` (HTTP first, Nostr fallback). */
  transport?: SovereignTransportMode;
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
  apiUrl: string;
  transport: SovereignTransportMode;
  storageMode: "indexeddb" | "memory";
};

export type FundRequest = {
  side: OptionSide;
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  premium: bigint;
  /** Optional net `OptionIntentV1` premium when a builder fee applies (`premium ∓ fee`). */
  intentPremium?: bigint;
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
  /** Optional net `OptionIntentV1` premium (when a builder fee applies so cancel/register bind accurately). */
  intentPremium?: string;
};

/** A firm quote that passed every check, ready to fund. */
export type FirmQuote = StoredTerms & {
  rfqId: string;
  desk: string;
  deskPubkey: string;
  validUntil: number;
  intentAddress: string;
  vaultAddress: string;
  intentProgramId?: string;
  /** Full vault premium in sats before builder fee adjustment (equals `premium`). */
  vaultPremium?: string;
  /** Present when an optional builder fee was requested and applied on fill. */
  builder?: BuilderFeeApplied;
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
  | "closed"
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
  /** Txid of a cooperative early close (`OptionVault.close`), empty unless `status === "closed"`. */
  closeTxid?: string;
  /** Optional batch identifier when this position was opened via `BatchOptionIntent`. */
  batchId?: string;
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
  /** Net `OptionIntentV1` premium when a builder fee applies (`vaultPremium ∓ fee`), used by `classifyIntent`. */
  intentPremium?: bigint;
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
  /** The vault: live, spent by a settlement, close, or refund, or not found. */
  vault: "none" | "live" | "spent";
  /** True when the spent vault tx is a cooperative `OptionVault.close` spend (`M5`). */
  closed?: boolean;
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
  | "unsupported_program"
  | "builder_fee"
  | "builder_script"
  | "close_cutoff"
  | "dust_payout"
  | "unauthorized"
  | "outside_renewal_window"
  | "duplicate_leg"
  | "price_moved"
  | "vault_moved"
  | "already_closed"
  | "close_id_used"
  | "no_answer"
  | "unknown";

/** Read-only desk metadata served by `GET /api/v1/info` (never exposes float balance). */
export type DeskPublicInfo = {
  network: string;
  hrp: string;
  deskPubkey: string;
  oraclePubkey: string | null;
  backupPubkey: string;
  serverKey: string;
  emulatorKey: string;
  executorUrl: string | null;
  arkUrl: string;
  relays: string[];
  allowedKinds: OptionKind[];
  allowedSides: OptionSide[];
  limits: {
    collateralMin: string;
    collateralMax: string;
    qMax: string;
    minTenorS: number;
    maxTenorS: number;
  };
  spreadBps: number;
  closeSpreadBps: number;
  maxBuilderFeeBps: number;
  supportedPrograms: {
    vault: string[];
    intent: string[];
  };
  renewalWindowS: number;
  draining: boolean;
  oracleStale: boolean;
  spotCents: string | null;
};

/** Verified live VTXO metadata returned inside `GET /api/v1/positions`. */
export type ReboardStatusInfo = {
  txid: string;
  vout: number;
  value: string;
  expiresAt: number | null;
  inRenewalWindow: boolean;
};

export type ApiPositionRow = {
  rfq_id: string;
  status: "filled" | "closed";
  program_id: string;
  side: OptionSide;
  kind: OptionKind;
  collateral: string;
  premium: string;
  strike: string;
  limit: string;
  expiry: number;
  exit: number;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  user_pubkey: string;
  user_pk_script: string;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  oracle_pubkey: string;
  backup_pubkey: string;
  vault_address: string;
  fill_txid: string | null;
  close_txid: string | null;
  batch_id?: string;
  vault_coin: ReboardStatusInfo | null;
};

/** Verified leg inside a multi-leg `BatchFirmQuote`. */
export type BatchFirmLeg = StoredTerms & {
  rfqId: string;
  vaultAddress: string;
  vaultPkScript: string;
};

/** Locally re-derived 2–4 leg atomic batch quote (`SovereignBatchOptionIntentV1`). */
export type BatchFirmQuote = {
  batchId: string;
  desk: string;
  deskPubkey: string;
  validUntil: number;
  deadline: number;
  exit: number;
  intentProgramId: string;
  batchIntentAddress: string;
  batchIntentPkScript: string;
  userAddress: string;
  userPubkey: string;
  userPkScript: string;
  userDeposit: string;
  userPayout: string;
  legs: BatchFirmLeg[];
  builder?: BuilderFeeApplied;
  /** True when a sub-dust zero-cost collar credit was netted into `userDeposit` (`M2`). */
  dustSnapped: boolean;
};

export type BatchQuoteResult = {
  quote: BatchFirmQuote | null;
  refusalCodes: SovereignRefusalCode[];
  note: string;
};

/** Full transaction context handed to wallet signers for cooperative early close (`H2`). */
export type CloseTxSignContext = {
  closeId: string;
  rfqId: string;
  side: OptionSide;
  vaultTxid: string;
  vaultVout: number;
  locked: bigint;
  holderAmount: bigint;
  writerAmount: bigint;
  userPayout: bigint;
  closeDeadline?: number;
  arkTxPsbtBase64: string;
  checkpointTxPsbtBase64: string;
  closeTapLeaf: Uint8Array;
  outputs: ReadonlyArray<{ script: Uint8Array; amount: bigint }>;
  /** Recompute the verified 32-byte `ArkadeTapSighash` from the transaction context. */
  computeDigest: () => Uint8Array;
};

/** Wallet transaction signer for cooperative close — returns 64-byte BIP-340 Schnorr signature. */
export type CloseTxSigner = (ctx: CloseTxSignContext) => Promise<Uint8Array>;
