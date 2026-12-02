import {
  arkade,
  asset,
  UnknownPacket,
  type CSVMultisigTapscript,
} from "@arkade-os/sdk";

import {
  DUST_SATS,
  EXPIRY_GRID_S,
  HASHPRICE_POSITION_PROGRAM_ID,
  PRICE_MAX,
  Q_MAX,
  SUPPORTED_TOKENIZED_POOL_PROGRAM_IDS,
  TOKENIZED_POOL_PROGRAM_ID,
  TOKENIZED_POOL_V1_PROGRAM_ID,
  type OptionKind,
} from "./constants.ts";
import {
  build,
  POOL_STATE_PACKET_TYPE,
  type Built,
  type Coin,
  type SignedSpend,
} from "./cospend.ts";
import { num2bin } from "./fixing.ts";
import {
  HASHPRICE_MAX,
  hashpriceLegPayoffs,
  type HashpriceRole,
} from "./hashprice.ts";
import { holderPayoff } from "./payoff.ts";

/**
 * Shell B (`TokenizedPool`) helpers:
 * - Public Nostr NIP-78 pool announcements (`PoolAnnouncement` + `parsePoolAnnouncement`)
 * - Off-chain Arkade covenant tx builders for `issue`, `burn`, and `redeem`
 * - Exact integer token payoff math mirroring `contracts/tokenized_pool.ark`
 */

const HEX64 = /^[0-9a-f]{64}$/;
const ASSET_ID_HEX = /^[0-9a-f]{68}$/;
const AMOUNT = /^[1-9][0-9]{0,15}$/;
const ADDRESS = /^[a-z0-9]{10,120}$/;

export const POOL_UNITS_MAX = 1_000_000n;

