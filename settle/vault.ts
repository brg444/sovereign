import { arkade, Transaction, type CSVMultisigTapscript, type EmulatorProvider } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import {
  bindHashpricePosition,
  bindTokenizedPool,
  type HashpricePositionTerms,
  type PoolTerms,
} from "../protocol/contracts.ts";
import {
  buildHashpriceSettle,
  buildPoolSettle,
  hashpriceSettledSats,
  poolSettledPriceCents,
  submit,
} from "../protocol/cospend.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { hashpricePositionProgram } from "../protocol/programs.ts";
import type { HashpriceAttestation, OracleFixing } from "./oracle.ts";
import type { Chain, ChainCoin } from "./option-vault.ts";

export {
  reboardOptionVault,
  refundOptionQuote,
  settleOptionQuote,
  type Chain,
  type ChainCoin,
  type RefundOutcome,
  type SettleOutcome,
} from "./option-vault.ts";

function spent(coin: ChainCoin): boolean {
  return Boolean(coin.isSpent) || Boolean(coin.spentBy) || Boolean(coin.isUnrolled);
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
