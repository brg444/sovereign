import { arkade, asset, DefaultVtxo, networks, RestArkProvider } from "@arkade-os/sdk";

import {
  ARK_URL,
  DUST_SATS,
  EXIT,
  FALLBACK_DELAY,
  FINAL_EXIT_DELAY,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  Q_MAX,
  TOKENIZED_POOL_PROGRAM_ID,
  TOKENIZED_POOL_V1_PROGRAM_ID,
  VOID_AFTER,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";
import { bytesToHex, hexToBytes, xOnly } from "./hex.ts";
import { validatePayoffParams } from "./payoff.ts";
import { exitSequence, hashpricePositionProgram, intentProgram, optionVaultProgram, tokenizedPoolProgram } from "./programs.ts";

export type Terms = {
  /** 0 = client writes option (Earn / Covered Call); 1 = client holds option (Protect / Buy Put or Call). */
  side: OptionSide;
  /** 0 Covered Call / Discount Certificate, 1 Inverse Put, 2 Put Spread, 3 Call Spread, 4 Capped Inverse Put. */
  kind: OptionKind;
  strike: bigint;
  /** 0 for kinds 0 & 1; Protection Limit for kinds 2 & 4; Cap for kind 3. */
  limit: bigint;
  collateral: bigint;
  premium: bigint;
  expiry: bigint;
  deadline: bigint;
  exit: bigint;
  writerPk: Uint8Array;
  /** Optional raw Taproot output key for the writer's Arkade address. */
  payoutKey?: Uint8Array;
  holderPk: Uint8Array;
  /** Optional raw Taproot output key for the holder's Arkade address. */
  holderPayoutKey?: Uint8Array;
  /** X-only pubkey of the oracle co-signing canonical fixings for OptionVault.settle. */
  oraclePk: Uint8Array;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPk?: Uint8Array;
  voidAfter?: bigint;
  fallbackDelay?: bigint;
  finalExitDelay?: bigint;
  /** OptionVault program version (`SovereignOptionVaultV2` default; `SovereignOptionVaultV1` for legacy positions). */
  programId?: string;
  /** Bech32m address HRP ("ark" on Bitcoin mainnet, "tark" on Mutinynet/regtest). */
  hrp?: string;
};

export type Bound = {
  side: OptionSide;
  intentAddress: string;
  vaultAddress: string;
  writerPkScript: Uint8Array;
  holderPkScript: Uint8Array;
  /** The client's script (writer on side 0; holder on side 1). Intent cancels pay this. */
  userPkScript: Uint8Array;
  /** The desk's script (holder on side 0; writer on side 1). */
  solverPkScript: Uint8Array;
  vaultPkScript: Uint8Array;
  intentPkScript: Uint8Array;
  writerProgram: Uint8Array;
  holderProgram: Uint8Array;
  optionProgram: Uint8Array;
  intent: Record<string, bigint | Uint8Array>;
  vault: Record<string, bigint | Uint8Array>;
};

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

/** Arkd refuses a vtxo whose shortest exit leaf is under this delay. */
export async function assertServerExit(url = ARK_URL, expectedExit: bigint = EXIT) {
  const delay = BigInt((await new RestArkProvider(url).getInfo()).unilateralExitDelay);
  if (delay !== expectedExit) throw new Error(`server unilateralExitDelay is ${delay}; contracts use ${expectedExit}`);
}

export function payoutVtxo(pubKey: Uint8Array, serverKey: Uint8Array, exit: bigint = EXIT) {
  return new DefaultVtxo.Script({
    pubKey: xOnly(pubKey),
    serverPubKey: xOnly(serverKey),
    csvTimelock: { type: "seconds", value: exit },
  });
}

/** Taproot key of a pasted Arkade address, when the script is exactly that key. */
export function directPayoutKey(pubkey: string, pkScript: string): Uint8Array | undefined {
  let key: Uint8Array;
  let script: Uint8Array;
  try {
    key = xOnly(hexToBytes(pubkey));
    script = hexToBytes(pkScript);
  } catch {
    return undefined;
  }
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) return undefined;
  if (bytesToHex(script.subarray(2)) !== bytesToHex(key)) return undefined;
  return key;
}

/** Witness version 1. `program` is the 32-byte output key the contract compares. */
export function scriptArg(name: string, program: Uint8Array): Record<string, bigint | Uint8Array> {
  return { [`${name}.program`]: program, [`${name}.version`]: 1n };
}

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

export function directPayout(key: Uint8Array): { tweakedPublicKey: Uint8Array; pkScript: Uint8Array } {
  const tweakedPublicKey = xOnly(key);
  const pkScript = new Uint8Array(34);
  pkScript[0] = 0x51;
  pkScript[1] = 0x20;
  pkScript.set(tweakedPublicKey, 2);
  return { tweakedPublicKey, pkScript };
}

