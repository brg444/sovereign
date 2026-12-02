import { DUST_SATS, PRICE_MAX, Q_MAX, type OptionKind } from "./constants.ts";

/**
 * Exact BigInt mirror of `contracts/payoffs.ark`.
 * All division truncates toward zero.
 */
export function validatePayoffParams(input: {
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): void {
  const { kind, strike, limit, collateral } = input;
  if (kind !== 0 && kind !== 1 && kind !== 2 && kind !== 3 && kind !== 4) {
    throw new Error(`unsupported kind ${kind}`);
  }
  if (strike <= 0n || strike > PRICE_MAX) {
    throw new Error(`strike out of range: ${strike}`);
  }
  if (collateral <= DUST_SATS || collateral > Q_MAX) {
    throw new Error(`collateral out of range: ${collateral}`);
  }
  if ((kind === 0 || kind === 1) && limit !== 0n) {
    throw new Error(`limit must be 0 for kind ${kind}`);
  }
  if ((kind === 2 || kind === 4) && (limit <= 0n || limit >= strike)) {
    throw new Error(`put limit must sit in (0, strike): ${limit}`);
  }
  if (kind === 3 && (limit <= strike || limit > PRICE_MAX)) {
    throw new Error(`call spread cap must sit in (strike, PRICE_MAX]: ${limit}`);
  }
}

export function holderPayoff(input: {
  kind: OptionKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): bigint {
  validatePayoffParams(input);
  const { kind, price: st, strike, limit, collateral } = input;
  if (st <= 0n || st > PRICE_MAX) {
    throw new Error(`settlement price out of range: ${st}`);
  }
  let ph = 0n;
  if (kind === 0) {
    if (st > strike) ph = (collateral * (st - strike)) / st;
  } else if (kind === 1) {
    if (st < strike) {
      ph = (collateral * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 2) {
    if (st <= limit) ph = collateral;
    else if (st < strike) ph = (collateral * (strike - st)) / (strike - limit);
  } else if (kind === 3) {
    if (st >= limit) ph = collateral;
    else if (st > strike) ph = (collateral * (st - strike)) / (limit - strike);
  } else if (kind === 4) {
    if (st <= limit) ph = collateral;
    else if (st < strike) {
      const notional = (collateral * limit) / (strike - limit);
      ph = (notional * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  }
  if (ph < 0n || ph > collateral) {
    throw new Error(`payoff out of bounds: ${ph}`);
  }
  return ph;
}

export type SettlementSplit =
  | { mode: "split"; holder: bigint; writer: bigint }
  | { mode: "writer"; holder: 0n; writer: bigint }
  | { mode: "holder"; holder: bigint; writer: 0n };

/** Dust-folded settlement split matching `OptionVault.settle`. */
export function settlementOutputs(holderAmount: bigint, locked: bigint): SettlementSplit {
  if (locked <= 0n) throw new Error("locked must be positive");
  const phPay = holderAmount > locked ? locked : holderAmount;
  const writerAmt = locked - phPay;
  if (phPay <= DUST_SATS) {
    return { mode: "writer", holder: 0n, writer: locked };
  }
  if (writerAmt <= DUST_SATS) {
    return { mode: "holder", holder: locked, writer: 0n };
  }
  return { mode: "split", holder: phPay, writer: writerAmt };
}

/** Exact output list matching `OptionVault.settle` across all 4 payoff kinds. */
export function settlePayouts(input: {
  kind: OptionKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  locked: bigint;
  holderScript: Uint8Array;
  writerScript: Uint8Array;
}): { script: Uint8Array; amount: bigint }[] {
  const ph = holderPayoff({
    kind: input.kind,
    price: input.price,
    strike: input.strike,
    limit: input.limit,
    collateral: input.collateral,
  });
  const split = settlementOutputs(ph, input.locked);
  if (split.mode === "writer") return [{ script: input.writerScript, amount: split.writer }];
  if (split.mode === "holder") return [{ script: input.holderScript, amount: split.holder }];
  return [
    { script: input.holderScript, amount: split.holder },
    { script: input.writerScript, amount: split.writer },
  ];
}

/**
 * Bitcoin Discount Certificate summary for a Covered Call (kind 0):
 * Client buys a Discount Certificate by committing `collateral - premium` net BTC
 * (or locking `collateral` and receiving `premium` upfront) and receives
 * `min(collateral, collateral * strike / st)` at expiry.
 */
export function discountCertificatePayoff(input: {
  collateral: bigint;
  strike: bigint;
  settlementPrice: bigint;
}): { holderPay: bigint; writerPay: bigint } {
  const holderPay = holderPayoff({
    kind: 0,
    price: input.settlementPrice,
    strike: input.strike,
    limit: 0n,
    collateral: input.collateral,
  });
  return { holderPay, writerPay: input.collateral - holderPay };
}
