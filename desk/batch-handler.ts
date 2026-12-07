import { bindBatchIntent, computeBatchCashflow } from "../protocol/batch.ts";
import {
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  OPTION_VAULT_V2_PROGRAM_ID,
  PAIR,
  QUOTE_TTL_S,
} from "../protocol/constants.ts";
import { bindContracts, directPayoutKey, p2trOutputKey, parseXOnlyPubkey } from "../protocol/contracts.ts";
import type { SurfacePoint } from "../protocol/deribit.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import {
  negotiatePrograms,
  premiumRefusal,
  requestRefusal,
  type BatchLegQuote,
  type BatchRfqQuote,
  type BatchRfqRequest,
} from "../protocol/messages.ts";
import { optionFairFraction, quoteOptionPremium } from "../protocol/pricing.ts";
import type { BatchRow, QuoteRow, RfqTransportKind } from "./book.ts";
import { adverseOptionSpotAndFair, minCoinExpiry, optionSpot } from "./guards.ts";
import { reserveBatchQuote } from "./rate-limit.ts";
import {
  refusalHttpStatus,
  resolveVolForKind,
  validateBuilderScript,
  validateUserKeys,
  type RfqHandlerContext,
} from "./rfq-handler.ts";

const YEAR = 365 * 24 * 60 * 60;
const FILL_WINDOW_S = 120;
const PORTFOLIO_GRID_STEPS = 16;

export type BatchRfqOutcome =
  | { ok: true; quote: BatchRfqQuote; batch: BatchRow; legs: QuoteRow[]; replayed: boolean }
  | { ok: false; reason: string; httpStatus: number };

export type BatchHandlerContext = RfqHandlerContext & {
  hrp: string;
  trackBatch: (batch: BatchRow, legs: readonly QuoteRow[]) => Promise<void>;
  onBatchQuoted?: (batch: BatchRow, legs: readonly QuoteRow[]) => void;
};

export function buildBatchQuoteMessage(batch: BatchRow, legs: readonly QuoteRow[], deskPkHex: string): BatchRfqQuote {
  const legQuotes: BatchLegQuote[] = legs.map((row) => ({
    rfq_id: row.rfqId,
    side: row.side,
    kind: row.kind,
    strike: Number(row.strike),
    limit: Number(row.limit),
    expiry: row.expiry,
    collateral: row.collateral,
    premium: row.premium,
    vault_program_id: row.programId ?? OPTION_VAULT_V2_PROGRAM_ID,
    writer_pubkey: row.writerPubkey,
    writer_pk_script: row.writerPkScript,
    holder_pubkey: row.holderPubkey,
    holder_pk_script: row.holderPkScript,
    oracle_pubkey: row.oraclePubkey,
    backup_pubkey: row.backupPubkey,
    void_after: row.voidAfter,
    fallback_delay: row.fallbackDelay,
    final_exit_delay: row.finalExitDelay,
    vault_address: row.vaultAddress,
  }));
  return {
    v: 1,
    type: "batch_rfq_quote",
    batch_id: batch.batchId,
    pair: PAIR,
    solver_pubkey: deskPkHex,
    valid_until: batch.validUntil,
    deadline: batch.deadline,
    exit: batch.exit,
    intent_program_id: batch.intentProgramId,
    batch_intent_address: batch.batchIntentAddress,
    user_deposit: batch.userDeposit,
    user_payout: batch.userPayout,
    legs: legQuotes,
    ...(batch.builderFee && batch.builderPkScript && batch.builderFeeBps
      ? {
          builder: {
            fee_bps: batch.builderFeeBps,
            fee_sats: batch.builderFee,
            pk_script: batch.builderPkScript,
          },
        }
      : {}),
  };
}

/**
 * Net-portfolio stale-fill guard across all 2–4 legs of a batch (`M1`).
 * Evaluates desk's net mark-to-market edge (`sum_{side 0}(fair_i - prem_i) + sum_{side 1}(prem_i - fair_i)`)
 * across a 16-step grid over `[min(oracle, exchange), max(oracle, exchange)]` plus all leg strikes/limits.
 * Allows fill iff the desk has non-negative edge at EVERY candidate spot in the basis interval.
 */