export function addressOf(
  script: { address: (hrp: string, server: Uint8Array) => { encode: () => string } },
  serverKey: Uint8Array,
  hrp: string = networks.mutinynet.hrp,
) {
  return script.address(hrp, xOnly(serverKey)).encode();
}

/**
 * Derive Shell A (`OptionVault` + `OptionIntent`) for one bilateral RFQ quote.
 * Supports both side 0 (Earn / Covered Call writer) and side 1 (Protect / option buyer).
 * Both the client and the desk call this; quotes whose addresses differ are refused.
 */
export function bindContracts(terms: Terms): Bound {
  const serverKey = xOnly(terms.serverKey);
  const writerPk = xOnly(terms.writerPk);
  const holderPk = xOnly(terms.holderPk);
  if (terms.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  if (terms.side !== 0 && terms.side !== 1) {
    throw new Error(`unsupported side ${terms.side}`);
  }
  validatePayoffParams({
    kind: terms.kind,
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
  });
  if (terms.premium <= DUST_SATS || terms.premium > Q_MAX) {
    throw new Error(`premium out of range: ${terms.premium}`);
  }
  if (!terms.oraclePk) {
    throw new Error("oraclePk is required for OptionVault");
  }
  const writer = terms.payoutKey ? directPayout(terms.payoutKey) : payoutVtxo(writerPk, serverKey, terms.exit);
  const holder = terms.holderPayoutKey ? directPayout(terms.holderPayoutKey) : payoutVtxo(holderPk, serverKey, terms.exit);
  const keys = { serverKey, emulatorKey: terms.emulatorKey };

  const voidAfter = terms.voidAfter ?? VOID_AFTER;
  const fallbackDelay = terms.fallbackDelay ?? FALLBACK_DELAY;
  const finalExitDelay = terms.finalExitDelay ?? FINAL_EXIT_DELAY;
  if (voidAfter <= 0n) throw new Error("voidAfter must be positive");
  if (fallbackDelay < terms.exit) throw new Error("fallbackDelay must be at least exit");
  if (finalExitDelay <= fallbackDelay) throw new Error("finalExitDelay must exceed fallbackDelay");
  const oraclePk = xOnly(terms.oraclePk);
  const backupPk = xOnly(terms.backupPk ?? terms.emulatorKey);

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    kind: BigInt(terms.kind),
    writerPk,
    holderPk,
    ...scriptArg("writerScript", writer.tweakedPublicKey),
    ...scriptArg("holderScript", holder.tweakedPublicKey),
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
    premium: terms.premium,
    expiry: terms.expiry,
    oraclePk,
    backupPk,
    voidAfter,
    fallbackDelay: exitSequence(fallbackDelay),
    finalExitDelay: exitSequence(finalExitDelay),
    server: serverKey,
  };
  const programId = terms.programId ?? OPTION_VAULT_PROGRAM_ID;
  if (programId === OPTION_VAULT_V1_PROGRAM_ID && terms.kind === 4) {
    throw new Error("kind 4 requires SovereignOptionVaultV2");
  }
  const vaultScript = new arkade.ArkadeProgramScript(optionVaultProgram(programId), vaultArgs, keys);

  const userPk = terms.side === 0 ? writerPk : holderPk;
  const user = terms.side === 0 ? writer : holder;
  const solver = terms.side === 0 ? holder : writer;

  const intentArgs: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...scriptArg("solverScript", solver.tweakedPublicKey),
    ...scriptArg("optionScript", vaultScript.tweakedPublicKey),
    side: BigInt(terms.side),
    collateral: terms.collateral,
    premium: terms.premium,
    deadline: terms.deadline,
    exit: exitSequence(terms.exit),
    server: serverKey,
  };
  const intentScript = new arkade.ArkadeProgramScript(intentProgram(), intentArgs, keys);

  const hrp = terms.hrp ?? networks.mutinynet.hrp;
  return {
    side: terms.side,
    intentAddress: addressOf(intentScript, serverKey, hrp),
    vaultAddress: addressOf(vaultScript, serverKey, hrp),
    writerPkScript: writer.pkScript,
    holderPkScript: holder.pkScript,
    userPkScript: user.pkScript,
    solverPkScript: solver.pkScript,
    vaultPkScript: vaultScript.pkScript,
    intentPkScript: intentScript.pkScript,
    writerProgram: writer.tweakedPublicKey,
    holderProgram: holder.tweakedPublicKey,
    optionProgram: vaultScript.tweakedPublicKey,
    intent: intentArgs,
    vault: vaultArgs,
  };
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
