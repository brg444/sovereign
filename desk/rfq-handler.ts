import {
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DUST_SATS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  PAIR,
  QUOTE_TTL_S,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindContracts, p2trOutputKey, parseXOnlyPubkey, type Terms } from "../protocol/contracts.ts";
import { optionVol, type SurfacePoint } from "../protocol/deribit.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { isCallLikeKind } from "../protocol/kinds.ts";
import {
  negotiatePrograms,
  premiumRefusal,
  requestRefusal,
  type QuoteLimits,
  type RfqQuote,
  type RfqRequest,
} from "../protocol/messages.ts";
import { quoteOptionPremium } from "../protocol/pricing.ts";
import type { OracleLatest } from "../settle/oracle.ts";
import type { Book, Caps, QuoteRow, RfqTransportKind } from "./book.ts";
import { adverseOptionSpotAndFair, minCoinExpiry, optionSpot } from "./guards.ts";
import { openQuoteCapRefusal, reserveQuote, type AsyncMutex, type RfqLimiter } from "./rate-limit.ts";

const YEAR = 365 * 24 * 60 * 60;

export type RfqOutcome =
  | { ok: true; quote: RfqQuote; row: QuoteRow; replayed: boolean }
  | { ok: false; reason: string; httpStatus: number };

export function refusalHttpStatus(reason: string): number {
  switch (reason) {
    case "rate limit":
    case "too many open quotes":
    case "desk busy":
      return 429;
    case "rfq_id used":
      return 409;
    case "draining":
    case "oracle":
    case "oracle mismatch":
    case "oracle stale":
    case "spot unavailable":
    case "deribit unavailable":
    case "price basis":
    case "float short":
    case "exposure":
    case "register":
      return 503;
    default:
      return 400;
  }
}

export function resolveVolForKind(input: {
  kind: OptionKind;
  side: OptionSide;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  points: SurfacePoint[];
  volOverride: number | null;
}): number | null {
  if (input.volOverride != null) return input.volOverride;
  if (input.kind === 6) {
    const pVol = optionVol({
      points: input.points,
      strikeUsd: input.strikeCents / 100,
      expiry: input.expiry,
      call: false,
      now: input.now,
    });
    const cVol = optionVol({
      points: input.points,
      strikeUsd: input.limitCents / 100,
      expiry: input.expiry,
      call: true,
      now: input.now,
    });
    if (pVol != null && cVol != null) return input.side === 0 ? Math.min(pVol, cVol) : Math.max(pVol, cVol);
    return pVol ?? cVol;
  }
  return optionVol({
    points: input.points,
    strikeUsd: input.strikeCents / 100,
    expiry: input.expiry,
    call: isCallLikeKind(input.kind),
    now: input.now,
  });
}

export function computeBuilderFeeSats(input: {
  side: OptionSide;
  vaultPremium: bigint;
  collateral: bigint;
  feeBps: number;
  maxFeeBps: number;
  qMax: bigint;
}): { ok: true; feeSats: bigint; intentPremium: bigint } | { ok: false; reason: string } {
  if (!Number.isInteger(input.feeBps) || input.feeBps < 1 || input.feeBps > input.maxFeeBps) {
    return { ok: false, reason: "builder fee" };
  }
  const feeSats = (input.vaultPremium * BigInt(input.feeBps)) / 10_000n;
  if (feeSats <= DUST_SATS) return { ok: false, reason: "builder fee" };
  if (input.side === 0) {
    const intentPremium = input.vaultPremium - feeSats;
    if (intentPremium <= DUST_SATS) return { ok: false, reason: "builder fee" };
    return { ok: true, feeSats, intentPremium };
  }
  const intentPremium = input.vaultPremium + feeSats;
  if (intentPremium >= input.collateral || intentPremium > input.qMax) {
    return { ok: false, reason: "builder fee" };
  }
  return { ok: true, feeSats, intentPremium };
}