export type PoolAnnouncement = {
  v: 1;
  type: "tokenized_pool";
  program_id: (typeof SUPPORTED_TOKENIZED_POOL_PROGRAM_IDS)[number];
  pool_id: string;
  role: HashpriceRole;
  kind: OptionKind;
  days: number;
  strike: string;
  limit: string;
  collateral: string;
  expiry: number;
  operator_exit_delay: number;
  oracle_pubkey: string;
  pulse_key: string;
  ctrl_id: string;
  long_id: string;
  short_id: string;
  pool_address: string;
  genesis_txid: string;
  sats_per_ph_day: number;
  desk_pubkey: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validKindStrikeLimit(kind: OptionKind, strike: bigint, limit: bigint): boolean {
  if (strike <= 0n || strike > PRICE_MAX) return false;
  if (kind === 0 || kind === 1) return limit === 0n;
  if (kind === 2 || kind === 4) return limit > 0n && limit < strike;
  return limit > strike && limit <= PRICE_MAX;
}

export function parsePoolAnnouncement(value: unknown): PoolAnnouncement | null {
  const b = asRecord(value);
  if (!b || b.v !== 1 || b.type !== "tokenized_pool") return null;
  if (b.program_id !== TOKENIZED_POOL_PROGRAM_ID && b.program_id !== TOKENIZED_POOL_V1_PROGRAM_ID) return null;
  const program_id = b.program_id;
  if (typeof b.pool_id !== "string" || !/^[a-z0-9-]{4,80}$/.test(b.pool_id)) return null;
  if (b.role !== "protect" && b.role !== "exposure") return null;
  if (b.kind !== 0 && b.kind !== 1 && b.kind !== 2 && b.kind !== 3 && b.kind !== 4) return null;
  const kind = b.kind as OptionKind;
  if (program_id === TOKENIZED_POOL_V1_PROGRAM_ID && kind === 4) return null;
  if (typeof b.days !== "number" || !Number.isInteger(b.days) || b.days < 1 || b.days > 180) return null;
  if (typeof b.strike !== "string" || !AMOUNT.test(b.strike)) return null;
  if (typeof b.limit !== "string" || (b.limit !== "0" && !AMOUNT.test(b.limit))) return null;
  if (typeof b.collateral !== "string" || !AMOUNT.test(b.collateral)) return null;
  const strike = BigInt(b.strike);
  const limit = BigInt(b.limit);
  const collateral = BigInt(b.collateral);
  if (!validKindStrikeLimit(kind, strike, limit)) return null;
  if (collateral <= DUST_SATS || collateral > Q_MAX) return null;
  if (typeof b.expiry !== "number" || !Number.isSafeInteger(b.expiry) || b.expiry <= 1800 || b.expiry % EXPIRY_GRID_S !== 0) {
    return null;
  }
  if (typeof b.operator_exit_delay !== "number" || !Number.isSafeInteger(b.operator_exit_delay) || b.operator_exit_delay <= 0 || b.operator_exit_delay % 512 !== 0) {
    return null;
  }
  if (typeof b.oracle_pubkey !== "string" || !HEX64.test(b.oracle_pubkey)) return null;
  if (typeof b.pulse_key !== "string" || !HEX64.test(b.pulse_key)) return null;
  if (typeof b.desk_pubkey !== "string" || !HEX64.test(b.desk_pubkey)) return null;
  if (typeof b.ctrl_id !== "string" || !ASSET_ID_HEX.test(b.ctrl_id)) return null;
  if (typeof b.long_id !== "string" || !ASSET_ID_HEX.test(b.long_id)) return null;
  if (typeof b.short_id !== "string" || !ASSET_ID_HEX.test(b.short_id)) return null;
  if (b.ctrl_id === b.long_id || b.ctrl_id === b.short_id || b.long_id === b.short_id) return null;
  if (typeof b.pool_address !== "string" || !ADDRESS.test(b.pool_address)) return null;
  if (typeof b.genesis_txid !== "string" || !HEX64.test(b.genesis_txid)) return null;
  if (typeof b.sats_per_ph_day !== "number" || !Number.isFinite(b.sats_per_ph_day) || b.sats_per_ph_day <= 0) return null;

  return {
    v: 1,
    type: "tokenized_pool",
    program_id,
    pool_id: b.pool_id,
    role: b.role,
    kind,
    days: b.days,
    strike: b.strike,
    limit: b.limit,
    collateral: b.collateral,
    expiry: b.expiry,
    operator_exit_delay: b.operator_exit_delay,
    oracle_pubkey: b.oracle_pubkey,
    pulse_key: b.pulse_key,
    ctrl_id: b.ctrl_id,
    long_id: b.long_id,
    short_id: b.short_id,
    pool_address: b.pool_address,
    genesis_txid: b.genesis_txid,
    sats_per_ph_day: b.sats_per_ph_day,
    desk_pubkey: b.desk_pubkey,
  };
}

/** Exact integer per-unit LONG and SHORT token payouts at a given BTC/USD fixing in cents. */
export function poolTokenPayoffs(input: {
  kind: OptionKind;
  priceCents: bigint;
  strikeCents: bigint;
  limitCents: bigint;
  unitCollateral: bigint;
}): { longPay: bigint; shortPay: bigint } {
  const longPay = holderPayoff({
    kind: input.kind,
    price: input.priceCents,
    strike: input.strikeCents,
    limit: input.limitCents,
    collateral: input.unitCollateral,
  });
  return { longPay, shortPay: input.unitCollateral - longPay };
}

export type CoinAsset = { assetId: string; amount: bigint | number | string };

export function heldAssetAmount(
  coins: readonly { assets?: readonly CoinAsset[] }[],
  assetId: string,
): bigint {
  let total = 0n;
  for (const coin of coins) {
    for (const entry of coin.assets ?? []) {
      if (entry.assetId === assetId) total += BigInt(entry.amount);
    }
  }
  return total;
}

type ProgramScript = InstanceType<typeof arkade.ArkadeProgramScript>;

export type SignedAssetSpend = SignedSpend & {
  assets?: readonly CoinAsset[];
};

function assetInputsFor(spends: readonly SignedAssetSpend[], assetId: string, vinOffset: number) {
  const out: ReturnType<typeof asset.AssetInput.create>[] = [];
  let sum = 0n;
  spends.forEach((spend, idx) => {
    const amt = heldAssetAmount([spend], assetId);
    if (amt > 0n) {
      out.push(asset.AssetInput.create(vinOffset + idx, amt));
      sum += amt;
    }
  });
  return { inputs: out, sum };
}

/**
 * Build `TokenizedPool.issue(q)`:
 *   in 0: pool coin (`ctrlId`, value `poolIn`)
 *   in 1..: funding BTC inputs (`sum >= q * unitCollateral + DUST_SATS`)
 *   out 0: pool continuation (`poolIn + q * unitCollateral`, 1 `ctrlId`)
 *   out 1: minted tokens recipient (`DUST_SATS` carrier, `q` `longId` + `q` `shortId`)
 *   out 2 (optional): BTC change back to funder when `change > DUST_SATS`
 */
export function buildPoolIssue(input: {
  pool: { script: ProgramScript; coin: Coin };
  ctrlId: string;
  longId: string;
  shortId: string;
  unitCollateral: bigint;
  quantity: bigint;
  funding: SignedSpend[];
  recipientScript: Uint8Array;
  changeScript?: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.quantity <= 0n || input.quantity > POOL_UNITS_MAX) throw new Error("invalid quantity");
  if (input.funding.length === 0) throw new Error("funding inputs required");
  const added = input.quantity * input.unitCollateral;
  const fundTotal = input.funding.reduce((s, f) => s + BigInt(f.coin.value), 0n);
  if (fundTotal < added + DUST_SATS) throw new Error("funding short");
  const change = fundTotal - added - DUST_SATS;
  const poolOut = BigInt(input.pool.coin.value) + added;

  const outputs: { script: Uint8Array; amount: bigint }[] = change > DUST_SATS
    ? [
        { script: input.pool.script.pkScript, amount: poolOut },
        { script: input.recipientScript, amount: DUST_SATS },
        { script: input.changeScript ?? input.recipientScript, amount: change },
      ]
    : [
        { script: input.pool.script.pkScript, amount: poolOut },
        { script: input.recipientScript, amount: DUST_SATS + change },
      ];

  const ctrlGroup = asset.AssetGroup.create(
    asset.AssetId.fromString(input.ctrlId),
    null,
    [asset.AssetInput.create(0, 1n)],
    [asset.AssetOutput.create(0, 1n)],
    [],
  );
  const longGroup = asset.AssetGroup.create(
    asset.AssetId.fromString(input.longId),
    null,
    [],
    [asset.AssetOutput.create(1, input.quantity)],
    [],
  );
  const shortGroup = asset.AssetGroup.create(
    asset.AssetId.fromString(input.shortId),
    null,
    [],
    [asset.AssetOutput.create(1, input.quantity)],
    [],
  );

  return build(
    [
      {
        script: input.pool.script,
        fn: "issue",
        callArgs: { q: input.quantity },
        coin: input.pool.coin,
      },
      ...input.funding,
    ],
    outputs,
    [asset.Packet.create([ctrlGroup, longGroup, shortGroup])],
    input.checkpoint,
  );
}

/**
 * Build `TokenizedPool.burn(q)`:
 *   in 0: pool coin (`ctrlId`, value `poolIn >= DUST_SATS + q * unitCollateral`)
 *   in 1..: token inputs holding at least `q` `longId` and `q` `shortId`
 *   out 0: pool continuation (`poolIn - q * unitCollateral`, 1 `ctrlId`)
 *   out 1: recipient (`fundTotal + q * unitCollateral`, plus any leftover `longId`/`shortId`)
 */
export function buildPoolBurn(input: {
  pool: { script: ProgramScript; coin: Coin };
  ctrlId: string;
  longId: string;
  shortId: string;
  unitCollateral: bigint;
  quantity: bigint;
  tokenSpends: SignedAssetSpend[];
  recipientScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.quantity <= 0n || input.quantity > POOL_UNITS_MAX) throw new Error("invalid quantity");
  if (input.tokenSpends.length === 0) throw new Error("token inputs required");
  const returned = input.quantity * input.unitCollateral;
  const poolIn = BigInt(input.pool.coin.value);
  if (poolIn < DUST_SATS + returned) throw new Error("pool pot short");
  const fundTotal = input.tokenSpends.reduce((s, f) => s + BigInt(f.coin.value), 0n);

  const longIn = assetInputsFor(input.tokenSpends, input.longId, 1);
  const shortIn = assetInputsFor(input.tokenSpends, input.shortId, 1);
  if (longIn.sum < input.quantity) throw new Error("insufficient long tokens");
  if (shortIn.sum < input.quantity) throw new Error("insufficient short tokens");

  const longKeep = longIn.sum - input.quantity;
  const shortKeep = shortIn.sum - input.quantity;

  const groups = [
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.ctrlId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [asset.AssetOutput.create(0, 1n)],
      [],
    ),
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.longId),
      null,
      longIn.inputs,
      longKeep > 0n ? [asset.AssetOutput.create(1, longKeep)] : [],
      [],
    ),
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.shortId),
      null,
      shortIn.inputs,
      shortKeep > 0n ? [asset.AssetOutput.create(1, shortKeep)] : [],
      [],
    ),
  ];

  return build(
    [
      {
        script: input.pool.script,
        fn: "burn",
        callArgs: { q: input.quantity },
        coin: input.pool.coin,
      },
      ...input.tokenSpends,
    ],
    [
      { script: input.pool.script.pkScript, amount: poolIn - returned },
      { script: input.recipientScript, amount: fundTotal + returned },
    ],
    [asset.Packet.create(groups)],
    input.checkpoint,
  );
}

