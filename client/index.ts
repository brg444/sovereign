import {
  DEFAULT_RELAYS,
  DESK_SPREAD_BPS,
  DUST_SATS,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  QUOTE_TTL_S,
  VOID_AFTER,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { btcUsdCents, fetchSurface, type SurfacePoint } from "../protocol/deribit.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { networkProfile, normalizeNetwork, type NetworkId, type NetworkProfile } from "../protocol/network.ts";
import { bindContracts, p2trOutputKey, parseXOnlyPubkey, payoutVtxo, type Bound, type Terms } from "../protocol/option-contracts.ts";
import type { OptionPosition } from "../protocol/messages.ts";
import { classifyError, explainError, normalizeRefusalCode, refusalSentence } from "./explain.ts";
import { applyUpdate, canForget, isWatched, recoverAnnouncement, watchRowFor, type ApplyResult } from "./lifecycle.ts";
import { backupKeyMatches, createRfq, isRfqReady, oracleKeyMatches, type QuoteResult } from "./rfq.ts";
import {
  baselineDefaultAddress,
  clientLocks,
  createSession,
  paymentUri,
  resolveClientConfig,
  resolveSignerBinding,
  storedTerms,
  termsFrom,
  verifiedSignerKey,
} from "./session.ts";
import {
  FILL_GRACE_S,
  fromAnnouncement,
  fromQuote,
  LAPSE_WATCH_S,
  nextStatus,
  RANK,
  shouldKeepBeforeForget,
  TERMINAL,
} from "./store.ts";
import {
  AMOUNTS,
  apr,
  apy,
  CAPS,
  chanceBeyond,
  clientAt,
  clientBitcoinAt,
  derivedNotional,
  earnTerms,
  expiryFor,
  flowTerms,
  holderAt,
  indicativePremium,
  isBoughtCall,
  LIMITS,
  notionalOf,
  premiumRate,
  protectCostRange,
  protectTerms,
  roundStrike,
  STRIKES,
  TENORS,
  termsOf,
  underwriteTerms,
  UP_CAPS,
  UP_STRIKES,
  upsideTerms,
  UW_STRIKES,
  valueAt,
  yieldRange,
  type FlowPicks,
  type OptionFlow,
  type OptionTerms,
  type QuoteSurfaceCtx,
} from "./terms.ts";
import type {
  ChainUpdate,
  ExecutorRenewalTemplate,
  FirmQuote,
  FundRequest,
  Position,
  PositionDelegations,
  ResolvedSovereignConfig,
  SettleVaultOutcome,
  SignerBinding,
  SignerBindingKind,
  SignerScriptOptions,
  SovereignClientConfig,
  SovereignDeskConfig,
  SovereignErrorCode,
  SovereignRefusalCode,
  Status,
  StoredTerms,
  UserBinding,
  WatchRow,
} from "./types.ts";
import { OPTION_GOLDEN_VECTORS, type GoldenOptionVector } from "./vectors.ts";
import {
  createWatcher,
  fillFundingTxidFromPsbt,
  pkScriptOf,
  VaultUnresolved,
  type ReadSettlementOptions,
  type ReadVaultOptions,
  type VaultChain,
  type VaultChainCoin,
} from "./watch.ts";

export type SovereignClient = {
  readonly config: ResolvedSovereignConfig;
  rfqReady(): boolean;
  parseAddress(raw: string): string;
  sessionKeys(): Promise<{ serverKey: Uint8Array; emulatorKey: Uint8Array }>;
  userBinding(address: string, pubkey?: string, exit?: bigint): Promise<UserBinding>;
  addressBalance(address: string): Promise<bigint>;
  requestQuotes(input: { terms: OptionTerms; userAddress: string; userPubkey?: string }): Promise<QuoteResult>;
  watchMyPositions(userPkScript: string, onPosition: (position: OptionPosition) => void, userPubkey?: string): { close(): void };
  readPosition(row: WatchRow, now?: number): Promise<ChainUpdate>;
  readVault: ReturnType<typeof createWatcher>["readVault"];
  readSettlement: ReturnType<typeof createWatcher>["readSettlement"];
  watchRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void, signal: AbortSignal): Promise<void>;
  refreshRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void): Promise<void>;
  registerIntent(p: StoredTerms): Promise<string>;
  registerExecutorDelegations(p: StoredTerms, timeoutMs?: number): Promise<PositionDelegations>;
  cancelIntent(p: StoredTerms): Promise<string>;
  settleVault: ReturnType<typeof createSession>["settleVault"];
  refundVault: ReturnType<typeof createSession>["refundVault"];
  reboardVault: ReturnType<typeof createSession>["reboardVault"];
  dispose(): void;
};