/** Validate that a caller's x-only pubkey and canonical P2TR payout script are on-curve and do not alias desk/system keys. */
export function validateUserKeys(input: {
  userPubkey: string;
  userPkScript: string;
  deskPkHex: string;
  deskScriptHex: string;
  oraclePubkey: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPubkeyHex?: string;
}): boolean {
  const userPk = input.userPubkey.toLowerCase();
  const parsedUserPk = parseXOnlyPubkey(userPk);
  const parsedUserOutput = p2trOutputKey(input.userPkScript);
  if (!parsedUserPk || !parsedUserOutput) return false;
  if (!parseXOnlyPubkey(bytesToHex(parsedUserOutput))) return false;
  const serverPkHex = bytesToHex(xOnly(input.serverKey)).toLowerCase();
  const emulatorPkHex = bytesToHex(xOnly(input.emulatorKey)).toLowerCase();
  if (
    userPk === input.deskPkHex.toLowerCase()
    || userPk === input.oraclePubkey.toLowerCase()
    || userPk === serverPkHex
    || userPk === emulatorPkHex
    || (input.backupPubkeyHex && userPk === input.backupPubkeyHex.toLowerCase())
    || input.userPkScript.toLowerCase() === input.deskScriptHex.toLowerCase()
  ) {
    return false;
  }
  return true;
}

export function validateBuilderScript(
  pkScript: string,
  forbiddenKeys: readonly string[],
  deskScriptHex: string,
): boolean {
  const outKey = p2trOutputKey(pkScript);
  if (!outKey) return false;
  const outHex = bytesToHex(outKey);
  if (!parseXOnlyPubkey(outHex)) return false;
  if (pkScript.toLowerCase() === deskScriptHex.toLowerCase()) return false;
  if (forbiddenKeys.some((k) => k && k.toLowerCase() === outHex)) return false;
  return true;
}

export function buildQuoteMessage(row: QuoteRow, deskPkHex: string, termsFor: (row: QuoteRow) => Terms): RfqQuote {
  const bound = bindContracts(termsFor(row));
  const vaultPremium = BigInt(row.premium);
  const feeSats = row.builderFee ? BigInt(row.builderFee) : 0n;
  const intentPremium = feeSats > 0n
    ? (row.side === 0 ? vaultPremium - feeSats : vaultPremium + feeSats)
    : vaultPremium;
  return {
    v: 1,
    type: "rfq_quote",
    rfq_id: row.rfqId,
    pair: PAIR,
    from_amount: row.side === 0 ? row.collateral : intentPremium.toString(),
    to_amount: row.side === 0 ? intentPremium.toString() : row.collateral,
    ...(feeSats > 0n ? { vault_premium: row.premium } : {}),
    solver_pubkey: deskPkHex,
    valid_until: row.validUntil,
    vault_program_id: row.programId ?? OPTION_VAULT_V2_PROGRAM_ID,
    intent_program_id: row.intentProgramId ?? OPTION_INTENT_V1_PROGRAM_ID,
    ...(feeSats > 0n && row.builderPkScript && row.builderFeeBps
      ? {
          builder: {
            fee_bps: row.builderFeeBps,
            fee_sats: feeSats.toString(),
            pk_script: row.builderPkScript,
          },
        }
      : {}),
    profile: {
      side: row.side,
      kind: row.kind,
      strike: Number(row.strike),
      limit: Number(row.limit),
      expiry: row.expiry,
      writer_pubkey: row.writerPubkey,
      writer_pk_script: bytesToHex(bound.writerPkScript),
      holder_pubkey: row.holderPubkey,
      holder_pk_script: bytesToHex(bound.holderPkScript),
      oracle_pubkey: row.oraclePubkey,
      backup_pubkey: row.backupPubkey,
      void_after: row.voidAfter,
      fallback_delay: row.fallbackDelay,
      final_exit_delay: row.finalExitDelay,
      deadline: row.deadline,
      exit: row.exit,
      intent_address: row.intentAddress,
      vault_address: row.vaultAddress,
    },
  };
}

export type RfqHandlerContext = {
  now: () => number;
  book: Book;
  holdMutex: AsyncMutex;
  caps: Caps;
  quoteLimits: QuoteLimits;
  qMax: bigint;
  spreadBps: number;
  maxBuilderFeeBps?: number;
  volOverride: number | null;
  deskPkHex: string;
  deskScriptHex: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPubkeyHex: string;
  exitDelay: number;
  voidAfter: number;
  fallbackDelay: number;
  finalExitDelay: number;
  deskVaultPrograms: readonly string[];
  deskIntentPrograms?: readonly string[];
  inFlightIds?: ReadonlySet<string>;
  isDraining: () => boolean;
  limiterFor: (transport: RfqTransportKind) => RfqLimiter;
  getOracle: () => { pubkey: string | null; keyMismatch: boolean; spot: OracleLatest | null };
  refreshOracleStatus: () => Promise<void>;
  fetchSpot: () => Promise<{ cents: bigint; sources: string[] }>;
  fetchSurface: () => Promise<SurfacePoint[]>;
  eligibleFloat: (minExpiryS: number) => bigint;
  refreshFloat: () => Promise<void>;
  termsFor: (row: QuoteRow) => Terms;
  track: (row: QuoteRow) => Promise<void>;
  onQuoted?: (row: QuoteRow) => void;
};

