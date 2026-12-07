import { arkade, DefaultVtxo, type ArkTxInput } from "@arkade-os/sdk";

import {
  bindBatchIntent,
  buildBatchFillOutputs,
  classifyBatchIntent,
} from "../protocol/batch.ts";
import { DUST_SATS } from "../protocol/constants.ts";
import { bindContracts, type Terms } from "../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { psbtView } from "../protocol/intent-state.ts";
import { batchIntentProgram } from "../protocol/programs.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import type { BatchRow, QuoteRow } from "./book.ts";
import { selectFloat, type Coin, type OptionFillVerdict } from "./fill.ts";
import { finalizeDeskSpends, pendingOutpoints, settleEmulatorTx, type PendingArk } from "./finalize.ts";
import { coinOutlives, minCoinExpiry } from "./guards.ts";

function vtxoExpiresAt(coin: { expiresAt?: Date | number }): Date | undefined {
  if (coin.expiresAt instanceof Date) return coin.expiresAt;
  if (typeof coin.expiresAt === "number" && Number.isFinite(coin.expiresAt)) {
    return new Date(coin.expiresAt > 1e12 ? coin.expiresAt : coin.expiresAt * 1000);
  }
  return undefined;
}

type Client = Awaited<ReturnType<typeof arkade.Arkade.connect>>;

export type BatchFillOutcome =
  | { result: "waiting" }
  | { result: "expired" }
  | { result: "declined"; reason?: string }
  | { result: "short" }
  | { result: "filled"; txid: string; spent?: Coin[] };

function asInput(coin: Coin, script: DefaultVtxo.Script): ArkTxInput {
  return {
    txid: coin.txid,
    vout: coin.vout,
    value: coin.value,
    tapLeafScript: script.forfeit(),
    tapTree: script.encode(),
  };
}

/**
 * Atomically fill a funded 2–4 leg `SovereignBatchOptionIntentV1` VTXO into all committed
 * `OptionVault` outputs in a single emulator transaction (`M2`).
 * Branches strictly on live `locked` so overfunded deposits emit exact change to `userScript`.
 */
