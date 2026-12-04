import {
  COLLATERAL_MAX,
  COLLATERAL_MIN,
  DUST_SATS,
  EXPIRY_GRID_S,
  OPTION_MAX_TENOR_S,
  OPTION_MIN_TENOR_S,
  OPTION_VAULT_V1_PROGRAM_ID,
  PAIR,
  PRICE_MAX,
  Q_MAX,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^[1-9][0-9]{0,15}$/;
const SCRIPT = /^5120[0-9a-f]{64}$/;

/**
 * Bilateral option RFQ request:
 * - side 0 (Earn / Covered Call writer): client locks `amount` (collateral) and asks desk for upfront premium (`amount_side: "from"`).
 * - side 1 (Protect / option buyer):     client wants `amount` (collateral) protected and asks desk for upfront premium (`amount_side: "to"`).
 */
export type OptionRequestProfile = {
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  user_pubkey: string;
  user_pk_script: string;
};

export type RequestProfile = OptionRequestProfile;

/**
 * Bilateral option quote:
 * - side 0: `from_amount = collateral`, `to_amount = premium`; solver is the holder.
 * - side 1: `from_amount = premium`,    `to_amount = collateral`; solver is the writer.
 */
export type OptionQuoteProfile = {
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  /** X-only pubkey of the oracle co-signing canonical fixings for OptionVault.settle. */
  oracle_pubkey: string;
  backup_pubkey: string;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  deadline: number;
  exit: number;
  intent_address: string;
  vault_address: string;
};

export type QuoteProfile = OptionQuoteProfile;

export type RfqRequest = {
  v: 1;
  type: "rfq_request";
  rfq_id: string;
  pair: typeof PAIR;
  amount_side: "from" | "to";
  /** Collateral notional in sats. */
  amount: string;
  profile: OptionRequestProfile;
};

export type RfqQuote = {
  v: 1;
  type: "rfq_quote";
  rfq_id: string;
  pair: typeof PAIR;
  /** Sats locked by the client in OptionIntent (collateral on side 0; premium on side 1). */
  from_amount: string;
  /** Sats delivered by the solver (premium on side 0; collateral on side 1). */
  to_amount: string;
  solver_pubkey: string;
  valid_until: number;
  profile: OptionQuoteProfile;
};

export type RfqRefusal = {
  v: 1;
  type: "rfq_refusal";
  rfq_id: string;
  reason: string;
};

export type RfqStatusRequest = {
  v: 1;
  type: "rfq_status_request";
  rfq_id: string;
};

export type RfqStatus = {
  v: 1;
  type: "rfq_status";
  rfq_id: string;
  status: "open" | "filled" | "expired";
  txid?: string;
};

/** A filled OptionVault, published in the clear via NIP-78 so any settler can settle or refund it. */
export type OptionPosition = {
  v: 1;
  type: "option_position";
  program_id: string;
  rfq_id: string;
  pair: typeof PAIR;
  side: OptionSide;
  kind: OptionKind;
  collateral: string;
  premium: string;
  strike: string;
  limit: string;
  expiry: number;
  exit: number;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  oracle_pubkey: string;
  backup_pubkey: string;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  vault_address: string;
  fill_txid: string;
};

export type Wire = RfqRequest | RfqQuote | RfqRefusal | RfqStatusRequest | RfqStatus;

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

function amount(value: unknown): value is string {
  return typeof value === "string" && AMOUNT.test(value);
}

function nonNegAmount(value: unknown): value is string {
  return typeof value === "string" && (value === "0" || AMOUNT.test(value));
}

function int(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function script(value: unknown): value is string {
  return typeof value === "string" && SCRIPT.test(value);
}

function address(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && value.length <= 120 && /^[a-z0-9]+$/.test(value);
}

function isOptionKind(value: unknown): value is OptionKind {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4;
}

function isOptionSide(value: unknown): value is OptionSide {
  return value === 0 || value === 1;
}

function validKindStrikeLimit(kind: OptionKind, strike: bigint, limit: bigint): boolean {
  if (strike <= 0n || strike > PRICE_MAX) return false;
  if (kind === 0 || kind === 1) return limit === 0n;
  if (kind === 2 || kind === 4) return limit > 0n && limit < strike;
  return limit > strike && limit <= PRICE_MAX;
}

export function parseWire(value: unknown): Wire | null {
  const body = record(value);
  if (!body || body.v !== 1 || typeof body.type !== "string") return null;
  if (body.type === "rfq_request") return parseRequest(body);
  if (body.type === "rfq_quote") return parseQuote(body);
  if (body.type === "rfq_refusal") return parseRefusal(body);
  if (body.type === "rfq_status_request") return parseStatusRequest(body);
  if (body.type === "rfq_status") return parseStatus(body);
  return null;
}

function parseRequest(body: Record<string, unknown>): RfqRequest | null {
  const profile = record(body.profile);
  if (!profile) return null;
  if (!hex64(body.rfq_id) || body.pair !== PAIR || !amount(body.amount)) return null;
  if (!isOptionSide(profile.side) || !isOptionKind(profile.kind)) return null;
  const expectedAmountSide = profile.side === 0 ? "from" : "to";
  if (body.amount_side !== expectedAmountSide) return null;
  if (!int(profile.strike, Number(PRICE_MAX)) || profile.strike <= 0) return null;
  if (!int(profile.limit, Number(PRICE_MAX))) return null;
  if (!validKindStrikeLimit(profile.kind, BigInt(profile.strike), BigInt(profile.limit))) return null;
  if (!int(profile.expiry, 4_000_000_000) || profile.expiry <= 1800) return null;
  if (!hex64(profile.user_pubkey) || !script(profile.user_pk_script)) return null;
  return {
    v: 1,
    type: "rfq_request",
    rfq_id: body.rfq_id,
    pair: PAIR,
    amount_side: expectedAmountSide,
    amount: body.amount,
    profile: {
      side: profile.side,
      kind: profile.kind,
      strike: profile.strike,
      limit: profile.limit,
      expiry: profile.expiry,
      user_pubkey: profile.user_pubkey,
      user_pk_script: profile.user_pk_script,
    },
  };
}

function bip68Delay(value: unknown, min: number): value is number {
  return int(value, 0xffff * 512) && value >= min && value > 0 && value % 512 === 0;
}

function parseQuote(body: Record<string, unknown>): RfqQuote | null {
  const profile = record(body.profile);
  if (!profile) return null;
  if (!hex64(body.rfq_id) || body.pair !== PAIR || !amount(body.from_amount) || !amount(body.to_amount)) return null;
  if (!hex64(body.solver_pubkey) || !int(body.valid_until, 4_000_000_000)) return null;
  if (!isOptionSide(profile.side) || !isOptionKind(profile.kind)) return null;
  if (!int(profile.strike, Number(PRICE_MAX)) || profile.strike <= 0) return null;
  if (!int(profile.limit, Number(PRICE_MAX))) return null;
  if (!validKindStrikeLimit(profile.kind, BigInt(profile.strike), BigInt(profile.limit))) return null;
  if (!int(profile.expiry, 4_000_000_000) || profile.expiry <= 1800) return null;
  if (!int(profile.deadline, 4_000_000_000) || !bip68Delay(profile.exit, 512)) return null;
  if (!address(profile.intent_address) || !address(profile.vault_address)) return null;
  if (!hex64(profile.writer_pubkey) || !script(profile.writer_pk_script)) return null;
  if (!hex64(profile.holder_pubkey) || !script(profile.holder_pk_script)) return null;
  if (!hex64(profile.oracle_pubkey)) return null;
  if (
    !hex64(profile.backup_pubkey) ||
    profile.backup_pubkey === profile.writer_pubkey ||
    profile.backup_pubkey === profile.holder_pubkey
  ) {
    return null;
  }
  if (!int(profile.void_after, 30 * 86_400) || profile.void_after <= 0) return null;
  if (!bip68Delay(profile.fallback_delay, profile.exit)) return null;
  if (!bip68Delay(profile.final_exit_delay, profile.fallback_delay + 512)) return null;
  return {
    v: 1,
    type: "rfq_quote",
    rfq_id: body.rfq_id,
    pair: PAIR,
    from_amount: body.from_amount,
    to_amount: body.to_amount,
    solver_pubkey: body.solver_pubkey,
    valid_until: body.valid_until,
    profile: {
      side: profile.side,
      kind: profile.kind,
      strike: profile.strike,
      limit: profile.limit,
      expiry: profile.expiry,
      writer_pubkey: profile.writer_pubkey,
      writer_pk_script: profile.writer_pk_script,
      holder_pubkey: profile.holder_pubkey,
      holder_pk_script: profile.holder_pk_script,
      oracle_pubkey: profile.oracle_pubkey,
      backup_pubkey: profile.backup_pubkey,
      void_after: profile.void_after,
      fallback_delay: profile.fallback_delay,
      final_exit_delay: profile.final_exit_delay,
      deadline: profile.deadline,
      exit: profile.exit,
      intent_address: profile.intent_address,
      vault_address: profile.vault_address,
    },
  };
}

function parseRefusal(body: Record<string, unknown>): RfqRefusal | null {
  if (!hex64(body.rfq_id) || typeof body.reason !== "string" || body.reason.length === 0 || body.reason.length > 160) {
    return null;
  }
  return { v: 1, type: "rfq_refusal", rfq_id: body.rfq_id, reason: body.reason };
}

function parseStatusRequest(body: Record<string, unknown>): RfqStatusRequest | null {
  if (!hex64(body.rfq_id)) return null;
  return { v: 1, type: "rfq_status_request", rfq_id: body.rfq_id };
}

const PROGRAM_ID = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function readProgramId(value: unknown): string | null {
  if (value === undefined) return OPTION_VAULT_V1_PROGRAM_ID;
  if (typeof value === "string" && PROGRAM_ID.test(value)) return value;
  return null;
}

export function parsePosition(value: unknown): OptionPosition | null {
  const body = record(value);
  if (!body || body.v !== 1 || body.type !== "option_position" || body.pair !== PAIR) return null;
  if (!hex64(body.rfq_id) || !isOptionSide(body.side) || !isOptionKind(body.kind)) return null;
  const program_id = readProgramId(body.program_id);
  if (!program_id) return null;
  if (program_id === OPTION_VAULT_V1_PROGRAM_ID && body.kind === 4) return null;
  if (!amount(body.collateral) || !amount(body.premium) || !amount(body.strike) || !nonNegAmount(body.limit)) return null;
  if (BigInt(body.collateral) <= DUST_SATS || BigInt(body.collateral) > Q_MAX) return null;
  if (BigInt(body.premium) <= DUST_SATS || BigInt(body.premium) >= BigInt(body.collateral)) return null;
  if (!validKindStrikeLimit(body.kind, BigInt(body.strike), BigInt(body.limit))) return null;
  if (!int(body.expiry, 4_000_000_000) || !int(body.exit, 4_000_000_000)) return null;
  if (!hex64(body.writer_pubkey) || !script(body.writer_pk_script)) return null;
  if (!hex64(body.holder_pubkey) || !script(body.holder_pk_script)) return null;
  if (!address(body.vault_address) || !hex64(body.fill_txid)) return null;
  if (!hex64(body.oracle_pubkey)) return null;
  if (
    !hex64(body.backup_pubkey) ||
    body.backup_pubkey.toLowerCase() === body.writer_pubkey.toLowerCase() ||
    body.backup_pubkey.toLowerCase() === body.holder_pubkey.toLowerCase()
  ) {
    return null;
  }
  if (!int(body.void_after, 30 * 86_400) || body.void_after <= 0) return null;
  if (!bip68Delay(body.fallback_delay, body.exit)) return null;
  if (!bip68Delay(body.final_exit_delay, body.fallback_delay + 512)) return null;
  return {
    v: 1,
    type: "option_position",
    program_id,
    rfq_id: body.rfq_id.toLowerCase(),
    pair: PAIR,
    side: body.side,
    kind: body.kind,
    collateral: body.collateral,
    premium: body.premium,
    strike: body.strike,
    limit: body.limit,
    expiry: body.expiry,
    exit: body.exit,
    writer_pubkey: body.writer_pubkey.toLowerCase(),
    writer_pk_script: body.writer_pk_script.toLowerCase(),
    holder_pubkey: body.holder_pubkey.toLowerCase(),
    holder_pk_script: body.holder_pk_script.toLowerCase(),
    oracle_pubkey: body.oracle_pubkey.toLowerCase(),
    backup_pubkey: body.backup_pubkey.toLowerCase(),
    void_after: body.void_after,
    fallback_delay: body.fallback_delay,
    final_exit_delay: body.final_exit_delay,
    vault_address: body.vault_address,
    fill_txid: body.fill_txid.toLowerCase(),
  };
}

function parseStatus(body: Record<string, unknown>): RfqStatus | null {
  if (!hex64(body.rfq_id)) return null;
  if (body.status !== "open" && body.status !== "filled" && body.status !== "expired") return null;
  if (body.txid !== undefined && !hex64(body.txid)) return null;
  return {
    v: 1,
    type: "rfq_status",
    rfq_id: body.rfq_id,
    status: body.status,
    ...(body.txid ? { txid: body.txid } : {}),
  };
}

/** `OptionVault` and `TokenizedPool` accept DIA samples with timestamp in `[expiry, expiry + 60]`. */
export const VAULT_EXPIRY_LAG = 60n;

export type QuoteLimits = {
  qMax?: bigint;
  collateralMin?: bigint;
  collateralMax?: bigint;
  minTenorS?: number;
  maxTenorS?: number;
  gridS?: number;
  allowedKinds?: readonly OptionKind[];
  allowedSides?: readonly OptionSide[];
};

/** Why a parsed request is not quotable. Empty string means the desk may price it. */
export function requestRefusal(message: RfqRequest, now: number, limits?: QuoteLimits): string {
  const p = message.profile;
  const collateral = BigInt(message.amount);
  const min = limits?.collateralMin ?? COLLATERAL_MIN;
  const max = limits?.collateralMax ?? COLLATERAL_MAX;
  const qMax = limits?.qMax ?? Q_MAX;
  const effectiveMax = max < qMax ? max : qMax;
  if (collateral < min || collateral > effectiveMax) return "collateral";
  if (limits?.allowedSides && !limits.allowedSides.includes(p.side)) return "side";
  if (limits?.allowedKinds && !limits.allowedKinds.includes(p.kind)) return "kind";
  if (!validKindStrikeLimit(p.kind, BigInt(p.strike), BigInt(p.limit))) return "limit";
  const gridS = limits?.gridS ?? EXPIRY_GRID_S;
  const minTenorS = limits?.minTenorS ?? OPTION_MIN_TENOR_S;
  const maxTenorS = limits?.maxTenorS ?? OPTION_MAX_TENOR_S;
  if (p.expiry % gridS !== 0) return "expiry";
  if (p.expiry < now + minTenorS) return "expiry";
  if (p.expiry > now + maxTenorS) return "expiry";
  return "";
}

/** Validate a quoted premium against dust and vault collateral bounds. */
export function premiumRefusal(premium: bigint, collateral: bigint, qMax: bigint = Q_MAX): string {
  if (collateral <= DUST_SATS || collateral > qMax) return "collateral";
  if (premium <= DUST_SATS || premium >= collateral) return "premium";
  return "";
}
