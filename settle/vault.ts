import { arkade, Transaction, type CSVMultisigTapscript, type EmulatorProvider } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { VOID_AFTER } from "../protocol/constants.ts";
import {
  bindContracts,
  bindHashpricePosition,
  bindTokenizedPool,
  type HashpricePositionTerms,
  type PoolTerms,
  type Terms,
} from "../protocol/contracts.ts";
import {
  buildHashpriceSettle,
  buildOptionRefund,
  buildOptionSettle,
  buildPoolSettle,
  hashpriceSettledSats,
  poolSettledPriceCents,
  refundOutputs,
  submit,
} from "../protocol/cospend.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { settlePayouts } from "../protocol/payoff.ts";
import { hashpricePositionProgram, optionVaultProgram } from "../protocol/programs.ts";
import type { HashpriceAttestation, OracleFixing } from "./oracle.ts";

export type ChainCoin = {
  txid: string;
  vout: number;
  value: number | bigint;
  isSpent?: boolean;
  isUnrolled?: boolean;
  spentBy?: string;
  arkTxId?: string;
  settledBy?: string;
  assets?: readonly { assetId: string; amount: bigint | number }[];
};

export type Chain = {
  getVtxos(opts: { scripts: string[]; spendableOnly?: boolean; spentOnly?: boolean }): Promise<{ vtxos: ChainCoin[] }>;
  getVirtualTxs(txids: string[]): Promise<{ txs: string[] }>;
};

export type SettleOutcome =
  | { result: "waiting"; reason: "early" | "vault" }
  | { result: "unfixed" }
  | { result: "mismatch" }
  | {
    result: "settled";
    txid: string;
    price?: bigint;
    holder?: bigint;
    writer?: bigint;
  };

function spent(coin: ChainCoin): boolean {
  return Boolean(coin.isSpent) || Boolean(coin.spentBy) || Boolean(coin.isUnrolled);
}

function spendTxid(coin: ChainCoin | undefined): string {
  if (!coin) return "";
  return coin.arkTxId || coin.spentBy || (coin.isUnrolled ? coin.settledBy || "unrolled" : "");
}

function txOf(raw: string | undefined, id: string): Transaction | undefined {
  if (!raw) return undefined;
  try {
    const tx = Transaction.fromPSBT(base64.decode(raw));
    return tx.id === id ? tx : undefined;
  } catch {
    return undefined;
  }
}

function txById(raws: readonly string[], id: string): Transaction | undefined {
  for (const raw of raws) {
    const found = txOf(raw, id);
    if (found) return found;
  }
  return undefined;
}

/**
 * Settle one standalone Shell A `OptionVault` using a dual-signed fixing (DIA EIP-712 + oracle Schnorr).
 * Works across all 4 option kinds (Covered Call / Discount Certificate, Inverse Put, Put Spread, Call Spread).
 */