export async function fillBatchQuote(env: {
  client: Client;
  termsFor: (row: QuoteRow) => Terms;
  deskScript: DefaultVtxo.Script;
  batch: BatchRow;
  legs: readonly QuoteRow[];
  hrp: string;
  now: number;
  float: Coin[];
  ark?: PendingArk;
  checkFill?: (batch: BatchRow, legs: readonly QuoteRow[], now: number) => Promise<OptionFillVerdict>;
}): Promise<BatchFillOutcome> {
  if (!env.client.indexer || !env.client.emulator || !env.client.emulatorKey) {
    throw new Error("desk client missing indexer/emulator");
  }
  const boundLegs = env.legs.map((row) => {
    const terms = env.termsFor(row);
    const bound = bindContracts(terms);
    return {
      row,
      vaultPkScript: bound.vaultPkScript,
      vaultScriptHex: bytesToHex(bound.vaultPkScript),
      collateral: BigInt(row.collateral),
    };
  });

  const userDeposit = BigInt(env.batch.userDeposit);
  const userPayout = BigInt(env.batch.userPayout);
  const userPkScript = hexToBytes(env.batch.userPkScript);
  const builderFee = env.batch.builderFee ? BigInt(env.batch.builderFee) : 0n;
  const builderPkScript = env.batch.builderPkScript ? hexToBytes(env.batch.builderPkScript) : undefined;

  const boundBatch = bindBatchIntent({
    userPk: hexToBytes(env.batch.userPubkey),
    userPkScript,
    userDeposit,
    userPayout,
    legs: boundLegs.map((l) => ({ vaultPkScript: l.vaultPkScript, collateral: l.collateral })),
    deadline: BigInt(env.batch.deadline),
    exit: BigInt(env.batch.exit),
    serverKey: env.client.serverKey,
    emulatorKey: env.client.emulatorKey,
    hrp: env.hrp,
  });

  const intentScriptHex = bytesToHex(boundBatch.intentPkScript);
  const page = await env.client.indexer.getVtxos({ scripts: [intentScriptHex] });
  const coins = page.vtxos ?? [];
  const spentIds = [...new Set(coins.flatMap((c) => ((c.isSpent || c.spentBy) && (c.arkTxId || c.spentBy) ? [c.arkTxId || c.spentBy!] : [])))];
  const spends: Record<string, ReturnType<typeof psbtView>["outputs"]> = {};
  if (spentIds.length) {
    const txs = await env.client.indexer.getVirtualTxs(spentIds);
    const byId = virtualTxsById(txs.txs ?? []);
    for (const id of spentIds) {
      const raw = byId.get(id.toLowerCase());
      if (!raw) continue;
      try {
        spends[id] = psbtView(raw).outputs;
      } catch {
        // Skip checkpoint tx.
      }
    }
  }

  const state = classifyBatchIntent({
    coins: coins.map((c) => ({
      value: BigInt(c.value),
      spent: Boolean(c.isSpent || c.spentBy),
      spentBy: c.arkTxId || c.spentBy || "",
      txid: c.txid,
    })),
    spends,
    legs: boundLegs.map((l) => ({ vaultScript: l.vaultScriptHex, collateral: l.collateral })),
    userScript: env.batch.userPkScript,
    userDeposit,
    userPayout,
    now: env.now,
    deadline: env.batch.deadline,
  });

  if (state.phase === "filled") return { result: "filled", txid: state.closeTxid };
  if (state.phase === "refunded" || state.phase === "expired") return { result: "expired" };
  if (state.phase !== "funded") {
    return env.now >= env.batch.deadline ? { result: "expired" } : { result: "waiting" };
  }

  const maxExpiry = Math.max(...env.legs.map((l) => l.expiry));
  const minExpiry = minCoinExpiry(maxExpiry, env.now);
  const funding = coins.filter((c) => !c.isSpent && !c.spentBy && BigInt(c.value) >= userDeposit);
  if (!funding.length) return { result: "waiting" };
  const intentCoin = funding.find((c) =>
    coinOutlives({ expiresAt: vtxoExpiresAt(c as { expiresAt?: Date | number }) }, minExpiry),
  );
  if (!intentCoin) {
    return env.now >= env.batch.deadline ? { result: "expired" } : { result: "declined", reason: "coin_expiry" };
  }
  if (env.now >= env.batch.deadline) return { result: "expired" };

  if (env.checkFill) {
    const verdict = await env.checkFill(env.batch, env.legs, env.now);
    if (verdict === "decline") return { result: "declined", reason: "fill check declined" };
    if (verdict === "retry") return { result: "waiting" };
  }

  const locked = BigInt(intentCoin.value);
  const change = locked - userDeposit;
  const emitUserOut = userPayout > 0n || change > DUST_SATS;
  const totalVaults = boundLegs.reduce((acc, l) => acc + l.collateral, 0n);
  const requiredOut = totalVaults + (emitUserOut ? userPayout + change : 0n) + builderFee;
  const deskNeed = requiredOut > locked ? requiredOut - locked : 0n;

  const pending = await pendingOutpoints(env.client.indexer, env.deskScript);
  const available = env.float.filter((c) => !pending.has(`${c.txid}:${c.vout}`));
  const picked = deskNeed > 0n
    ? selectFloat(available, deskNeed, minExpiry, { allowSmallChange: emitUserOut })
    : [];
  if (!picked) return { result: "short" };

  const deskInputSum = picked.reduce((acc, c) => acc + BigInt(c.value), 0n);
  let outputs: { script: Uint8Array; amount: bigint }[];
  try {
    outputs = buildBatchFillOutputs({
      legs: boundLegs.map((l) => ({ vaultPkScript: l.vaultPkScript, collateral: l.collateral })),
      userPkScript,
      userDeposit,
      userPayout,
      locked,
      deskInputSum,
      deskPkScript: env.deskScript.pkScript,
      ...(builderFee > 0n && builderPkScript ? { builderPkScript, builderFee } : {}),
    });
  } catch {
    return { result: "short" };
  }

  const contract = env.client.contract(batchIntentProgram(), boundBatch.intent);
  const spend = contract.functions
    .finalize()
    .from(intentCoin)
    .fund(picked.map((coin) => asInput(coin, env.deskScript)))
    .to(outputs);

  let sent: { txid: string; signedArkTx: string; signedCheckpointTxs: string[] } | undefined;
  try {
    sent = await spend.send();
  } catch (err) {
    console.error("batch fill send", env.batch.batchId, err instanceof Error ? err.message : err);
  }
  const identity = env.client.identity;
  const reconcileSpent = env.client.contractManager
    ? (outpoints: { txid: string; vout: number }[]) => env.client.contractManager!.refreshOutpoints(outpoints)
    : undefined;
  const settled = sent && env.ark && identity
    ? await settleEmulatorTx({
        ark: env.ark,
        identity,
        deskScript: env.deskScript,
        txid: sent.txid,
        signedArkTx: sent.signedArkTx,
        signedCheckpointTxs: sent.signedCheckpointTxs,
        inputs: picked,
        reconcileSpent,
      })
    : false;
  let recovered: string[] = [];
  if (!settled && env.ark && identity) {
    recovered = await finalizeDeskSpends({
      ark: env.ark,
      indexer: env.client.indexer,
      identity,
      deskScript: env.deskScript,
      reconcileSpent,
    }).catch(() => []);
    if (!sent && !recovered.length) return { result: "waiting" };
  }
  const txid = sent?.txid || recovered[0] || "";
  if (!txid) return { result: "waiting" };
  return { result: "filled", txid, spent: picked };
}