export function batchFillAllowed(opts: {
  legs: ReadonlyArray<{
    kind: QuoteRow["kind"];
    side: QuoteRow["side"];
    strikeCents: number;
    limitCents: number;
    expiry: number;
    collateral: bigint;
    premium: bigint;
    vol: number;
  }>;
  oracleCents: bigint;
  exchangeCents: bigint;
  now: number;
}): boolean {
  if (opts.legs.length < 2 || opts.legs.length > 4) return false;
  const lo = Number(opts.oracleCents < opts.exchangeCents ? opts.oracleCents : opts.exchangeCents);
  const hi = Number(opts.oracleCents < opts.exchangeCents ? opts.exchangeCents : opts.oracleCents);
  if (!(lo > 0) || !(hi >= lo)) return false;

  const candidates = new Set<number>([lo, hi]);
  if (hi > lo) {
    const span = hi - lo;
    for (let i = 1; i < PORTFOLIO_GRID_STEPS; i += 1) {
      candidates.add(Math.round(lo + (span * i) / PORTFOLIO_GRID_STEPS));
    }
    for (const leg of opts.legs) {
      if (leg.strikeCents > lo && leg.strikeCents < hi) candidates.add(leg.strikeCents);
      if (leg.limitCents > lo && leg.limitCents < hi) candidates.add(leg.limitCents);
    }
  }

  for (const spot of candidates) {
    let deskEdgeSats = 0;
    for (const leg of opts.legs) {
      if (leg.expiry <= opts.now || leg.collateral <= 0n || leg.premium <= 0n) return false;
      const years = Math.max(leg.expiry - opts.now, 1) / YEAR;
      const fairFrac = optionFairFraction({
        kind: leg.kind,
        spotCents: spot,
        strikeCents: leg.strikeCents,
        limitCents: leg.limitCents,
        years,
        vol: leg.vol,
      });
      if (!Number.isFinite(fairFrac) || fairFrac < 0 || fairFrac > 1) return false;
      const fairSats = fairFrac * Number(leg.collateral);
      const premSats = Number(leg.premium);
      // side 0: desk buys option (receives fair, pays prem); side 1: desk sells (receives prem, owes fair).
      deskEdgeSats += leg.side === 0 ? (fairSats - premSats) : (premSats - fairSats);
    }
    if (deskEdgeSats < 0) return false;
  }
  return true;
}

/**
 * Transport-agnostic 2–4 leg atomic batch RFQ handler (`SovereignBatchOptionIntentV1`).
 * Shared by REST `POST /api/v1/rfq/batch` and Nostr NIP-44 `batch_rfq_request`.
 */
