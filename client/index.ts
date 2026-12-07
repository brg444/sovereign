import {
  calcArkadeCloseSighash,
  closeRequestAuthDigest,
  tapLeafHash,
  unwrapTapLeafScript,
  type ArkadeSighashInput,
} from "../protocol/arkade-sighash.ts";
import {
  bindBatchIntent,
  classifyBatchIntent,
  computeBatchCashflow,
  verifyBatchLegPremiums,
  type BatchCashflow,
  type BatchIntentCoin,
  type BatchIntentParams,
  type BatchLegSpec,
  type BoundBatchIntent,
} from "../protocol/batch.ts";
import {
  buildOptionChain,
  defaultChainStrikes,
  formatInstrumentName,
  selectChainExpiries,
  type ChainExpirySlice,
  type ChainQuoteSide,
  type ChainStrikeRow,
  type OptionChainSnapshot,
} from "../protocol/chain.ts";
import {
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  CLOSE_CUTOFF_S,
  CLOSE_DEADLINE_PACKET_TYPE,
  CLOSE_QUOTE_TTL_S,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DEFAULT_RELAYS,
  DESK_SPREAD_BPS,
  DUST_SATS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  QUOTE_TTL_S,
  SUPPORTED_OPTION_INTENT_PROGRAM_IDS,
  SUPPORTED_OPTION_VAULT_PROGRAM_IDS,
  VOID_AFTER,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { btcUsdCents, fetchSurface, type SurfacePoint } from "../protocol/deribit.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { aggregateGreeks, optionGreeks, type OptionGreeks } from "../protocol/greeks.ts";
import {
  ALL_OPTION_KINDS,
  DEFAULT_DESK_KINDS,
  isCallLikeKind,
  isOptionKind,
  isOptionSide,
  isPutLikeKind,
  isTwoSidedKind,
  KIND_6_MIN_TENOR_S,
  kindAllowedInProgram,
  minTenorForKind,
  OPTION_KIND_LABELS,
  requiresV3Vault,
  validKindStrikeLimit,
} from "../protocol/kinds.ts";
import type {
  BatchRfqQuote,
  CloseQuote,
  CloseRefusal,
  CloseRequest,
  CloseSettled,
  CloseSubmit,
  OptionPosition,
} from "../protocol/messages.ts";
import { networkProfile, normalizeNetwork, type NetworkId, type NetworkProfile } from "../protocol/network.ts";
import { bindContracts, p2trOutputKey, parseXOnlyPubkey, payoutVtxo, type Bound, type Terms } from "../protocol/option-contracts.ts";
import { holderPayoff } from "../protocol/payoff.ts";
import { optionFairFraction, quoteOptionPremium } from "../protocol/pricing.ts";
import { createRestClient, type SovereignRestClient } from "./api-transport.ts";
import { verifyAndBindBatchQuote } from "./batch.ts";
import {
  buildCloseAuthDigest,
  executeCooperativeClose,
  prepareCloseTransaction,
  type ExecuteCloseOutcome,
  type LiveVaultCoinInput,
} from "./close.ts";
import { classifyError, explainError, normalizeRefusalCode, refusalSentence } from "./explain.ts";
import { applyUpdate, canForget, isWatched, recoverAnnouncement, watchRowFor, type ApplyResult } from "./lifecycle.ts";
import {
  backupKeyMatches,
  createRfq,
  DEFAULT_CLIENT_INTENT_PROGRAMS,
  DEFAULT_CLIENT_VAULT_PROGRAMS,
  isRfqReady,
  oracleKeyMatches,
  verifyAndBindQuote,
  type QuoteResult,
  type RfqQuoteTerms,
} from "./rfq.ts";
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
  ApiPositionRow,
  BatchFirmLeg,
  BatchFirmQuote,
  BatchQuoteResult,
  BuilderFeeApplied,
  BuilderFeeConfig,
  ChainUpdate,
  CloseTxSignContext,
  CloseTxSigner,
  DeskPublicInfo,
  ExecutorRenewalTemplate,
  FirmQuote,
  FundRequest,
  Position,
  PositionDelegations,
  ReboardStatusInfo,
  ResolvedSovereignConfig,
  SettleVaultOutcome,
  SignerBinding,
  SignerBindingKind,
  SignerScriptOptions,
  SovereignClientConfig,
  SovereignDeskConfig,
  SovereignErrorCode,
  SovereignRefusalCode,
  SovereignTransportMode,
  Status,
  StoredTerms,
  UserBinding,
  WatchRow,
} from "./types.ts";
import {
  BATCH_GOLDEN_VECTORS,
  BUILDER_FEE_GOLDEN_VECTORS,
  CLOSE_SIGHASH_GOLDEN_DIGESTS,
  OPTION_GOLDEN_VECTORS,
  type GoldenBatchVector,
  type GoldenBuilderFeeVector,
  type GoldenOptionVector,
} from "./vectors.ts";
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
  readonly rest: SovereignRestClient | null;
  rfqReady(): boolean;
  parseAddress(raw: string): string;
  sessionKeys(): Promise<{ serverKey: Uint8Array; emulatorKey: Uint8Array }>;
  userBinding(address: string, pubkey?: string, exit?: bigint): Promise<UserBinding>;
  addressBalance(address: string): Promise<bigint>;
  requestQuotes(input: {
    terms: RfqQuoteTerms;
    userAddress: string;
    userPubkey?: string;
    builder?: BuilderFeeConfig;
    supportedVaultPrograms?: readonly string[];
    transport?: SovereignTransportMode;
  }): Promise<QuoteResult>;
  requestBatchQuote(input: {
    legs: readonly RfqQuoteTerms[];
    userAddress: string;
    userPubkey?: string;
    builder?: BuilderFeeConfig;
    supportedVaultPrograms?: readonly string[];
    referenceSpotCents: number;
    referenceVols: readonly number[];
    referenceSpreadBps?: number;
    referenceBasisBps?: number;
    maxLegPremiumDeviation?: number;
  }): Promise<BatchQuoteResult & { boundBatch?: BoundBatchIntent }>;
  watchMyPositions(userPkScript: string, onPosition: (position: OptionPosition) => void, userPubkey?: string): { close(): void };
  readPosition(row: WatchRow, now?: number): Promise<ChainUpdate>;
  readVault: ReturnType<typeof createWatcher>["readVault"];
  readSettlement: ReturnType<typeof createWatcher>["readSettlement"];
  watchRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void, signal: AbortSignal): Promise<void>;
  refreshRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void): Promise<void>;
  registerIntent(p: StoredTerms): Promise<string>;
  registerExecutorDelegations(p: StoredTerms, timeoutMs?: number): Promise<PositionDelegations>;
  registerBatchCancelDelegation(bound: BoundBatchIntent, timeoutMs?: number): Promise<boolean>;
  cancelIntent(p: StoredTerms): Promise<string>;
  cancelBatchIntent: ReturnType<typeof createSession>["cancelBatchIntent"];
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
  const rest = config.apiUrl ? createRestClient(config.apiUrl) : null;
  const watcher = createWatcher({
    arkUrl: config.arkUrl,
    indexer: session.indexer,
    onContractEvent: session.onContractEvent,
  });

  return {
    config,
    rest,
    rfqReady: () => (config.transport === "http" ? Boolean(rest && config.desks.length) : rfq.rfqReady()),
    parseAddress: session.parseAddress,
    sessionKeys: session.sessionKeys,
    userBinding: session.userBinding,
    addressBalance: watcher.addressBalance,
    async requestQuotes(req) {
      const mode = req.transport ?? config.transport;
      if ((mode === "http" || mode === "auto") && rest) {
        try {
          const user = await session.userBinding(req.userAddress, req.userPubkey);
          const httpRes = await rest.requestQuote({
            terms: req.terms,
            user,
            config,
            builder: req.builder,
            supportedVaultPrograms: req.supportedVaultPrograms,
          });
          if (mode === "http" || httpRes.quotes.length > 0) return httpRes;
        } catch (err) {
          if (mode === "http") {
            const msg = err instanceof Error ? err.message : "network";
            return { quotes: [], refusalCodes: ["no_answer"], note: explainError("quote", new Error(msg)) };
          }
        }
      }
      return rfq.requestQuotes({
        terms: req.terms,
        userAddress: req.userAddress,
        userPubkey: req.userPubkey,
        builder: req.builder,
        supportedVaultPrograms: req.supportedVaultPrograms,
      });
    },
    async requestBatchQuote(req) {
      if (!rest) {
        return { quote: null, refusalCodes: ["no_answer"], note: "REST apiUrl is required for batch quotes." };
      }
      const user = await session.userBinding(req.userAddress, req.userPubkey);
      return rest.requestBatchQuote({
        legs: req.legs,
        user,
        config,
        builder: req.builder,
        supportedVaultPrograms: req.supportedVaultPrograms,
        referenceSpotCents: req.referenceSpotCents,
        referenceVols: req.referenceVols,
        referenceSpreadBps: req.referenceSpreadBps,
        referenceBasisBps: req.referenceBasisBps,
        maxLegPremiumDeviation: req.maxLegPremiumDeviation,
      });
    },
    watchMyPositions: rfq.watchMyPositions,
    readPosition: watcher.readPosition,
    readVault: watcher.readVault,
    readSettlement: watcher.readSettlement,
    watchRows: watcher.watchRows,
    refreshRows: watcher.refreshRows,
    registerIntent: session.registerIntent,
    registerExecutorDelegations: session.registerExecutorDelegations,
    registerBatchCancelDelegation: session.registerBatchCancelDelegation,
    cancelIntent: session.cancelIntent,
    cancelBatchIntent: session.cancelBatchIntent,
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
  aggregateGreeks,
  ALL_OPTION_KINDS,
  AMOUNTS,
  applyUpdate,
  apr,
  apy,
  backupKeyMatches,
  baselineDefaultAddress,
  BATCH_GOLDEN_VECTORS,
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  bindBatchIntent,
  bindContracts,
  btcUsdCents,
  buildCloseAuthDigest,
  buildOptionChain,
  BUILDER_FEE_GOLDEN_VECTORS,
  calcArkadeCloseSighash,
  canForget,
  CAPS,
  chanceBeyond,
  classifyBatchIntent,
  classifyError,
  clientAt,
  clientBitcoinAt,
  clientLocks,
  CLOSE_CUTOFF_S,
  CLOSE_DEADLINE_PACKET_TYPE,
  CLOSE_QUOTE_TTL_S,
  CLOSE_SIGHASH_GOLDEN_DIGESTS,
  closeRequestAuthDigest,
  computeBatchCashflow,
  createRestClient,
  DEFAULT_CLIENT_INTENT_PROGRAMS,
  DEFAULT_CLIENT_VAULT_PROGRAMS,
  DEFAULT_DESK_KINDS,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DEFAULT_RELAYS,
  defaultChainStrikes,
  derivedNotional,
  DESK_SPREAD_BPS,
  DUST_SATS,
  earnTerms,
  executeCooperativeClose,
  explainError,
  expiryFor,
  fetchSurface,
  FILL_GRACE_S,
  fillFundingTxidFromPsbt,
  FIX_EXPIRY_LAG,
  flowTerms,
  formatInstrumentName,
  fromAnnouncement,
  fromQuote,
  holderAt,
  holderPayoff,
  indicativePremium,
  isBoughtCall,
  isCallLikeKind,
  isOptionKind,
  isOptionSide,
  isPutLikeKind,
  isRfqReady,
  isTwoSidedKind,
  isWatched,
  KIND_6_MIN_TENOR_S,
  kindAllowedInProgram,
  LAPSE_WATCH_S,
  LIMITS,
  minTenorForKind,
  networkProfile,
  nextStatus,
  normalizeNetwork,
  normalizeRefusalCode,
  notionalOf,
  OPTION_GOLDEN_VECTORS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_KIND_LABELS,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  optionFairFraction,
  optionGreeks,
  oracleKeyMatches,
  p2trOutputKey,
  parseXOnlyPubkey,
  paymentUri,
  payoutVtxo,
  pkScriptOf,
  premiumRate,
  prepareCloseTransaction,
  protectCostRange,
  protectTerms,
  QUOTE_TTL_S,
  quoteOptionPremium,
  RANK,
  recoverAnnouncement,
  refusalSentence,
  requiresV3Vault,
  resolveClientConfig,
  resolveSignerBinding,
  roundStrike,
  selectChainExpiries,
  shouldKeepBeforeForget,
  storedTerms,
  STRIKES,
  SUPPORTED_OPTION_INTENT_PROGRAM_IDS,
  SUPPORTED_OPTION_VAULT_PROGRAM_IDS,
  tapLeafHash,
  TENORS,
  TERMINAL,
  termsFrom,
  termsOf,
  underwriteTerms,
  unwrapTapLeafScript,
  UP_CAPS,
  UP_STRIKES,
  upsideTerms,
  UW_STRIKES,
  validKindStrikeLimit,
  valueAt,
  VaultUnresolved,
  verifiedSignerKey,
  verifyAndBindBatchQuote,
  verifyAndBindQuote,
  verifyBatchLegPremiums,
  VOID_AFTER,
  watchRowFor,
  yieldRange,
};

