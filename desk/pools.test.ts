import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import { DUST_SATS, EXIT } from "../protocol/constants.ts";
import { bindHashpricePosition, payoutVtxo } from "../protocol/contracts.ts";
import type { NetworkHashprice } from "../protocol/hashprice.ts";
import { bytesToHex } from "../protocol/hex.ts";
import { nostrPubkey } from "../protocol/nostr.ts";
import type { HashpricePositionAnnouncement } from "../protocol/pool.ts";
import {
  PoolManager,
  type DeployedPool,
  type PoolChainAdapter,
} from "./pools.ts";

function priv(seed: number): Uint8Array {
  const b = new Uint8Array(32);
  b[31] = seed;
  return b;
}

test("PoolManager bootstraps 4-leg HashpricePosition, mints all 4 legs, delivers Protect & Exposure bundles, buys back, and refunds late deposits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-hp-pools-"));
  const deskSecret = priv(51);
  const deskPubkey = nostrPubkey(deskSecret);
  const oraclePk = schnorr.getPublicKey(priv(52));
  const oraclePubkey = bytesToHex(oraclePk);
  const serverKey = schnorr.getPublicKey(priv(53));
  const emulatorKey = secp256k1.getPublicKey(priv(54), true);
  const userPk = schnorr.getPublicKey(priv(55));
  const userAddress = payoutVtxo(userPk, serverKey, EXIT).address("tark", serverKey).encode();

  let clock = Date.UTC(2026, 11, 2, 12) / 1000;
  let freeSats = 0n;
  const inventory: Record<string, bigint> = {};
  const pots = new Map<string, bigint>();
  const deposits = new Map<string, Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>>();
  const announced: HashpricePositionAnnouncement[] = [];
  const delegated: string[] = [];
  const issued: Array<{ poolId: string; qty: bigint }> = [];
  const deliveredBundles: Array<{ to: string; assetIds: readonly [string, string]; qty: bigint }> = [];
  const deliveredSats: Array<{ to: string; sats: bigint }> = [];
  const sweeps: Array<{ orderId: string; to: string }> = [];
  let assetSeq = 1;

  const hp: NetworkHashprice = {
    difficulty: 145e12,
    networkHashrateEh: 1038.5,
    avgBlockRewardSats: 315_200_000,
    avgFeeSats: 2_700_000,
    blockHeight: 978_500,
    satsPerPhDay: 43_711,
    usdPerPhDay: 26.05,
    btcSpotCents: 5_959_000,
    difficultyChangePct: -4.2,
    remainingBlocks: 800,
    estimatedRetargetAt: clock + 400_000,
    updatedAt: clock,
    source: "test",
  };

  const chain: PoolChainAdapter = {
    async readPoolState(pool) {
      const pot = pots.get(pool.id) ?? 0n;
      return {
        poolCoin: { txid: pool.genesisTxid, vout: 0, value: DUST_SATS + pot },
        potSats: pot,
        settledHashprice: null,
      };
    },
    async readDeskInventory(ids) {
      const balances: Record<string, bigint> = {};
      for (const id of ids) balances[id] = inventory[id] ?? 0n;
      return { freeSats, balances };
    },
    async bootstrapPool(input): Promise<DeployedPool> {
      const mkId = () => `${String(assetSeq++).padStart(2, "0").repeat(32)}0000`;
      const ctrlId = mkId();
      const longCallId = mkId();
      const shortCallId = mkId();
      const longPutId = mkId();
      const shortPutId = mkId();
      const pulseKeyBytes = schnorr.getPublicKey(priv(70 + assetSeq));
      const bound = bindHashpricePosition({
        startBlock: BigInt(input.startBlock),
        endBlock: BigInt(input.endBlock),
        collateral: input.collateralSats,
        strike: input.strikeSats,
        oraclePk,
        pulseKey: pulseKeyBytes,
        ctrlId,
        longCallId,
        shortCallId,
        longPutId,
        shortPutId,
        serverKey,
        emulatorKey,
      });
      pots.set(input.id, 0n);
      return {
        id: input.id,
        days: input.days,
        startBlock: input.startBlock,
        endBlock: input.endBlock,
        strikeSats: input.strikeSats.toString(),
        collateralSats: input.collateralSats.toString(),
        satsPerPhDay: input.satsPerPhDay,
        operatorExitDelay: Number(EXIT),
        oraclePubkey: input.oraclePubkey,
        pulseKey: bytesToHex(pulseKeyBytes),
        ctrlId,
        longCallId,
        shortCallId,
        longPutId,
        shortPutId,
        poolAddress: bound.poolAddress,
        genesisTxid: "99".repeat(32),
        createdAt: clock,
      };
    },
    async issueUnits(pool, qty) {
      issued.push({ poolId: pool.id, qty });
      const cost = qty * BigInt(pool.collateralSats);
      freeSats -= cost;
      pots.set(pool.id, (pots.get(pool.id) ?? 0n) + cost);
      for (const id of [pool.longCallId, pool.shortCallId, pool.longPutId, pool.shortPutId]) {
        inventory[id] = (inventory[id] ?? 0n) + qty;
      }
      return "aa".repeat(32);
    },
    async burnUnits() {
      return "bb".repeat(32);
    },
    async deliverBundle(to, assetIds, qty) {
      inventory[assetIds[0]] = (inventory[assetIds[0]] ?? 0n) - qty;
      inventory[assetIds[1]] = (inventory[assetIds[1]] ?? 0n) - qty;
      deliveredBundles.push({ to, assetIds, qty });
      return "cc".repeat(32);
    },
    async deliverSats(to, sats) {
      freeSats -= sats;
      deliveredSats.push({ to, sats });
      return "dd".repeat(32);
    },
    async readDepositVtxos(scriptHex) {
      return deposits.get(scriptHex) ?? [];
    },
    async sweepDeposit(input) {
      sweeps.push({ orderId: input.orderId, to: input.toAddress });
      return "ee".repeat(32);
    },
    async announcePool(ann) {
      announced.push(ann);
    },
    async delegateReboard(pool) {
      delegated.push(pool.id);
    },
  };

  try {
    const mgr = new PoolManager({
      dataDir: dir,
      network: "mutinynet",
      hrp: "tark",
      exit: EXIT,
      deskPubkey,
      deskSecret,
      serverKey,
      tenors: [30],
      getOraclePubkey: () => oraclePubkey,
      getSpotCents: () => 5_959_000,
      getHashprice: async () => hp,
      isDraining: () => false,
      chain,
      now: () => clock,
    });
    await mgr.open();

    // 1. With 0 float, catalog serves live indicative BTC-denominated series preview.
    await mgr.maintain();
    const preview = await mgr.catalog();
    assert.equal(preview.pools.length, 1);
    assert.equal(preview.pools[0]?.live, false);
    assert.equal(preview.pools[0]?.status, "awaiting_float");
    assert.equal(preview.pools[0]?.blockCount, 4_320);
    assert.ok(preview.pools[0]?.quote);

    // 2. Fund desk -> maintain() bootstraps 4-leg HashpricePosition, announces NIP-78, delegates reboard.
    freeSats = 50_000_000n;
    await mgr.maintain();
    assert.equal(announced.length, 1);
    assert.equal(delegated.length, 1);
    const liveCat = await mgr.catalog();
    const pool = liveCat.pools[0]!;
    assert.equal(pool.live, true);
    assert.equal(pool.status, "open");
    assert.ok(pool.poolAddress?.startsWith("tark1"));

    // 3. Miner buys 2 PH/s Protect revenue (short bundle = shortCall + longPut) -> auto-issues 2 sets of 4 legs!
    const buyProtect = await mgr.createOrder({
      poolId: pool.id,
      side: "short",
      action: "buy",
      quantity: 2n,
      userAddress,
    });
    assert.equal(buyProtect.ok, true);
    if (!buyProtect.ok) return;
    assert.deepEqual(buyProtect.order.assetIds, [pool.shortCallId, pool.longPutId]);
    deposits.set(buyProtect.order.payScriptHex, [{
      txid: "12".repeat(32),
      vout: 0,
      value: BigInt(buyProtect.order.totalSats),
      assets: [],
    }]);
    await mgr.processOrders();
    assert.equal(issued.length, 1);
    assert.equal(issued[0]?.qty, 2n);
    assert.equal(deliveredBundles.length, 1);
    assert.deepEqual(deliveredBundles[0]?.assetIds, [pool.shortCallId, pool.longPutId]);
    assert.equal(mgr.listOrders(userAddress)[0]?.status, "filled");

    // 4. Investor buys 1 PH/s Buy exposure (long bundle = longCall + shortPut) -> filled straight from desk inventory!
    const buyExposure = await mgr.createOrder({
      poolId: pool.id,
      side: "long",
      action: "buy",
      quantity: 1n,
      userAddress,
    });
    assert.equal(buyExposure.ok, true);
    if (!buyExposure.ok) return;
    assert.deepEqual(buyExposure.order.assetIds, [pool.longCallId, pool.shortPutId]);
    deposits.set(buyExposure.order.payScriptHex, [{
      txid: "34".repeat(32),
      vout: 0,
      value: BigInt(buyExposure.order.totalSats),
      assets: [],
    }]);
    await mgr.processOrders();
    assert.equal(issued.length, 1, "fulfilled from existing longCall + shortPut inventory with no extra issue");
    assert.equal(deliveredBundles.length, 2);

    // 5. Miner sells 1 PH/s Protect revenue bundle back -> requires BOTH shortCall and longPut deposited!
    const sellProtect = await mgr.createOrder({
      poolId: pool.id,
      side: "short",
      action: "sell",
      quantity: 1n,
      userAddress,
    });
    assert.equal(sellProtect.ok, true);
    if (!sellProtect.ok) return;
    // Partial deposit (only 1 of the 2 legs) must NOT pay out yet.
    deposits.set(sellProtect.order.payScriptHex, [{
      txid: "56".repeat(32),
      vout: 0,
      value: DUST_SATS,
      assets: [{ assetId: pool.shortCallId!, amount: 1n }],
    }]);
    await mgr.processOrders();
    assert.equal(deliveredSats.length, 0);

    // Once both legs arrive, desk pays BTC to userAddress.
    deposits.set(sellProtect.order.payScriptHex, [{
      txid: "56".repeat(32),
      vout: 0,
      value: DUST_SATS,
      assets: [
        { assetId: pool.shortCallId!, amount: 1n },
        { assetId: pool.longPutId!, amount: 1n },
      ],
    }]);
    await mgr.processOrders();
    assert.equal(deliveredSats.length, 1);
    assert.equal(deliveredSats[0]?.sats, BigInt(sellProtect.order.totalSats));

    // 6. Late deposit after deadline is automatically refunded back to userAddress.
    const lateOrder = await mgr.createOrder({
      poolId: pool.id,
      side: "short",
      action: "buy",
      quantity: 1n,
      userAddress,
    });
    assert.equal(lateOrder.ok, true);
    if (!lateOrder.ok) return;
    clock += 120;
    deposits.set(lateOrder.order.payScriptHex, [{
      txid: "78".repeat(32),
      vout: 0,
      value: BigInt(lateOrder.order.totalSats),
      assets: [],
    }]);
    await mgr.processOrders();
    const refunded = mgr.listOrders(userAddress).find((o) => o.orderId === lateOrder.order.orderId);
    assert.equal(refunded?.status, "refunded");
    assert.equal(sweeps.some((s) => s.orderId === lateOrder.order.orderId && s.to === userAddress), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