/**
 * Build `TokenizedPool.redeem(qLong, qShort)` against a settled pool coin carrying `STATE_PACKET (32)`.
 */
export function buildPoolRedeem(input: {
  pool: { script: ProgramScript; coin: Coin };
  kind: OptionKind;
  strikeCents: bigint;
  limitCents: bigint;
  unitCollateral: bigint;
  settledPriceCents: bigint;
  ctrlId: string;
  longId: string;
  shortId: string;
  qLong: bigint;
  qShort: bigint;
  tokenSpends: SignedAssetSpend[];
  recipientScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): { built: Built; payout: bigint } {
  if (input.qLong < 0n || input.qLong > POOL_UNITS_MAX) throw new Error("invalid qLong");
  if (input.qShort < 0n || input.qShort > POOL_UNITS_MAX) throw new Error("invalid qShort");
  if (input.qLong + input.qShort <= 0n) throw new Error("empty redeem");
  if (input.tokenSpends.length === 0) throw new Error("token inputs required");

  const { longPay, shortPay } = poolTokenPayoffs({
    kind: input.kind,
    priceCents: input.settledPriceCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    unitCollateral: input.unitCollateral,
  });
  const payout = input.qLong * longPay + input.qShort * shortPay;
  const poolIn = BigInt(input.pool.coin.value);
  if (poolIn < DUST_SATS + payout) throw new Error("pool pot short");

  const fundTotal = input.tokenSpends.reduce((s, f) => s + BigInt(f.coin.value), 0n);
  const longIn = assetInputsFor(input.tokenSpends, input.longId, 1);
  const shortIn = assetInputsFor(input.tokenSpends, input.shortId, 1);
  if (longIn.sum < input.qLong) throw new Error("insufficient long tokens");
  if (shortIn.sum < input.qShort) throw new Error("insufficient short tokens");

  const groups: ReturnType<typeof asset.AssetGroup.create>[] = [
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.ctrlId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [asset.AssetOutput.create(0, 1n)],
      [],
    ),
  ];

  if (longIn.sum > 0n) {
    const keep = longIn.sum - input.qLong;
    groups.push(asset.AssetGroup.create(
      asset.AssetId.fromString(input.longId),
      null,
      longIn.inputs,
      keep > 0n ? [asset.AssetOutput.create(1, keep)] : [],
      [],
    ));
  }
  if (shortIn.sum > 0n) {
    const keep = shortIn.sum - input.qShort;
    groups.push(asset.AssetGroup.create(
      asset.AssetId.fromString(input.shortId),
      null,
      shortIn.inputs,
      keep > 0n ? [asset.AssetOutput.create(1, keep)] : [],
      [],
    ));
  }

  const statePacket = new UnknownPacket(POOL_STATE_PACKET_TYPE, num2bin(input.settledPriceCents, 8));
  const built = build(
    [
      {
        script: input.pool.script,
        fn: "redeem",
        callArgs: { qLong: input.qLong, qShort: input.qShort },
        coin: input.pool.coin,
      },
      ...input.tokenSpends,
    ],
    [
      { script: input.pool.script.pkScript, amount: poolIn - payout },
      { script: input.recipientScript, amount: fundTotal + payout },
    ],
    [asset.Packet.create(groups), statePacket],
    input.checkpoint,
  );
  return { built, payout };
}