export async function settleOptionQuote(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  fillTxid?: string;
  terms: Terms;
  fixing: OracleFixing;
  now: number;
}): Promise<SettleOutcome> {
  if (env.now < Number(env.terms.expiry + FIX_EXPIRY_LAG)) return { result: "waiting", reason: "early" };
  if (BigInt(env.fixing.expiry) !== env.terms.expiry) return { result: "mismatch" };
  if (env.fixing.oraclePkHex !== bytesToHex(xOnly(env.terms.oraclePk))) return { result: "mismatch" };

  const bound = bindContracts(env.terms);
  const vaultScript = bytesToHex(bound.vaultPkScript);
  const live = await env.chain.getVtxos({ scripts: [vaultScript], spendableOnly: true });
  const page = live.vtxos ?? [];
  const vaults = page.filter((coin) => !spent(coin) && BigInt(coin.value) >= env.terms.collateral);
  if (!vaults.length) {
    const unrolled = spendTxid(page.find((coin) => coin.isUnrolled));
    if (unrolled) return { result: "settled", txid: unrolled };
    const history = await env.chain.getVtxos({ scripts: [vaultScript], spentOnly: true });
    const prior = history.vtxos ?? [];
    const gone = spendTxid(prior.find((coin) => coin.txid === env.fillTxid) ?? prior.find((coin) => spent(coin)));
    if (gone) return { result: "settled", txid: gone };
    return { result: "waiting", reason: "vault" };
  }
  const vaultCoin = vaults.find((coin) => coin.txid === env.fillTxid) ?? vaults[0]!;
  const raws = await env.chain.getVirtualTxs([vaultCoin.txid]);
  const vaultPrev = txById(raws.txs ?? [], vaultCoin.txid);
  if (!vaultPrev) return { result: "waiting", reason: "vault" };

  const price = env.fixing.cents;
  const locked = BigInt(vaultCoin.value);
  if (locked < env.terms.collateral) throw new Error("underfunded");

  const payouts = settlePayouts({
    kind: env.terms.kind,
    price,
    strike: env.terms.strike,
    limit: env.terms.limit,
    collateral: env.terms.collateral,
    locked,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
  });

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(env.terms.programId), bound.vault, {
    serverKey: env.serverKey,
    emulatorKey: env.emulatorKey,
  });
  const built = buildOptionSettle({
    vault: {
      script,
      coin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: vaultCoin.value, prevTx: vaultPrev.toBytes(true, true) },
    },
    fixing: {
      price: env.fixing.price,
      time: BigInt(env.fixing.time),
      nonce: env.fixing.nonce,
      intentExpiry: BigInt(env.fixing.intentExpiry),
      sig: env.fixing.sig,
      oracleSig: env.fixing.oracleSig,
    },
    payouts,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  const holderScript = bytesToHex(bound.holderPkScript);
  const writerScript = bytesToHex(bound.writerPkScript);
  let holder = 0n;
  let writer = 0n;
  for (const output of payouts) {
    const outScript = bytesToHex(output.script);
    if (outScript === holderScript) holder = output.amount;
    if (outScript === writerScript) writer = output.amount;
  }
  return {
    result: "settled",
    txid: submitted.txid,
    price,
    holder,
    writer,
  };
}

export type RefundOutcome =
  | { result: "waiting"; reason: "early" | "vault" }
  | { result: "spent"; txid: string }
  | { result: "refunded"; txid: string; holder: bigint; writer: bigint };

/**
 * Permissionless post-void-window refund for Shell A `OptionVault`.
 * Returns `premium` to `holderScript` and `locked - premium` to `writerScript`,
 * making both side 0 (Covered Call) and side 1 (Option Buyer) whole.
 */
export async function refundOptionQuote(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  terms: Terms;
  fillTxid?: string;
  now: number;
}): Promise<RefundOutcome> {
  const voidAfter = env.terms.voidAfter ?? VOID_AFTER;
  if (env.now < Number(env.terms.expiry + voidAfter)) return { result: "waiting", reason: "early" };
  const bound = bindContracts(env.terms);
  const vaultScriptHex = bytesToHex(bound.vaultPkScript);
  const live = await env.chain.getVtxos({ scripts: [vaultScriptHex], spendableOnly: true });
  const page = live.vtxos ?? [];
  const liveVault = page.filter((coin) => !spent(coin) && BigInt(coin.value) >= env.terms.premium);
  if (!liveVault.length) {
    const unrolled = spendTxid(page.find((coin) => coin.isUnrolled));
    if (unrolled) return { result: "spent", txid: unrolled };
    const history = await env.chain.getVtxos({ scripts: [vaultScriptHex], spentOnly: true });
    const gone = spendTxid(
      (history.vtxos ?? []).find((coin) => coin.txid === env.fillTxid) ?? (history.vtxos ?? []).find((coin) => spent(coin)),
    );
    if (gone) return { result: "spent", txid: gone };
    return { result: "waiting", reason: "vault" };
  }
  const vaultCoin = (env.fillTxid ? liveVault.find((coin) => coin.txid === env.fillTxid) : undefined) ?? liveVault[0]!;
  const raws = await env.chain.getVirtualTxs([vaultCoin.txid]);
  const vaultPrev = txById(raws.txs ?? [], vaultCoin.txid);
  if (!vaultPrev) return { result: "waiting", reason: "vault" };

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(env.terms.programId), bound.vault, {
    serverKey: env.serverKey,
    emulatorKey: env.emulatorKey,
  });
  const outs = refundOutputs(BigInt(vaultCoin.value), env.terms.premium, bound.holderPkScript, bound.writerPkScript);
  const built = buildOptionRefund({
    vault: {
      script,
      coin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: vaultCoin.value, prevTx: vaultPrev.toBytes(true, true) },
    },
    premium: env.terms.premium,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  const holderHex = bytesToHex(bound.holderPkScript);
  const writerHex = bytesToHex(bound.writerPkScript);
  let holder = 0n;
  let writer = 0n;
  for (const output of outs) {
    const hex = bytesToHex(output.script);
    if (hex === holderHex) holder = output.amount;
    if (hex === writerHex) writer = output.amount;
  }
  return { result: "refunded", txid: submitted.txid, holder, writer };
}

