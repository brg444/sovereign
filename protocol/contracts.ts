import { arkade, asset, networks } from "@arkade-os/sdk";

import {
  DUST_SATS,
  EXIT,
  TOKENIZED_POOL_PROGRAM_ID,
  TOKENIZED_POOL_V1_PROGRAM_ID,
  type OptionKind,
} from "./constants.ts";
import { xOnly } from "./hex.ts";
import { addressOf } from "./option-contracts.ts";
import { validatePayoffParams } from "./payoff.ts";
import { exitSequence, hashpricePositionProgram, tokenizedPoolProgram } from "./programs.ts";

export {
  addressOf,
  assertServerExit,
  bindContracts,
  directPayout,
  directPayoutKey,
  p2trOutputKey,
  parseXOnlyPubkey,
  payoutVtxo,
  scriptArg,
  type Bound,
  type Terms,
} from "./option-contracts.ts";

export type AssetRef = string | { txid: Uint8Array; gidx: bigint };

export type PoolTerms = {
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  expiry: bigint;
  oraclePk: Uint8Array;
  pulseKey: Uint8Array;
  ctrlId: AssetRef;
  longId: AssetRef;
  shortId: AssetRef;
  operatorExitDelay?: bigint;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  programId?: string;
  hrp?: string;
};

export type BoundPool = {
  poolAddress: string;
  poolPkScript: Uint8Array;
  poolProgram: Uint8Array;
  poolScript: InstanceType<typeof arkade.ArkadeProgramScript>;
  pool: Record<string, bigint | Uint8Array>;
};

export type HashpricePositionTerms = {
  startBlock: bigint;
  endBlock: bigint;
  collateral: bigint;
  strike: bigint;
  oraclePk: Uint8Array;
  pulseKey: Uint8Array;
  ctrlId: AssetRef;
  longCallId: AssetRef;
  shortCallId: AssetRef;
  longPutId: AssetRef;
  shortPutId: AssetRef;
  operatorExitDelay?: bigint;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  hrp?: string;
};

export type BoundHashpricePosition = BoundPool;

/** Parse a string Arkade AssetId into internal (byte-reversed) txid + group index. */
export function internalAssetId(ref: AssetRef): { txid: Uint8Array; gidx: bigint } {
  if (typeof ref !== "string") {
    if (ref.txid.length !== 32) throw new Error(`asset txid must be 32 bytes, got ${ref.txid.length}`);
    if (ref.gidx < 0n) throw new Error(`asset gidx must be non-negative, got ${ref.gidx}`);
    return { txid: Uint8Array.from(ref.txid), gidx: ref.gidx };
  }
  const parsed = asset.AssetId.fromString(ref);
  return {
    txid: Uint8Array.from(parsed.txid).reverse(),
    gidx: BigInt(parsed.groupIndex),
  };
}

export function assetArg(name: string, ref: AssetRef): Record<string, bigint | Uint8Array> {
  const { txid, gidx } = internalAssetId(ref);
  return { [`${name}.txid`]: txid, [`${name}.gidx`]: gidx };
}

/**
 * Derive Shell B (`TokenizedPool`) for a standardized 2-token benchmark series
 * (e.g., monthly Bitcoin Discount Certificate / Covered Call pool).
 */
export function bindTokenizedPool(terms: PoolTerms): BoundPool {
  const serverKey = xOnly(terms.serverKey);
  if (terms.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  validatePayoffParams({
    kind: terms.kind,
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
  });
  const oraclePk = xOnly(terms.oraclePk);
  const pulseKey = xOnly(terms.pulseKey);
  const operatorExitDelay = terms.operatorExitDelay ?? EXIT;
  const keys = { serverKey, emulatorKey: terms.emulatorKey };

  const poolArgs: Record<string, bigint | Uint8Array> = {
    kind: BigInt(terms.kind),
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
    expiry: terms.expiry,
    oraclePk,
    pulseKey,
    ...assetArg("ctrlId", terms.ctrlId),
    ...assetArg("longId", terms.longId),
    ...assetArg("shortId", terms.shortId),
    operatorExitDelay: exitSequence(operatorExitDelay),
    server: serverKey,
  };
  const programId = terms.programId ?? TOKENIZED_POOL_PROGRAM_ID;
  if (programId === TOKENIZED_POOL_V1_PROGRAM_ID && terms.kind === 4) {
    throw new Error("kind 4 requires SovereignTokenizedPoolV2");
  }
  const poolScript = new arkade.ArkadeProgramScript(tokenizedPoolProgram(programId), poolArgs, keys);
  const hrp = terms.hrp ?? networks.mutinynet.hrp;
  return {
    poolAddress: addressOf(poolScript, serverKey, hrp),
    poolPkScript: poolScript.pkScript,
    poolProgram: poolScript.tweakedPublicKey,
    poolScript,
    pool: poolArgs,
  };
}

const HASHPRICE_SATS_MAX = 1_000_000_000_000n;

/**
 * Derive Marco's 4-leg BTC-denominated `HashpricePosition` contract for one block range
 * (`startBlock..endBlock`) with collateral cap and strike in sats per 1 PH/s.
 */
export function bindHashpricePosition(terms: HashpricePositionTerms): BoundHashpricePosition {
  const serverKey = xOnly(terms.serverKey);
  if (terms.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  if (terms.startBlock < 0n || terms.endBlock <= terms.startBlock) {
    throw new Error(`invalid block range ${terms.startBlock}..${terms.endBlock}`);
  }
  if (terms.collateral <= DUST_SATS || terms.collateral > HASHPRICE_SATS_MAX) {
    throw new Error(`collateral out of range: ${terms.collateral}`);
  }
  if (terms.strike < 0n || terms.strike > terms.collateral) {
    throw new Error(`strike out of range: ${terms.strike}`);
  }
  const oraclePk = xOnly(terms.oraclePk);
  const pulseKey = xOnly(terms.pulseKey);
  const operatorExitDelay = terms.operatorExitDelay ?? EXIT;
  const keys = { serverKey, emulatorKey: terms.emulatorKey };

  const poolArgs: Record<string, bigint | Uint8Array> = {
    startBlock: terms.startBlock,
    endBlock: terms.endBlock,
    collateral: terms.collateral,
    strike: terms.strike,
    oraclePk,
    pulseKey,
    ...assetArg("ctrlId", terms.ctrlId),
    ...assetArg("longCallId", terms.longCallId),
    ...assetArg("shortCallId", terms.shortCallId),
    ...assetArg("longPutId", terms.longPutId),
    ...assetArg("shortPutId", terms.shortPutId),
    operatorExitDelay: exitSequence(operatorExitDelay),
    server: serverKey,
  };
  const poolScript = new arkade.ArkadeProgramScript(hashpricePositionProgram(), poolArgs, keys);
  const hrp = terms.hrp ?? networks.mutinynet.hrp;
  return {
    poolAddress: addressOf(poolScript, serverKey, hrp),
    poolPkScript: poolScript.pkScript,
    poolProgram: poolScript.tweakedPublicKey,
    poolScript,
    pool: poolArgs,
  };
}
