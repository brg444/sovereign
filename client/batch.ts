import {
  bindBatchIntent,
  computeBatchCashflow,
  verifyBatchLegPremiums,
  type BoundBatchIntent,
} from "../protocol/batch.ts";
import {
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  QUOTE_TTL_S,
  SUPPORTED_OPTION_VAULT_PROGRAM_IDS,
} from "../protocol/constants.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { kindAllowedInProgram } from "../protocol/kinds.ts";
import type { BatchRfqQuote } from "../protocol/messages.ts";
import { bindContracts } from "../protocol/option-contracts.ts";
import { backupKeyMatches, oracleKeyMatches, type RfqQuoteTerms } from "./rfq.ts";
import { termsFrom } from "./session.ts";
import type {
  BatchFirmLeg,
  BatchFirmQuote,
  BuilderFeeConfig,
  ResolvedSovereignConfig,
  UserBinding,
} from "./types.ts";

/**
 * Locally re-derive every leg `OptionVault` address AND the combined `SovereignBatchOptionIntentV1`
 * address, verify cashflow conservation (`M2`), and run per-leg `premium_i` skew checks (`M3`).
 */
export function verifyAndBindBatchQuote(input: {
  quote: BatchRfqQuote;
  expectedDeskPubkey: string;
  deskName: string;
  requestedLegs: readonly RfqQuoteTerms[];
  requestedLegIds: readonly string[];
  user: UserBinding;
  config: ResolvedSovereignConfig;
  now: number;
  builder?: BuilderFeeConfig;
  allowedVaultPrograms?: readonly string[];
  /** Mandatory spot & per-leg vols for `M3` / `H-C` per-leg premium skew enforcement. */
  referenceSpotCents: number;
  referenceVols: readonly number[];
  /** Desk's published quoting spread in bps (e.g. `1000` for 10%) so normal bid/ask spreads pass. */
  referenceSpreadBps?: number;
  /** Oracle/exchange basis half-width in bps (default `50` = `0.50%`). */
  referenceBasisBps?: number;
  maxLegPremiumDeviation?: number;
}): { firm: BatchFirmQuote; boundBatch: BoundBatchIntent } | null {
  const { quote: q, requestedLegs, requestedLegIds, user, config, now } = input;
  if (q.solver_pubkey.toLowerCase() !== input.expectedDeskPubkey.toLowerCase()) return null;
  if (q.intent_program_id !== BATCH_OPTION_INTENT_V1_PROGRAM_ID) return null;
  if (q.legs.length !== requestedLegs.length || q.legs.length < 2 || q.legs.length > 4) return null;
  if (q.valid_until <= now || q.valid_until > now + 2 * QUOTE_TTL_S) return null;
  if (q.deadline < now + 15 || q.deadline > now + 2 * QUOTE_TTL_S + 600) return null;
  if (q.exit !== Number(config.profile.exit)) return null;

  const allowedVaults = input.allowedVaultPrograms ?? SUPPORTED_OPTION_VAULT_PROGRAM_IDS;
  const firmLegs: BatchFirmLeg[] = [];
  const batchLegScripts: Array<{ vaultPkScript: Uint8Array; collateral: bigint }> = [];
  const seenVaults = new Set<string>();

  for (let i = 0; i < q.legs.length; i += 1) {
    const legQ = q.legs[i]!;
    const reqT = requestedLegs[i]!;
    const reqId = requestedLegIds[i]!;
    if (legQ.rfq_id !== reqId) return null;
    if (
      legQ.side !== reqT.side ||
      legQ.kind !== reqT.kind ||
      legQ.strike !== reqT.strike ||
      legQ.limit !== reqT.limit ||
      legQ.expiry !== reqT.expiry
    ) {
      return null;
    }
    if (q.deadline > reqT.expiry - 30) return null;
    const collateral = BigInt(legQ.collateral);
    const premium = BigInt(legQ.premium);
    if (collateral !== reqT.collateral) return null;

    if (!allowedVaults.includes(legQ.vault_program_id) || !kindAllowedInProgram(legQ.kind, legQ.vault_program_id)) {
      return null;
    }
    const deskIs = legQ.side === 0 ? legQ.holder_pubkey : legQ.writer_pubkey;
    const userIs = legQ.side === 0 ? legQ.writer_pubkey : legQ.holder_pubkey;
    if (deskIs !== input.expectedDeskPubkey || userIs !== user.pubkey) return null;
    if (legQ.void_after !== Number(config.profile.voidAfter)) return null;
    if (legQ.fallback_delay !== Number(config.profile.fallbackDelay)) return null;
    if (legQ.final_exit_delay !== Number(config.profile.finalExitDelay)) return null;
    if (!oracleKeyMatches(legQ.oracle_pubkey, config.oraclePubkey)) return null;
    if (!backupKeyMatches(legQ.backup_pubkey, input.expectedDeskPubkey, user.emulatorKey, config.backupPubkey, config.profile.isMainnet)) {
      return null;
    }

    let bound;
    try {
      bound = bindContracts(
        termsFrom(
          {
            side: legQ.side,
            kind: legQ.kind,
            strike: BigInt(legQ.strike),
            limit: BigInt(legQ.limit),
            collateral,
            premium,
            expiry: BigInt(legQ.expiry),
            deadline: BigInt(q.deadline),
            deskPkHex: input.expectedDeskPubkey,
            oraclePkHex: legQ.oracle_pubkey,
            backupPkHex: legQ.backup_pubkey,
            voidAfter: BigInt(legQ.void_after),
            fallbackDelay: BigInt(legQ.fallback_delay),
            finalExitDelay: BigInt(legQ.final_exit_delay),
            exit: BigInt(q.exit),
            programId: legQ.vault_program_id,
          },
          user,
          config.profile,
        ),
      );
    } catch {
      return null;
    }
    if (bound.vaultAddress !== legQ.vault_address) return null;
    if (seenVaults.has(bound.vaultAddress)) return null;
    seenVaults.add(bound.vaultAddress);
    if (bytesToHex(bound.writerPkScript) !== legQ.writer_pk_script || bytesToHex(bound.holderPkScript) !== legQ.holder_pk_script) {
      return null;
    }
    if (bytesToHex(bound.userPkScript) !== user.pkScript) return null;

    batchLegScripts.push({ vaultPkScript: bound.vaultPkScript, collateral });
    firmLegs.push({
      rfqId: legQ.rfq_id,
      side: legQ.side,
      kind: legQ.kind,
      strike: String(legQ.strike),
      limit: String(legQ.limit),
      collateral: collateral.toString(),
      premium: premium.toString(),
      expiry: legQ.expiry,
      deadline: q.deadline,
      exit: q.exit,
      voidAfter: legQ.void_after,
      fallbackDelay: legQ.fallback_delay,
      finalExitDelay: legQ.final_exit_delay,
      writerPubkey: legQ.writer_pubkey,
      writerPkScript: legQ.writer_pk_script,
      holderPubkey: legQ.holder_pubkey,
      holderPkScript: legQ.holder_pk_script,
      oraclePubkey: legQ.oracle_pubkey,
      backupPubkey: legQ.backup_pubkey,
      programId: legQ.vault_program_id,
      vaultAddress: bound.vaultAddress,
      vaultPkScript: bytesToHex(bound.vaultPkScript),
    });
  }

  // M3 / H-C: mandatory per-leg premium bounds & skew check against caller-supplied spot and vols.
  if (input.referenceVols.length !== firmLegs.length) return null;
  const skewCheck = verifyBatchLegPremiums({
    spotCents: input.referenceSpotCents,
    now,
    spreadBps: input.referenceSpreadBps,
    basisBps: input.referenceBasisBps,
    requireReferences: true,
    maxDeviation: input.maxLegPremiumDeviation,
    legs: firmLegs.map((l, i) => ({
      kind: l.kind,
      side: l.side,
      strikeCents: Number(l.strike),
      limitCents: Number(l.limit),
      expiry: l.expiry,
      collateral: BigInt(l.collateral),
      premium: BigInt(l.premium),
      vol: input.referenceVols[i],
    })),
  });
  if (!skewCheck.ok) return null;

  // Verify builder fee & exact net cashflow conservation (`M2`).
  const feeBps = input.builder?.feeBps ?? 0;
  if (input.builder) {
    if (
      !q.builder ||
      q.builder.fee_bps !== input.builder.feeBps ||
      q.builder.pk_script.toLowerCase() !== input.builder.pkScript.toLowerCase()
    ) {
      return null;
    }
  } else if (q.builder) {
    return null;
  }

  const cashRes = computeBatchCashflow(
    firmLegs.map((l) => ({ side: l.side, collateral: BigInt(l.collateral), premium: BigInt(l.premium) })),
    feeBps,
  );
  if (!cashRes.ok) return null;
  const { flow } = cashRes;
  if (q.user_deposit !== flow.userDeposit.toString() || q.user_payout !== flow.userPayout.toString()) {
    return null;
  }
  if (input.builder && q.builder!.fee_sats !== flow.builderFee.toString()) return null;

  let boundBatch: BoundBatchIntent;
  try {
    boundBatch = bindBatchIntent({
      userPk: hexToBytes(user.pubkey),
      userPkScript: hexToBytes(user.pkScript),
      userDeposit: flow.userDeposit,
      userPayout: flow.userPayout,
      legs: batchLegScripts,
      deadline: BigInt(q.deadline),
      exit: BigInt(q.exit),
      serverKey: user.serverKey,
      emulatorKey: user.emulatorKey,
      hrp: config.profile.hrp,
    });
  } catch {
    return null;
  }
  if (boundBatch.intentAddress !== q.batch_intent_address) return null;

  return {
    boundBatch,
    firm: {
      batchId: q.batch_id,
      desk: input.deskName,
      deskPubkey: input.expectedDeskPubkey,
      validUntil: q.valid_until,
      deadline: q.deadline,
      exit: q.exit,
      intentProgramId: q.intent_program_id,
      batchIntentAddress: boundBatch.intentAddress,
      batchIntentPkScript: bytesToHex(boundBatch.intentPkScript),
      userAddress: user.address,
      userPubkey: user.pubkey,
      userPkScript: user.pkScript,
      userDeposit: flow.userDeposit.toString(),
      userPayout: flow.userPayout.toString(),
      legs: firmLegs,
      ...(input.builder && q.builder
        ? {
            builder: {
              feeBps: q.builder.fee_bps,
              feeSats: q.builder.fee_sats,
              pkScript: q.builder.pk_script.toLowerCase(),
            },
          }
        : {}),
      dustSnapped: flow.dustSnapped,
    },
  };
}