// ---------------------------------------------------------------------------
// Marco's BTC-denominated 4-leg HashpricePosition helpers
// ---------------------------------------------------------------------------

export type HashpricePositionAnnouncement = {
  v: 1;
  type: "hashprice_position";
  program_id: typeof HASHPRICE_POSITION_PROGRAM_ID;
  pool_id: string;
  days: number;
  start_block: number;
  end_block: number;
  collateral: string;
  strike: string;
  operator_exit_delay: number;
  oracle_pubkey: string;
  pulse_key: string;
  ctrl_id: string;
  long_call_id: string;
  short_call_id: string;
  long_put_id: string;
  short_put_id: string;
  pool_address: string;
  genesis_txid: string;
  sats_per_ph_day: number;
  desk_pubkey: string;
};

export function parseHashpriceAnnouncement(value: unknown): HashpricePositionAnnouncement | null {
  const b = asRecord(value);
  if (!b || b.v !== 1 || b.type !== "hashprice_position") return null;
  if (b.program_id !== HASHPRICE_POSITION_PROGRAM_ID) return null;
  if (typeof b.pool_id !== "string" || !/^[a-z0-9-]{4,80}$/.test(b.pool_id)) return null;
  if (typeof b.days !== "number" || !Number.isInteger(b.days) || b.days < 1 || b.days > 180) return null;
  if (typeof b.start_block !== "number" || !Number.isSafeInteger(b.start_block) || b.start_block < 0) return null;
  if (typeof b.end_block !== "number" || !Number.isSafeInteger(b.end_block) || b.end_block <= b.start_block) return null;
  if (typeof b.collateral !== "string" || !AMOUNT.test(b.collateral)) return null;
  if (typeof b.strike !== "string" || (b.strike !== "0" && !AMOUNT.test(b.strike))) return null;
  const collateral = BigInt(b.collateral);
  const strike = BigInt(b.strike);
  if (collateral <= DUST_SATS || collateral > HASHPRICE_MAX) return null;
  if (strike < 0n || strike > collateral) return null;
  if (typeof b.operator_exit_delay !== "number" || !Number.isSafeInteger(b.operator_exit_delay) || b.operator_exit_delay <= 0 || b.operator_exit_delay % 512 !== 0) {
    return null;
  }
  if (typeof b.oracle_pubkey !== "string" || !HEX64.test(b.oracle_pubkey)) return null;
  if (typeof b.pulse_key !== "string" || !HEX64.test(b.pulse_key)) return null;
  if (typeof b.desk_pubkey !== "string" || !HEX64.test(b.desk_pubkey)) return null;
  const assetIds = [b.ctrl_id, b.long_call_id, b.short_call_id, b.long_put_id, b.short_put_id];
  if (assetIds.some((id) => typeof id !== "string" || !ASSET_ID_HEX.test(id))) return null;
  if (new Set(assetIds as string[]).size !== 5) return null;
  if (typeof b.pool_address !== "string" || !ADDRESS.test(b.pool_address)) return null;
  if (typeof b.genesis_txid !== "string" || !HEX64.test(b.genesis_txid)) return null;
  if (typeof b.sats_per_ph_day !== "number" || !Number.isFinite(b.sats_per_ph_day) || b.sats_per_ph_day <= 0) return null;

  return {
    v: 1,
    type: "hashprice_position",
    program_id: HASHPRICE_POSITION_PROGRAM_ID,
    pool_id: b.pool_id,
    days: b.days,
    start_block: b.start_block,
    end_block: b.end_block,
    collateral: b.collateral,
    strike: b.strike,
    operator_exit_delay: b.operator_exit_delay,
    oracle_pubkey: b.oracle_pubkey,
    pulse_key: b.pulse_key,
    ctrl_id: b.ctrl_id as string,
    long_call_id: b.long_call_id as string,
    short_call_id: b.short_call_id as string,
    long_put_id: b.long_put_id as string,
    short_put_id: b.short_put_id as string,
    pool_address: b.pool_address,
    genesis_txid: b.genesis_txid,
    sats_per_ph_day: b.sats_per_ph_day,
    desk_pubkey: b.desk_pubkey,
  };
}