/** Create an isolated Sovereign options client with explicit configuration and lifecycle cleanup (`dispose()`). */
export function createSovereignClient(input: SovereignClientConfig): SovereignClient {
  const config = resolveClientConfig(input);
  const session = createSession(config);
  const rfq = createRfq(session);
  const watcher = createWatcher({
    arkUrl: config.arkUrl,
    indexer: session.indexer,
    onContractEvent: session.onContractEvent,
  });

  return {
    config,
    rfqReady: rfq.rfqReady,
    parseAddress: session.parseAddress,
    sessionKeys: session.sessionKeys,
    userBinding: session.userBinding,
    addressBalance: watcher.addressBalance,
    requestQuotes: rfq.requestQuotes,
    watchMyPositions: rfq.watchMyPositions,
    readPosition: watcher.readPosition,
    readVault: watcher.readVault,
    readSettlement: watcher.readSettlement,
    watchRows: watcher.watchRows,
    refreshRows: watcher.refreshRows,
    registerIntent: session.registerIntent,
    registerExecutorDelegations: session.registerExecutorDelegations,
    cancelIntent: session.cancelIntent,
    settleVault: session.settleVault,
    refundVault: session.refundVault,
    reboardVault: session.reboardVault,
    dispose() {
      rfq.dispose();
      watcher.dispose();
      session.dispose();
    },
  };
}

export {
  AMOUNTS,
  applyUpdate,
  apr,
  apy,
  backupKeyMatches,
  baselineDefaultAddress,
  bindContracts,
  btcUsdCents,
  canForget,
  CAPS,
  chanceBeyond,
  classifyError,
  clientAt,
  clientBitcoinAt,
  clientLocks,
  DEFAULT_RELAYS,
  derivedNotional,
  DESK_SPREAD_BPS,
  DUST_SATS,
  earnTerms,
  explainError,
  expiryFor,
  fetchSurface,
  FILL_GRACE_S,
  fillFundingTxidFromPsbt,
  FIX_EXPIRY_LAG,
  flowTerms,
  fromAnnouncement,
  fromQuote,
  holderAt,
  indicativePremium,
  isBoughtCall,
  isRfqReady,
  isWatched,
  LAPSE_WATCH_S,
  LIMITS,
  networkProfile,
  nextStatus,
  normalizeNetwork,
  normalizeRefusalCode,
  notionalOf,
  OPTION_GOLDEN_VECTORS,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  oracleKeyMatches,
  p2trOutputKey,
  parseXOnlyPubkey,
  paymentUri,
  payoutVtxo,
  pkScriptOf,
  premiumRate,
  protectCostRange,
  protectTerms,
  QUOTE_TTL_S,
  RANK,
  recoverAnnouncement,
  refusalSentence,
  resolveClientConfig,
  resolveSignerBinding,
  roundStrike,
  shouldKeepBeforeForget,
  storedTerms,
  STRIKES,
  TENORS,
  TERMINAL,
  termsFrom,
  termsOf,
  underwriteTerms,
  UP_CAPS,
  UP_STRIKES,
  upsideTerms,
  UW_STRIKES,
  valueAt,
  VaultUnresolved,
  verifiedSignerKey,
  VOID_AFTER,
  watchRowFor,
  yieldRange,
};

export type {
  ApplyResult,
  Bound,
  ChainUpdate,
  ExecutorRenewalTemplate,
  FirmQuote,
  FlowPicks,
  FundRequest,
  GoldenOptionVector,
  NetworkId,
  NetworkProfile,
  OptionFlow,
  OptionKind,
  OptionPosition,
  OptionSide,
  OptionTerms,
  Position,
  PositionDelegations,
  QuoteResult,
  QuoteSurfaceCtx,
  ReadSettlementOptions,
  ReadVaultOptions,
  ResolvedSovereignConfig,
  SettleVaultOutcome,
  SignerBinding,
  SignerBindingKind,
  SignerScriptOptions,
  SovereignClientConfig,
  SovereignDeskConfig,
  SovereignErrorCode,
  SovereignRefusalCode,
  Status,
  StoredTerms,
  SurfacePoint,
  Terms,
  UserBinding,
  VaultChain,
  VaultChainCoin,
  WatchRow,
};