export async function processBatchRfqRequest(
  ctx: BatchHandlerContext,
  message: BatchRfqRequest,
  callerKey: string,
  transport: RfqTransportKind,
): Promise<BatchRfqOutcome> {
  const fail = (reason: string): BatchRfqOutcome => ({
    ok: false,
    reason,
    httpStatus: refusalHttpStatus(reason),
  });
  const now = ctx.now();

  // Idempotent replay for same caller while open and unexpired.
  const existing = ctx.book.getBatch(message.batch_id);
  if (existing && existing.status === "open" && existing.clientPubkey === callerKey && existing.deadline > now) {
    const legRows = existing.legIds.map((id) => ctx.book.get(id)).filter((r): r is QuoteRow => Boolean(r));
    if (legRows.length === existing.legIds.length) {
      return {
        ok: true,
        quote: buildBatchQuoteMessage(existing, legRows, ctx.deskPkHex),
        batch: existing,
        legs: legRows,
        replayed: true,
      };
    }
  }

  if (ctx.isDraining()) return fail("draining");
  if (message.legs.length < 2 || message.legs.length > 4) return fail("leg count");

  // Weight rate limiter by leg count (`B1`).
  if (!ctx.limiterFor(transport).allow(callerKey, Date.now(), message.legs.length)) {
    return fail("rate limit");
  }

  if (ctx.book.hasUsed(message.batch_id)) return fail("rfq_id used");
  const seenLegIds = new Set<string>([message.batch_id]);
  for (const leg of message.legs) {
    if (seenLegIds.has(leg.rfq_id) || ctx.book.hasUsed(leg.rfq_id)) return fail("rfq_id used");
    seenLegIds.add(leg.rfq_id);
  }

  if (!parseXOnlyPubkey(message.user_pubkey) || !p2trOutputKey(message.user_pk_script)) {
    return fail("invalid user key");
  }
  if (
    message.user_pubkey === ctx.deskPkHex ||
    message.user_pubkey === ctx.backupPubkeyHex ||
    message.user_pk_script.toLowerCase() === ctx.deskScriptHex.toLowerCase()
  ) {
    return fail("invalid user key");
  }

  const maxBuilderFeeBps = ctx.maxBuilderFeeBps ?? ctx.quoteLimits.maxBuilderFeeBps ?? DEFAULT_MAX_BUILDER_FEE_BPS;
  if (message.builder) {
    if (
      !Number.isInteger(message.builder.fee_bps) ||
      message.builder.fee_bps < 1 ||
      message.builder.fee_bps > maxBuilderFeeBps
    ) {
      return fail("builder fee");
    }
    const oraclePk = ctx.getOracle().pubkey ?? "";
    const okScript = validateBuilderScript(
      message.builder.pk_script,
      [ctx.deskPkHex, ctx.backupPubkeyHex, oraclePk, bytesToHex(xOnly(ctx.serverKey)), bytesToHex(xOnly(ctx.emulatorKey))],
      ctx.deskScriptHex,
    );
    if (!okScript) return fail("builder script");
  }

  // Validate every leg via single-leg `requestRefusal` + `negotiatePrograms` (`H1`).
  const legPrograms: string[] = [];
  for (const leg of message.legs) {
    const synthetic: import("../protocol/messages.ts").RfqRequest = {
      v: 1,
      type: "rfq_request",
      rfq_id: leg.rfq_id,
      pair: PAIR,
      amount_side: leg.side === 0 ? "from" : "to",
      amount: leg.amount,
      profile: {
        side: leg.side,
        kind: leg.kind,
        strike: leg.strike,
        limit: leg.limit,
        expiry: leg.expiry,
        user_pubkey: message.user_pubkey,
        user_pk_script: message.user_pk_script,
      },
      ...(message.supported_vault_programs ? { supported_vault_programs: message.supported_vault_programs } : {}),
    };
    const bad = requestRefusal(synthetic, now, { ...ctx.quoteLimits, maxBuilderFeeBps });
    if (bad) return fail(bad);
    const neg = negotiatePrograms({
      kind: leg.kind,
      requestedVaultPrograms: message.supported_vault_programs,
      deskVaultPrograms: ctx.deskVaultPrograms,
      deskIntentPrograms: ctx.deskIntentPrograms,
    });
    if (!neg) return fail("unsupported program");
    legPrograms.push(neg.vaultProgramId);
  }

  await ctx.refreshOracleStatus();
  const oracle = ctx.getOracle();
  if (oracle.keyMismatch || !oracle.pubkey || oracle.pubkey === ctx.backupPubkeyHex) {
    return fail(oracle.keyMismatch ? "oracle mismatch" : "oracle");
  }

  let tick: { cents: bigint; sources: string[] };
  try {
    tick = await ctx.fetchSpot();
  } catch {
    return fail("spot unavailable");
  }
  const priced = optionSpot({ oracle: oracle.spot, exchangeCents: tick.cents, now });
  if (!priced.ok) return fail(priced.reason);

  let points: SurfacePoint[] = [];
  if (ctx.volOverride == null) {
    try {
      points = await ctx.fetchSurface();
    } catch {
      return fail("deribit unavailable");
    }
  }

  // Quote each leg independently using conservative adverse spot (`M1`).
  const validUntil = now + QUOTE_TTL_S;
  const minExpiry = Math.min(...message.legs.map((l) => l.expiry));
  const maxExpiry = Math.max(...message.legs.map((l) => l.expiry));
  const deadline = Math.min(now + FILL_WINDOW_S, minExpiry - 60);
  if (deadline <= now) return fail("expiry too close");

  if (!validateUserKeys({
    userPubkey: message.user_pubkey,
    userPkScript: message.user_pk_script,
    deskPkHex: ctx.deskPkHex,
    deskScriptHex: ctx.deskScriptHex,
    oraclePubkey: oracle.pubkey,
    serverKey: ctx.serverKey,
    emulatorKey: ctx.emulatorKey,
    backupPubkeyHex: ctx.backupPubkeyHex,
  })) {
    return fail("invalid user key");
  }

  const userPkBytes = hexToBytes(message.user_pubkey);
  const deskPkBytes = hexToBytes(ctx.deskPkHex);
  const oraclePkBytes = hexToBytes(oracle.pubkey);
  const backupPkBytes = hexToBytes(ctx.backupPubkeyHex);

  const legDrafts: Array<{
    row: QuoteRow;
    vaultPkScript: Uint8Array;
    collateral: bigint;
    premium: bigint;
    side: QuoteRow["side"];
  }> = [];
  const vaultAddrs = new Set<string>();

  for (let i = 0; i < message.legs.length; i += 1) {
    const leg = message.legs[i]!;
    const programId = legPrograms[i]!;
    const collateral = BigInt(leg.amount);
    const years = Math.max(leg.expiry - now, 1) / YEAR;
    const vol = resolveVolForKind({
      kind: leg.kind,
      side: leg.side,
      strikeCents: leg.strike,
      limitCents: leg.limit,
      expiry: leg.expiry,
      now,
      points,
      volOverride: ctx.volOverride,
    });
    if (vol == null) return fail("unquotable");

    const { spotCents: evalSpot } = adverseOptionSpotAndFair({
      kind: leg.kind,
      side: leg.side,
      oracleCents: priced.cents,
      exchangeCents: tick.cents,
      strikeCents: leg.strike,
      limitCents: leg.limit,
      years,
      vol,
    });
    const quoted = quoteOptionPremium({
      kind: leg.kind,
      side: leg.side,
      collateral,
      spotCents: Number(evalSpot),
      strikeCents: leg.strike,
      limitCents: leg.limit,
      years,
      vol,
      spreadBps: ctx.spreadBps,
    });
    if (!quoted) return fail("unquotable");
    const badPrem = premiumRefusal(quoted.premiumSats, collateral, ctx.qMax);
    if (badPrem) return fail(badPrem);

    const writerPubkey = leg.side === 0 ? message.user_pubkey : ctx.deskPkHex;
    const writerPkScript = leg.side === 0 ? message.user_pk_script : ctx.deskScriptHex;
    const holderPubkey = leg.side === 0 ? ctx.deskPkHex : message.user_pubkey;
    const holderPkScript = leg.side === 0 ? ctx.deskScriptHex : message.user_pk_script;

    const bound = bindContracts({
      side: leg.side,
      kind: leg.kind,
      strike: BigInt(leg.strike),
      limit: BigInt(leg.limit),
      collateral,
      premium: quoted.premiumSats,
      expiry: BigInt(leg.expiry),
      deadline: BigInt(deadline),
      exit: BigInt(ctx.exitDelay),
      writerPk: leg.side === 0 ? userPkBytes : deskPkBytes,
      payoutKey: directPayoutKey(writerPubkey, writerPkScript),
      holderPk: leg.side === 0 ? deskPkBytes : userPkBytes,
      holderPayoutKey: directPayoutKey(holderPubkey, holderPkScript),
      oraclePk: oraclePkBytes,
      backupPk: backupPkBytes,
      voidAfter: BigInt(ctx.voidAfter),
      fallbackDelay: BigInt(ctx.fallbackDelay),
      finalExitDelay: BigInt(ctx.finalExitDelay),
      programId,
      serverKey: ctx.serverKey,
      emulatorKey: ctx.emulatorKey,
      hrp: ctx.hrp,
    });

    if (vaultAddrs.has(bound.vaultAddress)) return fail("duplicate leg");
    vaultAddrs.add(bound.vaultAddress);

    legDrafts.push({
      side: leg.side,
      collateral,
      premium: quoted.premiumSats,
      vaultPkScript: bound.vaultPkScript,
      row: {
        rfqId: leg.rfq_id,
        side: leg.side,
        kind: leg.kind,
        collateral: collateral.toString(),
        premium: quoted.premiumSats.toString(),
        strike: String(leg.strike),
        limit: String(leg.limit),
        expiry: leg.expiry,
        deadline,
        validUntil,
        exit: ctx.exitDelay,
        writerPubkey,
        writerPkScript,
        holderPubkey,
        holderPkScript,
        oraclePubkey: oracle.pubkey,
        backupPubkey: ctx.backupPubkeyHex,
        voidAfter: ctx.voidAfter,
        fallbackDelay: ctx.fallbackDelay,
        finalExitDelay: ctx.finalExitDelay,
        programId,
        intentProgramId: BATCH_OPTION_INTENT_V1_PROGRAM_ID,
        intentAddress: "", // populated after batch intent binding below
        vaultAddress: bound.vaultAddress,
        status: "open",
        batchId: message.batch_id,
        transport,
        createdAt: now,
        clientPubkey: callerKey,
      },
    });
  }

  const cashRes = computeBatchCashflow(
    legDrafts.map((d) => ({ side: d.side, collateral: d.collateral, premium: d.premium })),
    message.builder?.fee_bps ?? 0,
  );
  if (!cashRes.ok) return fail(cashRes.reason);
  const { flow } = cashRes;
  if (flow.userDeposit > ctx.qMax) return fail("amount");

  const boundBatch = bindBatchIntent({
    userPk: userPkBytes,
    userPkScript: hexToBytes(message.user_pk_script),
    userDeposit: flow.userDeposit,
    userPayout: flow.userPayout,
    legs: legDrafts.map((d) => ({ vaultPkScript: d.vaultPkScript, collateral: d.collateral })),
    deadline: BigInt(deadline),
    exit: BigInt(ctx.exitDelay),
    serverKey: ctx.serverKey,
    emulatorKey: ctx.emulatorKey,
    hrp: ctx.hrp,
  });

  const legRows = legDrafts.map((d) => ({ ...d.row, intentAddress: boundBatch.intentAddress }));
  const batchRow: BatchRow = {
    batchId: message.batch_id,
    legIds: legRows.map((r) => r.rfqId),
    userPubkey: message.user_pubkey,
    userPkScript: message.user_pk_script,
    intentProgramId: BATCH_OPTION_INTENT_V1_PROGRAM_ID,
    batchIntentAddress: boundBatch.intentAddress,
    userDeposit: flow.userDeposit.toString(),
    userPayout: flow.userPayout.toString(),
    deadline,
    validUntil,
    exit: ctx.exitDelay,
    ...(flow.builderFee > 0n && message.builder
      ? {
          builderPkScript: message.builder.pk_script,
          builderFee: flow.builderFee.toString(),
          builderFeeBps: message.builder.fee_bps,
        }
      : {}),
    status: "open",
    transport,
    createdAt: now,
    clientPubkey: callerKey,
  };

  const minFloatExpiry = minCoinExpiry(maxExpiry, now);
  const reserved = await reserveBatchQuote({
    mutex: ctx.holdMutex,
    book: ctx.book,
    batch: batchRow,
    legs: legRows,
    deskNeeds: flow.deskOutlay,
    from: callerKey,
    now: ctx.now,
    caps: ctx.caps,
    draining: ctx.isDraining,
    eligibleFloat: () => ctx.eligibleFloat(minFloatExpiry),
    refreshFloat: ctx.refreshFloat,
    inFlightIds: ctx.inFlightIds,
  });
  if (!reserved.ok) return fail(reserved.reason);

  try {
    await ctx.trackBatch(batchRow, legRows);
    await ctx.book.save();
  } catch {
    ctx.book.markBatch(batchRow.batchId, "expired");
    await ctx.book.save().catch(() => undefined);
    return fail("register");
  }

  ctx.onBatchQuoted?.(batchRow, legRows);
  return {
    ok: true,
    quote: buildBatchQuoteMessage(batchRow, legRows, ctx.deskPkHex),
    batch: batchRow,
    legs: legRows,
    replayed: false,
  };
}