/** Reboard or renew an `OptionVault` into an offchain batch unchanged via its `reboard` leaf. */
export async function reboardOptionVault(env: {
  client: arkade.Arkade;
  terms: Terms;
  fillTxid?: string;
  signal?: AbortSignal;
}): Promise<{ result: "reboarded"; commitmentTxid: string; intentId: string } | { result: "missing" }> {
  const bound = bindContracts(env.terms);
  const contract = env.client.contract(optionVaultProgram(env.terms.programId), bound.vault);
  const scriptHex = bytesToHex(bound.vaultPkScript);
  const coins = env.client.indexer
    ? (await env.client.indexer.getVtxos({ scripts: [scriptHex] })).vtxos.filter((c) => !c.isSpent && !c.spentBy)
    : await contract.getUtxos();
  const target = (env.fillTxid ? coins.find((c) => c.txid === env.fillTxid) : undefined)
    ?? coins.find((c) => c.isUnrolled)
    ?? coins[0];
  if (!target) return { result: "missing" };
  const res = await arkade.renewProgramContractOutputs(
    env.client,
    [{ contract, coin: target, fn: "reboard" }],
    { signal: env.signal },
  );
  return { result: "reboarded", commitmentTxid: res.commitmentTxid, intentId: res.intentId };
}

/**
 * Settle a Shell B `TokenizedPool` using the exact same dual-signed `OracleFixing`.
 * Preserves the pool coin's `ctrlId` and locks the 8-byte USD-cents fixing into `STATE_PACKET (32)`.
 */