export type {
  ApiPositionRow,
  ApplyResult,
  ArkadeSighashInput,
  BatchCashflow,
  BatchFirmLeg,
  BatchFirmQuote,
  BatchIntentCoin,
  BatchIntentParams,
  BatchLegSpec,
  BatchQuoteResult,
  BatchRfqQuote,
  Bound,
  BoundBatchIntent,
  BuilderFeeApplied,
  BuilderFeeConfig,
  ChainExpirySlice,
  ChainQuoteSide,
  ChainStrikeRow,
  ChainUpdate,
  CloseQuote,
  CloseRefusal,
  CloseRequest,
  CloseSettled,
  CloseSubmit,
  CloseTxSignContext,
  CloseTxSigner,
  DeskPublicInfo,
  ExecuteCloseOutcome,
  ExecutorRenewalTemplate,
  FirmQuote,
  FlowPicks,
  FundRequest,
  GoldenBatchVector,
  GoldenBuilderFeeVector,
  GoldenOptionVector,
  LiveVaultCoinInput,
  NetworkId,
  NetworkProfile,
  OptionChainSnapshot,
  OptionFlow,
  OptionGreeks,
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
  ReboardStatusInfo,
  ResolvedSovereignConfig,
  SettleVaultOutcome,
  SignerBinding,
  SignerBindingKind,
  SignerScriptOptions,
  SovereignClientConfig,
  SovereignDeskConfig,
  SovereignErrorCode,
  SovereignRefusalCode,
  SovereignRestClient,
  SovereignTransportMode,
  Status,
  StoredTerms,
  SurfacePoint,
  Terms,
  UserBinding,
  RfqQuoteTerms,
  VaultChain,
  VaultChainCoin,
  WatchRow,
};