/**
 * Build `HashpricePosition.issue(q)`:
 *   in 0: pool coin (`ctrlId`, value `poolIn`)
 *   in 1..: funding BTC inputs (`sum >= q * collateral + DUST_SATS`)
 *   out 0: pool continuation (`poolIn + q * collateral`, 1 `ctrlId`)
 *   out 1: minted tokens recipient (`DUST_SATS` carrier, `q` of all 4 legs)
 *   out 2 (optional): BTC change back to funder when `change > DUST_SATS`
 */
export function buildHashpriceIssue(input: {
  pool: { script: ProgramScript; coin: Coin };
  ctrlId: string;
  longCallId: string;
  shortCallId: string;
  longPutId: string;
  shortPutId: string;
  collateral: bigint;
  quantity: bigint;
  funding: SignedSpend[];
  recipientScript: Uint8Array;
  changeScript?: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.quantity <= 0n || input.quantity > POOL_UNITS_MAX) throw new Error("invalid quantity");
  if (input.funding.length === 0) throw new Error("funding inputs required");
  const added = input.quantity * input.collateral;
  const fundTotal = input.funding.reduce((s, f) => s + BigInt(f.coin.value), 0n);
  if (fundTotal < added + DUST_SATS) throw new Error("funding short");
  const change = fundTotal - added - DUST_SATS;
  const poolOut = BigInt(input.pool.coin.value) + added;

  const outputs: { script: Uint8Array; amount: bigint }[] = change > DUST_SATS
    ? [
        { script: input.pool.script.pkScript, amount: poolOut },
        { script: input.recipientScript, amount: DUST_SATS },
        { script: input.changeScript ?? input.recipientScript, amount: change },
      ]
    : [
        { script: input.pool.script.pkScript, amount: poolOut },
        { script: input.recipientScript, amount: DUST_SATS + change },
      ];

  const groups = [
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.ctrlId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [asset.AssetOutput.create(0, 1n)],
      [],
    ),
    ...[input.longCallId, input.shortCallId, input.longPutId, input.shortPutId].map((legId) =>
      asset.AssetGroup.create(
        asset.AssetId.fromString(legId),
        null,
        [],
        [asset.AssetOutput.create(1, input.quantity)],
        [],
      ),
    ),
  ];

  return build(
    [
      {
        script: input.pool.script,
        fn: "issue",
        callArgs: { q: input.quantity },
        coin: input.pool.coin,
      },
      ...input.funding,
    ],
    outputs,
    [asset.Packet.create(groups)],
    input.checkpoint,
  );
}