export async function settleTokenizedPool(env: {
  chain: Chain;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  terms: PoolTerms & { ctrlId: string };
  fixing: OracleFixing;
  now: number;
}): Promise<{ result: "waiting"; reason: "early" | "pool" } | { result: "mismatch" } | { result: "settled"; txid: string; price: bigint }> {
  if (env.now < Number(env.terms.expiry + FIX_EXPIRY_LAG)) return { result: "waiting", reason: "early" };
  if (BigInt(env.fixing.expiry) !== env.terms.expiry) return { result: "mismatch" };
  if (env.fixing.oraclePkHex !== bytesToHex(xOnly(env.terms.oraclePk))) return { result: "mismatch" };

  const bound = bindTokenizedPool(env.terms);
  const poolScriptHex = bytesToHex(bound.poolPkScript);
  const live = await env.chain.getVtxos({ scripts: [poolScriptHex], spendableOnly: true });
  const poolCoin = (live.vtxos ?? []).find(
    (coin) => !spent(coin) && (coin.assets ?? []).some((a) => a.assetId === env.terms.ctrlId && BigInt(a.amount) === 1n),
  );
  if (!poolCoin) return { result: "waiting", reason: "pool" };
  const raws = await env.chain.getVirtualTxs([poolCoin.txid]);
  const poolPrev = txById(raws.txs ?? [], poolCoin.txid);
  if (!poolPrev) return { result: "waiting", reason: "pool" };
  const already = poolSettledPriceCents(poolPrev);
  if (already !== null) return { result: "settled", txid: poolCoin.txid, price: already };

  const built = buildPoolSettle({
    pool: {
      script: bound.poolScript,
      coin: { txid: poolCoin.txid, vout: poolCoin.vout, value: poolCoin.value, prevTx: poolPrev.toBytes(true, true) },
    },
    ctrlId: env.terms.ctrlId,
    fixing: {
      price: env.fixing.price,
      time: BigInt(env.fixing.time),
      nonce: env.fixing.nonce,
      intentExpiry: BigInt(env.fixing.intentExpiry),
      sig: env.fixing.sig,
      oracleSig: env.fixing.oracleSig,
    },
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  return { result: "settled", txid: submitted.txid, price: env.fixing.cents };
}

/**
 * Settle Marco's 4-leg BTC-denominated `HashpricePosition` using a verified block-range attestation.
 * Preserves the pool coin's `ctrlId` and locks the 8-byte LE settled hashprice into `STATE_PACKET (32)`.
 */
export async function settleHashpricePosition(env: {
  chain: Chain;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  terms: HashpricePositionTerms & { ctrlId: string };
  attestation: HashpriceAttestation;
}): Promise<{ result: "waiting"; reason: "pool" } | { result: "mismatch" } | { result: "settled"; txid: string; hashprice: bigint }> {
  if (BigInt(env.attestation.startBlock) !== env.terms.startBlock || BigInt(env.attestation.endBlock) !== env.terms.endBlock) {
    return { result: "mismatch" };
  }
  if (env.attestation.oraclePkHex !== bytesToHex(xOnly(env.terms.oraclePk))) return { result: "mismatch" };

  const bound = bindHashpricePosition(env.terms);
  const poolScriptHex = bytesToHex(bound.poolPkScript);
  const live = await env.chain.getVtxos({ scripts: [poolScriptHex], spendableOnly: true });
  const poolCoin = (live.vtxos ?? []).find(
    (coin) => !spent(coin) && (coin.assets ?? []).some((a) => a.assetId === env.terms.ctrlId && BigInt(a.amount) === 1n),
  );
  if (!poolCoin) return { result: "waiting", reason: "pool" };
  const raws = await env.chain.getVirtualTxs([poolCoin.txid]);
  const poolPrev = txById(raws.txs ?? [], poolCoin.txid);
  if (!poolPrev) return { result: "waiting", reason: "pool" };
  const already = hashpriceSettledSats(poolPrev);
  if (already !== null) return { result: "settled", txid: poolCoin.txid, hashprice: already };

  const built = buildHashpriceSettle({
    pool: {
      script: bound.poolScript,
      coin: { txid: poolCoin.txid, vout: poolCoin.vout, value: poolCoin.value, prevTx: poolPrev.toBytes(true, true) },
    },
    ctrlId: env.terms.ctrlId,
    hashprice: env.attestation.hashprice,
    oracleSig: env.attestation.oracleSig,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  return { result: "settled", txid: submitted.txid, hashprice: env.attestation.hashprice };
}

/**
 * Reboard or renew an unsettled `HashpricePosition` carrier VTXO into a fresh offchain batch
 * via its permissionless `reboard` leaf, preserving its satoshi pot and 1-unit `ctrlId` asset.
 * Settled pools carrying `STATE_PACKET (32)` return `{ result: "settled" }` so packet 32 is
 * never dropped (delegate those to `executord`'s `reboard_hashprice_settled` template).
 */
export async function reboardHashpricePosition(env: {
  client: arkade.Arkade;
  terms: HashpricePositionTerms & { ctrlId: string };
  signal?: AbortSignal;
}): Promise<
  | { result: "reboarded"; commitmentTxid: string; intentId: string }
  | { result: "missing" }
  | { result: "settled" }
> {
  const bound = bindHashpricePosition(env.terms);
  const contract = env.client.contract(hashpricePositionProgram(), bound.pool);
  const scriptHex = bytesToHex(bound.poolPkScript);
  const coins = env.client.indexer
    ? (await env.client.indexer.getVtxos({ scripts: [scriptHex] })).vtxos.filter((c) => !c.isSpent && !c.spentBy)
    : await contract.getUtxos();
  const target = coins.find(
    (c) => (c.assets ?? []).some((a) => a.assetId === env.terms.ctrlId && BigInt(a.amount) === 1n),
  );
  if (!target) return { result: "missing" };
  if (env.client.indexer) {
    const raws = await env.client.indexer.getVirtualTxs([target.txid]);
    const prev = txById(raws.txs ?? [], target.txid);
    if (prev && hashpriceSettledSats(prev) !== null) return { result: "settled" };
  }
  const res = await arkade.renewProgramContractOutputs(
    env.client,
    [{ contract, coin: target, fn: "reboard" }],
    { signal: env.signal },
  );
  return { result: "reboarded", commitmentTxid: res.commitmentTxid, intentId: res.intentId };
}