/**
 * Transport-agnostic single-leg RFQ handler shared by Nostr NIP-44 and REST `POST /api/v1/rfq`.
 * Enforces separate per-transport rate limiters, version negotiation, builder fee bounds,
 * and B1 unfunded soft budgets without letting unpaid quotes consume hard exposure caps.
 */
export async function processRfqRequest(
  ctx: RfqHandlerContext,
  message: RfqRequest,
  callerKey: string,
  transport: RfqTransportKind,
): Promise<RfqOutcome> {
  const fail = (reason: string): RfqOutcome => ({ ok: false, reason, httpStatus: refusalHttpStatus(reason) });
  const now = ctx.now();

  const existing = ctx.book.get(message.rfq_id);
  if (existing && existing.status === "open" && existing.clientPubkey === callerKey && existing.deadline > now) {
    return {
      ok: true,
      quote: buildQuoteMessage(existing, ctx.deskPkHex, ctx.termsFor),
      row: existing,
      replayed: true,
    };
  }
  if (ctx.isDraining()) return fail("draining");
  if (!ctx.limiterFor(transport).allow(callerKey)) return fail("rate limit");
  if (ctx.book.hasUsed(message.rfq_id)) return fail("rfq_id used");

  const capRefusal = openQuoteCapRefusal(ctx.book.list(), callerKey, now, {
    transport,
    userPkScript: message.profile.user_pk_script,
  });
  if (capRefusal) return fail(capRefusal);

  const maxBuilderFeeBps = ctx.maxBuilderFeeBps ?? ctx.quoteLimits.maxBuilderFeeBps ?? DEFAULT_MAX_BUILDER_FEE_BPS;
  const badReq = requestRefusal(message, now, { ...ctx.quoteLimits, maxBuilderFeeBps });
  if (badReq) return fail(badReq);

  const negotiated = negotiatePrograms({
    kind: message.profile.kind,
    requestedVaultPrograms: message.supported_vault_programs,
    requestedIntentPrograms: message.supported_intent_programs,
    deskVaultPrograms: ctx.deskVaultPrograms,
    deskIntentPrograms: ctx.deskIntentPrograms,
  });
  if (!negotiated) return fail("unsupported program");

  let oracle = ctx.getOracle();
  if (oracle.keyMismatch || !oracle.pubkey || oracle.pubkey === ctx.backupPubkeyHex) {
    return fail(oracle.keyMismatch ? "oracle mismatch" : "oracle");
  }
  await ctx.refreshOracleStatus();
  oracle = ctx.getOracle();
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

  const { side, kind, strike, limit, expiry } = message.profile;
  const collateral = BigInt(message.amount);
  const years = Math.max(expiry - now, 1) / YEAR;

  let points: SurfacePoint[] = [];
  if (ctx.volOverride == null) {
    try {
      points = await ctx.fetchSurface();
    } catch {
      return fail("deribit unavailable");
    }
  }
  const vol = resolveVolForKind({
    kind,
    side,
    strikeCents: strike,
    limitCents: limit,
    expiry,
    now,
    points,
    volOverride: ctx.volOverride,
  });
  if (vol == null) return fail("unquotable");

  const { spotCents: quoteSpot } = adverseOptionSpotAndFair({
    kind,
    side,
    oracleCents: priced.cents,
    exchangeCents: tick.cents,
    strikeCents: strike,
    limitCents: limit,
    years,
    vol,
  });

  const quoted = quoteOptionPremium({
    kind,
    side,
    collateral,
    spotCents: Number(quoteSpot),
    strikeCents: strike,
    limitCents: limit,
    years,
    vol,
    spreadBps: ctx.spreadBps,
  });
  if (!quoted) return fail("unquotable");

  const badPrem = premiumRefusal(quoted.premiumSats, collateral, ctx.qMax);
  if (badPrem) return fail(badPrem);

  const serverPkHex = bytesToHex(xOnly(ctx.serverKey));
  const emulatorPkHex = bytesToHex(xOnly(ctx.emulatorKey));
  if (!validateUserKeys({
    userPubkey: message.profile.user_pubkey,
    userPkScript: message.profile.user_pk_script,
    deskPkHex: ctx.deskPkHex,
    deskScriptHex: ctx.deskScriptHex,
    oraclePubkey: oracle.pubkey,
    serverKey: ctx.serverKey,
    emulatorKey: ctx.emulatorKey,
  })) {
    return fail("user script");
  }

  let builderFeeSats: bigint | undefined;
  let builderPkScript: string | undefined;
  let builderFeeBps: number | undefined;
  if (message.builder) {
    const forbidden = [ctx.deskPkHex, oracle.pubkey, serverPkHex, emulatorPkHex, ctx.backupPubkeyHex];
    if (!validateBuilderScript(message.builder.pk_script, forbidden, ctx.deskScriptHex)) {
      return fail("builder script");
    }
    const feeRes = computeBuilderFeeSats({
      side,
      vaultPremium: quoted.premiumSats,
      collateral,
      feeBps: message.builder.fee_bps,
      maxFeeBps: maxBuilderFeeBps,
      qMax: ctx.qMax,
    });
    if (!feeRes.ok) return fail(feeRes.reason);
    builderFeeSats = feeRes.feeSats;
    builderPkScript = message.builder.pk_script.toLowerCase();
    builderFeeBps = message.builder.fee_bps;
  }

  const writerPubkey = side === 0 ? message.profile.user_pubkey : ctx.deskPkHex;
  const writerPkScript = side === 0 ? message.profile.user_pk_script : ctx.deskScriptHex;
  const holderPubkey = side === 0 ? ctx.deskPkHex : message.profile.user_pubkey;
  const holderPkScript = side === 0 ? ctx.deskScriptHex : message.profile.user_pk_script;
  if (ctx.backupPubkeyHex === writerPubkey || ctx.backupPubkeyHex === holderPubkey) {
    return fail("backup key");
  }

  const minExpiry = minCoinExpiry(expiry, now);
  const row: QuoteRow = {
    rfqId: message.rfq_id,
    side,
    kind,
    collateral: collateral.toString(),
    premium: quoted.premiumSats.toString(),
    strike: String(strike),
    limit: String(limit),
    expiry,
    deadline: now + QUOTE_TTL_S,
    validUntil: now + QUOTE_TTL_S,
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
    programId: negotiated.vaultProgramId,
    intentProgramId: negotiated.intentProgramId,
    ...(builderFeeSats && builderPkScript && builderFeeBps
      ? {
          builderFee: builderFeeSats.toString(),
          builderPkScript,
          builderFeeBps,
        }
      : {}),
    transport,
    intentAddress: "",
    vaultAddress: "",
    status: "open",
    createdAt: now,
    clientPubkey: callerKey,
  };
  const bound = bindContracts(ctx.termsFor(row));
  if (bytesToHex(bound.userPkScript) !== message.profile.user_pk_script) return fail("user script");
  if (bytesToHex(bound.solverPkScript) !== ctx.deskScriptHex) return fail("desk script");
  row.intentAddress = bound.intentAddress;
  row.vaultAddress = bound.vaultAddress;

  const reserved = await reserveQuote({
    mutex: ctx.holdMutex,
    book: ctx.book,
    row,
    from: callerKey,
    now: ctx.now,
    caps: ctx.caps,
    draining: ctx.isDraining,
    eligibleFloat: () => ctx.eligibleFloat(minExpiry),
    refreshFloat: ctx.refreshFloat,
    inFlightIds: ctx.inFlightIds,
  });
  if (!reserved.ok) return fail(reserved.reason);

  await ctx.book.save();
  try {
    await ctx.track(row);
  } catch (err) {
    console.error("register", row.rfqId, err instanceof Error ? err.message : err);
    ctx.book.mark(row.rfqId, "expired");
    await ctx.book.save();
    return fail("register");
  }
  ctx.onQuoted?.(row);
  return {
    ok: true,
    quote: buildQuoteMessage(row, ctx.deskPkHex, ctx.termsFor),
    row,
    replayed: false,
  };
}
