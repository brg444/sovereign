import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import { DUST_SATS, EXIT } from "../protocol/constants.ts";
import { bindTokenizedPool, payoutVtxo } from "../protocol/contracts.ts";
import type { NetworkHashprice } from "../protocol/hashprice.ts";
import { bytesToHex } from "../protocol/hex.ts";
import { nostrPubkey } from "../protocol/nostr.ts";
import type { PoolAnnouncement } from "../protocol/pool.ts";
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

test("PoolManager serves indicative previews without float, then bootstraps, quotes, auto-issues, fills, and refunds late deposits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-pools-"));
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
  const announced: PoolAnnouncement[] = [];
  const delegated: string[] = [];
  const issued: Array<{ poolId: string; qty: bigint }> = [];
  const deliveredTokens: Array<{ to: string; assetId: string; qty: bigint }> = [];
  const deliveredSats: Array<{ to: string; sats: bigint }> = [];
  const sweeps: Array<{ orderId: string; to: string }> = [];
  let assetSeq = 1;

  const hp: NetworkHashprice = {
    difficulty: 115e12,
    networkHashrateEh: 823.2,
    avgBlockRewardSats: 315_000_000,
    avgFeeSats: 2_500_000,
    blockHeight: 920_000,
    satsPerPhDay: 55_000,
    usdPerPhDay: 38.5,
    btcSpotCents: 7_000_000,
    difficultyChangePct: 1.2,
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
        settledPriceCents: null,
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
      const longId = mkId();
      const shortId = mkId();
      const pulseKey = bytesToHex(schnorr.getPublicKey(priv(70 + assetSeq)));
      const bound = bindTokenizedPool({
        kind: input.kind,
        strike: BigInt(input.strikeCents),
        limit: BigInt(input.limitCents),
        collateral: input.unitCollateral,
        expiry: BigInt(input.expiry),
        oraclePk,
        pulseKey: schnorr.getPublicKey(priv(70 + assetSeq)),
        ctrlId,
        longId,
        shortId,
        serverKey,
        emulatorKey,
      });
      pots.set(input.id, 0n);
      return {
        id: input.id,
        role: input.role,
        kind: input.kind,
        days: input.days,
        strikeCents: input.strikeCents,
        limitCents: input.limitCents,
        unitCollateral: input.unitCollateral.toString(),
        minedSatsPerPh: input.minedSatsPerPh.toString(),
        satsPerPhDay: input.satsPerPhDay,
        expiry: input.expiry,
        operatorExitDelay: Number(EXIT),
        oraclePubkey: input.oraclePubkey,
        pulseKey,
        ctrlId,
        longId,
        shortId,
        poolAddress: bound.poolAddress,
        genesisTxid: "99".repeat(32),
        createdAt: clock,
      };
    },
    async issueUnits(pool, qty) {
      issued.push({ poolId: pool.id, qty });
      const cost = qty * BigInt(pool.unitCollateral);
      freeSats -= cost;
      pots.set(pool.id, (pots.get(pool.id) ?? 0n) + cost);
      inventory[pool.longId] = (inventory[pool.longId] ?? 0n) + qty;
      inventory[pool.shortId] = (inventory[pool.shortId] ?? 0n) + qty;
      return "aa".repeat(32);
    },
    async burnUnits() {
      return "bb".repeat(32);
    },
    async deliverTokens(to, assetId, qty) {
      inventory[assetId] = (inventory[assetId] ?? 0n) - qty;
      deliveredTokens.push({ to, assetId, qty });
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
      volOverride: 0.55,
      getOraclePubkey: () => oraclePubkey,
      getSpotCents: () => 7_000_000,
      getSurface: async () => null,
      getHashprice: async () => hp,
      isDraining: () => false,
      chain,
      now: () => clock,
    });
    await mgr.open();

    // 1. With 0 float, catalog serves live indicative previews for both Protect revenue and Buy exposure.
    await mgr.maintain();
    const preview = await mgr.catalog();
    assert.equal(preview.pools.length, 2);
    assert.equal(preview.pools.every((p) => !p.live && p.status === "awaiting_float" && p.quote !== null), true);

    // 2. Fund desk -> maintain() bootstraps both TokenizedPools, announces on Nostr, and delegates reboard.
    freeSats = 50_000_000n;
    await mgr.maintain();
    assert.equal(announced.length, 2);
    assert.equal(delegated.length, 2);
    const liveCat = await mgr.catalog();
    assert.equal(liveCat.pools.every((p) => p.live && p.status === "open" && p.poolAddress?.startsWith("tark1")), true);

    // 3. Buy 2 LONG Protect revenue tokens -> desk auto-issues 2 pairs and delivers 2 LONG tokens!
    const protPool = liveCat.pools.find((p) => p.role === "protect")!;
    const created = await mgr.createOrder({
      poolId: protPool.id,
      token: "long",
      action: "buy",
      quantity: 2n,
      userAddress,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.ok(created.order.payAddress.startsWith("tark1"));
    deposits.set(created.order.payScriptHex, [{
      txid: "12".repeat(32),
      vout: 0,
      value: BigInt(created.order.totalSats),
      assets: [],
    }]);
    await mgr.processOrders();
    assert.equal(issued.length, 1);
    assert.equal(issued[0]?.qty, 2n);
    assert.equal(deliveredTokens.length, 1);
    assert.equal(deliveredTokens[0]?.qty, 2n);
    assert.equal(mgr.listOrders(userAddress)[0]?.status, "filled");

    // 4. Desk now holds 2 SHORT tokens in inventory -> buying 1 SHORT delivers from inventory with zero new issue()!
    const buyShort = await mgr.createOrder({
      poolId: protPool.id,
      token: "short",
      action: "buy",
      quantity: 1n,
      userAddress,
    });
    assert.equal(buyShort.ok, true);
    if (!buyShort.ok) return;
    deposits.set(buyShort.order.payScriptHex, [{
      txid: "34".repeat(32),
      vout: 0,
      value: BigInt(buyShort.order.totalSats),
      assets: [],
    }]);
    await mgr.processOrders();
    assert.equal(issued.length, 1, "fulfilled from existing SHORT inventory");
    assert.equal(deliveredTokens.length, 2);

    // 5. Sell 1 LONG token back to the desk -> desk pays BTC directly to userAddress!
    const sellLong = await mgr.createOrder({
      poolId: protPool.id,
      token: "long",
      action: "sell",
      quantity: 1n,
      userAddress,
    });
    assert.equal(sellLong.ok, true);
    if (!sellLong.ok) return;
    deposits.set(sellLong.order.payScriptHex, [{
      txid: "56".repeat(32),
      vout: 0,
      value: DUST_SATS,
      assets: [{ assetId: sellLong.order.assetId, amount: 1n }],
    }]);
    await mgr.processOrders();
    assert.equal(deliveredSats.length, 1);
    assert.equal(deliveredSats[0]?.sats, BigInt(sellLong.order.totalSats));

    // 6. Late deposit after deadline is automatically refunded back to userAddress!
    const lateOrder = await mgr.createOrder({
      poolId: protPool.id,
      token: "long",
      action: "buy",
      quantity: 1n,
      userAddress,
    });
    assert.equal(lateOrder.ok, true);
    if (!lateOrder.ok) return;
    clock += 120; // past deadline + grace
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