/**
 * Build `HashpricePosition.burn(q)`: burns `q` of all 4 legs and returns `q * collateral` sats.
 */
export function buildHashpriceBurn(input: {
  pool: { script: ProgramScript; coin: Coin };
  ctrlId: string;
  longCallId: string;
  shortCallId: string;
  longPutId: string;
  shortPutId: string;
  collateral: bigint;
  quantity: bigint;
  tokenSpends: SignedAssetSpend[];
  recipientScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.quantity <= 0n || input.quantity > POOL_UNITS_MAX) throw new Error("invalid quantity");
  if (input.tokenSpends.length === 0) throw new Error("token inputs required");
  const returned = input.quantity * input.collateral;
  const poolIn = BigInt(input.pool.coin.value);
  if (poolIn < DUST_SATS + returned) throw new Error("pool pot short");
  const fundTotal = input.tokenSpends.reduce((s, f) => s + BigInt(f.coin.value), 0n);

  const legIds = [input.longCallId, input.shortCallId, input.longPutId, input.shortPutId];
  const groups: ReturnType<typeof asset.AssetGroup.create>[] = [
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.ctrlId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [asset.AssetOutput.create(0, 1n)],
      [],
    ),
  ];

  for (const legId of legIds) {
    const found = assetInputsFor(input.tokenSpends, legId, 1);
    if (found.sum < input.quantity) throw new Error(`insufficient leg tokens for ${legId}`);
    const keep = found.sum - input.quantity;
    groups.push(asset.AssetGroup.create(
      asset.AssetId.fromString(legId),
      null,
      found.inputs,
      keep > 0n ? [asset.AssetOutput.create(1, keep)] : [],
      [],
    ));
  }

  return build(
    [
      {
        script: input.pool.script,
        fn: "burn",
        callArgs: { q: input.quantity },
        coin: input.pool.coin,
      },
      ...input.tokenSpends,
    ],
    [
      { script: input.pool.script.pkScript, amount: poolIn - returned },
      { script: input.recipientScript, amount: fundTotal + returned },
    ],
    [asset.Packet.create(groups)],
    input.checkpoint,
  );
}

/**
 * Build `HashpricePosition.redeem(qLongCall, qShortCall, qLongPut, qShortPut)` against a
 * settled pool coin carrying `STATE_PACKET (32)`.
 */
export function buildHashpriceRedeem(input: {
  pool: { script: ProgramScript; coin: Coin };
  collateral: bigint;
  strike: bigint;
  settledHashprice: bigint;
  ctrlId: string;
  longCallId: string;
  shortCallId: string;
  longPutId: string;
  shortPutId: string;
  qLongCall: bigint;
  qShortCall: bigint;
  qLongPut: bigint;
  qShortPut: bigint;
  tokenSpends: SignedAssetSpend[];
  recipientScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): { built: Built; payout: bigint } {
  const qs = [input.qLongCall, input.qShortCall, input.qLongPut, input.qShortPut];
  if (qs.some((q) => q < 0n || q > POOL_UNITS_MAX)) throw new Error("invalid leg quantity");
  if (input.qLongCall + input.qShortCall + input.qLongPut + input.qShortPut <= 0n) throw new Error("empty redeem");
  if (input.tokenSpends.length === 0) throw new Error("token inputs required");

  const per = hashpriceLegPayoffs({
    collateral: input.collateral,
    strike: input.strike,
    hashprice: input.settledHashprice,
  });
  const payout =
    input.qLongCall * per.longCall +
    input.qShortCall * per.shortCall +
    input.qLongPut * per.longPut +
    input.qShortPut * per.shortPut;

  const poolIn = BigInt(input.pool.coin.value);
  if (poolIn < DUST_SATS + payout) throw new Error("pool pot short");
  const fundTotal = input.tokenSpends.reduce((s, f) => s + BigInt(f.coin.value), 0n);

  const pairs: Array<[string, bigint]> = [
    [input.longCallId, input.qLongCall],
    [input.shortCallId, input.qShortCall],
    [input.longPutId, input.qLongPut],
    [input.shortPutId, input.qShortPut],
  ];

  const groups: ReturnType<typeof asset.AssetGroup.create>[] = [
    asset.AssetGroup.create(
      asset.AssetId.fromString(input.ctrlId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [asset.AssetOutput.create(0, 1n)],
      [],
    ),
  ];

  for (const [legId, burnQty] of pairs) {
    const found = assetInputsFor(input.tokenSpends, legId, 1);
    if (found.sum < burnQty) throw new Error(`insufficient leg tokens for ${legId}`);
    if (found.sum > 0n) {
      const keep = found.sum - burnQty;
      groups.push(asset.AssetGroup.create(
        asset.AssetId.fromString(legId),
        null,
        found.inputs,
        keep > 0n ? [asset.AssetOutput.create(1, keep)] : [],
        [],
      ));
    }
  }

  const statePacket = new UnknownPacket(POOL_STATE_PACKET_TYPE, num2bin(input.settledHashprice, 8));
  const built = build(
    [
      {
        script: input.pool.script,
        fn: "redeem",
        callArgs: {
          qLongCall: input.qLongCall,
          qShortCall: input.qShortCall,
          qLongPut: input.qLongPut,
          qShortPut: input.qShortPut,
        },
        coin: input.pool.coin,
      },
      ...input.tokenSpends,
    ],
    [
      { script: input.pool.script.pkScript, amount: poolIn - payout },
      { script: input.recipientScript, amount: fundTotal + payout },
    ],
    [asset.Packet.create(groups), statePacket],
    input.checkpoint,
  );
  return { built, payout };
}
