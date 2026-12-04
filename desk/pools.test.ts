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

test("H3/M1/M2/L5/L8: PoolManager recovers minting orders across restart, throttles expired polling, requires address on listOrders, caps per-address quotes, and distinguishes unknown pool 404", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-hp-recovery-"));
  const deskSecret = priv(61);
  const deskPubkey = nostrPubkey(deskSecret);
  const oraclePk = schnorr.getPublicKey(priv(62));
  const oraclePubkey = bytesToHex(oraclePk);
  const serverKey = schnorr.getPublicKey(priv(63));
  const emulatorKey = secp256k1.getPublicKey(priv(64), true);
  const userPk = schnorr.getPublicKey(priv(65));
  const userAddress = payoutVtxo(userPk, serverKey, EXIT).address("tark", serverKey).encode();

  let clock = Date.UTC(2026, 11, 2, 12) / 1000;
  let freeSats = 0n;
  let failDelivery = true;
  let readDepositCalls = 0;
  const inventory: Record<string, bigint> = {};
  const deposits = new Map<string, Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>>();
  const registeredRanges: Array<[number, number]> = [];
  let issueCount = 0;
  let deliverCount = 0;

  const hp: NetworkHashprice = {
    difficulty: 145e12,
    networkHashrateEh: 1038.5,
    avgBlockRewardSats: 315_200_000,
    avgFeeSats: 2_700_000,
    blockHeight: 978_500,
    satsPerPhDay: 43_711,
    usdPerPhDay: 26.05,
    btcSpotCents: 5_959_000,
    difficultyChangePct: 0,
    remainingBlocks: 800,
    estimatedRetargetAt: clock + 400_000,
    updatedAt: clock,
    source: "test",
  };

  let assetSeq = 10;
  const chain: PoolChainAdapter = {
    async readPoolState(pool) {
      return { poolCoin: { txid: pool.genesisTxid, vout: 0, value: DUST_SATS }, potSats: 0n, settledHashprice: null };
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
      const pulseKeyBytes = schnorr.getPublicKey(priv(80 + assetSeq));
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
        genesisTxid: "88".repeat(32),
        createdAt: clock,
      };
    },
    async issueUnits(pool, qty) {
      issueCount += 1;
      freeSats -= qty * BigInt(pool.collateralSats);
      for (const id of [pool.longCallId, pool.shortCallId, pool.longPutId, pool.shortPutId]) {
        inventory[id] = (inventory[id] ?? 0n) + qty;
      }
      return "aa".repeat(32);
    },
    async burnUnits() {
      return "bb".repeat(32);
    },
    async deliverBundle(_to, assetIds, qty) {
      if (failDelivery) throw new Error("transient delivery failure");
      inventory[assetIds[0]] = (inventory[assetIds[0]] ?? 0n) - qty;
      inventory[assetIds[1]] = (inventory[assetIds[1]] ?? 0n) - qty;
      deliverCount += 1;
      return "cc".repeat(32);
    },
    async deliverSats() {
      return "dd".repeat(32);
    },
    async readDepositVtxos(scriptHex) {
      readDepositCalls += 1;
      return deposits.get(scriptHex) ?? [];
    },
    async sweepDeposit(input) {
      return `sweep-${input.orderId}`;
    },
    async announcePool() {},
    async delegateReboard() {},
  };

  const makeMgr = () =>
    new PoolManager({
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
      registerAttestationRange: async (s, e) => {
        registeredRanges.push([s, e]);
      },
      isDraining: () => false,
      chain,
      now: () => clock,
    });

  try {
    const mgr = makeMgr();
    await mgr.open();

    // L5: invalid address does not name Arkade.
    const badAddr = await mgr.createOrder({ poolId: "hp-30d-1-2", side: "short", action: "buy", quantity: 1n, userAddress: "bad" });
    assert.equal(badAddr.ok, false);
    if (!badAddr.ok) {
      assert.equal(badAddr.status, 400);
      assert.equal(badAddr.error.includes("Arkade"), false);
    }

    // L8: unknown pool returns 404 while undeployed preview pool returns 409.
    const unknown = await mgr.createOrder({ poolId: "hp-30d-1-2", side: "short", action: "buy", quantity: 1n, userAddress });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.status, 404);
    const previewId = (await mgr.catalog()).pools[0]!.id;
    const previewRes = await mgr.createOrder({ poolId: previewId, side: "short", action: "buy", quantity: 1n, userAddress });
    assert.equal(previewRes.ok, false);
    if (!previewRes.ok) assert.equal(previewRes.status, 409);

    // Bootstrap pool and verify H2 attestation range registration ran automatically.
    freeSats = 50_000_000n;
    await mgr.maintain();
    assert.equal(registeredRanges.length, 1);
    const pool = (await mgr.catalog()).pools[0]!;

    // H3: buy mints 1 unit, first delivery fails -> stays "minting"; restart -> retries delivery without double-minting!
    const buy = await mgr.createOrder({ poolId: pool.id, side: "short", action: "buy", quantity: 1n, userAddress });
    assert.equal(buy.ok, true);
    if (!buy.ok) return;
    deposits.set(buy.order.payScriptHex, [{ txid: "11".repeat(32), vout: 0, value: BigInt(buy.order.totalSats), assets: [] }]);
    await mgr.processOrders();
    assert.equal(issueCount, 1);
    assert.equal(deliverCount, 0);
    assert.equal(mgr.listOrders(userAddress)[0]?.status, "minting");

    // M1: listOrders() without an address returns [] unless allowAll is explicitly set.
    assert.deepEqual(mgr.listOrders(), []);
    assert.equal(mgr.listOrders(undefined, { allowAll: true }).length, 1);

    // Simulate desk restart with healthy delivery.
    failDelivery = false;
    const restarted = makeMgr();
    await restarted.open();
    await restarted.processOrders();
    assert.equal(issueCount, 1, "must not double-mint on recovery");
    assert.equal(deliverCount, 1, "must complete delivery after minting interruption");
    const recovered = restarted.listOrders(userAddress).find((o) => o.orderId === buy.order.orderId);
    assert.equal(recovered?.status, "filled");
    assert.equal(recovered?.swept, true);

    // M2: per-address open order cap blocks 4th concurrent open quote with 429.
    for (let i = 0; i < 3; i += 1) {
      const ok = await restarted.createOrder({ poolId: pool.id, side: "short", action: "buy", quantity: 1n, userAddress });
      assert.equal(ok.ok, true);
    }
    const fourth = await restarted.createOrder({ poolId: pool.id, side: "short", action: "buy", quantity: 1n, userAddress });
    assert.equal(fourth.ok, false);
    if (!fourth.ok) assert.equal(fourth.status, 429);

    // M2: expired orders are throttled inside LATE_REFUND_WINDOW_S and skipped completely after 24h.
    clock += 120;
    await restarted.processOrders(); // transitions the 3 open orders -> expired
    readDepositCalls = 0;
    await restarted.processOrders(); // within 60s throttle window -> 0 indexer lookups
    assert.equal(readDepositCalls, 0);

    clock += 25 * 3600; // past 24h late-refund window
    readDepositCalls = 0;
    await restarted.processOrders();
    assert.equal(readDepositCalls, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("E6: PoolManager retries failed delegations, upgrades legacy delegated flag via delegatedVersion, and directly reboards expiring unsettled pools", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { POOL_DELEGATION_VERSION, POOL_REBOARD_WINDOW_S } = await import("./pools.ts");
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-hp-e6-"));
  const deskSecret = priv(71);
  const deskPubkey = nostrPubkey(deskSecret);
  const oraclePk = schnorr.getPublicKey(priv(72));
  const oraclePubkey = bytesToHex(oraclePk);
  const serverKey = schnorr.getPublicKey(priv(73));
  const emulatorKey = secp256k1.getPublicKey(priv(74), true);

  let clock = Date.UTC(2026, 11, 4, 12) / 1000;
  let failDelegate = true;
  let delegateCalls = 0;
  let reboardCalls = 0;
  let coinExpiresAt = clock + POOL_REBOARD_WINDOW_S + 3600; // 73h left -> outside window
  let settledHp: bigint | null = null;

  const hp: NetworkHashprice = {
    difficulty: 145e12,
    networkHashrateEh: 1038.5,
    avgBlockRewardSats: 315_200_000,
    avgFeeSats: 2_700_000,
    blockHeight: 978_700,
    satsPerPhDay: 43_711,
    usdPerPhDay: 26.05,
    btcSpotCents: 5_959_000,
    difficultyChangePct: 0,
    remainingBlocks: 800,
    estimatedRetargetAt: clock + 400_000,
    updatedAt: clock,
    source: "test",
  };

  const mkId = (n: number) => `${String(n).padStart(2, "0").repeat(32)}0000`;
  const ctrlId = mkId(1);
  const longCallId = mkId(2);
  const shortCallId = mkId(3);
  const longPutId = mkId(4);
  const shortPutId = mkId(5);
  const pulseKeyBytes = schnorr.getPublicKey(priv(75));
  const bound = bindHashpricePosition({
    startBlock: 978_624n,
    endBlock: 982_944n,
    collateral: 2_660_000n,
    strike: 1_330_000n,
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

  // Seed legacy hashprice-pools.json with stale false-positive delegated: true (no delegatedVersion).
  const legacyPool: DeployedPool = {
    id: "hp-30d-978624-982944",
    days: 30,
    startBlock: 978_624,
    endBlock: 982_944,
    strikeSats: "1330000",
    collateralSats: "2660000",
    satsPerPhDay: 43_711,
    operatorExitDelay: Number(EXIT),
    oraclePubkey,
    pulseKey: bytesToHex(pulseKeyBytes),
    ctrlId,
    longCallId,
    shortCallId,
    longPutId,
    shortPutId,
    poolAddress: bound.poolAddress,
    genesisTxid: "77".repeat(32),
    createdAt: clock - 86_400,
    announced: true,
    delegated: true,
    rangeRegistered: true,
  };
  await writeFile(path.join(dir, "hashprice-pools.json"), JSON.stringify([legacyPool]));

  const chain: PoolChainAdapter = {
    async readPoolState(pool) {
      return {
        poolCoin: { txid: pool.genesisTxid, vout: 0, value: DUST_SATS, expiresAt: coinExpiresAt },
        potSats: 0n,
        settledHashprice: settledHp,
      };
    },
    async readDeskInventory() {
      return { freeSats: 0n, balances: {} };
    },
    async bootstrapPool() {
      throw new Error("unexpected bootstrap");
    },
    async issueUnits() {
      return "aa".repeat(32);
    },
    async burnUnits() {
      return "bb".repeat(32);
    },
    async deliverBundle() {
      return "cc".repeat(32);
    },
    async deliverSats() {
      return "dd".repeat(32);
    },
    async readDepositVtxos() {
      return [];
    },
    async sweepDeposit() {
      return "ee".repeat(32);
    },
    async announcePool() {},
    async delegateReboard() {
      delegateCalls += 1;
      if (failDelegate) throw new Error("executor rejected template");
    },
    async reboardPool() {
      reboardCalls += 1;
      coinExpiresAt = clock + 7 * 24 * 3600;
      return { commitmentTxid: "ff".repeat(32), intentId: "intent-1" };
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

    // Stale legacy delegated:true triggers re-delegation; failure clears delegated and throttles retry.
    await mgr.maintain();
    assert.equal(delegateCalls, 1);
    assert.equal(mgr.listDeployed()[0]?.delegated, false);
    assert.equal(reboardCalls, 0, "coin with 73h left is outside 72h renewal window");

    await mgr.maintain();
    assert.equal(delegateCalls, 1, "retry throttled inside 5m cooldown");

    // After cooldown with healthy executor, delegates and records POOL_DELEGATION_VERSION.
    failDelegate = false;
    clock += 301;
    await mgr.maintain();
    assert.equal(delegateCalls, 2);
    assert.equal(mgr.listDeployed()[0]?.delegated, true);
    assert.equal(mgr.listDeployed()[0]?.delegatedVersion, POOL_DELEGATION_VERSION);

    // Next tick skips re-delegation once up to date.
    clock += 301;
    await mgr.maintain();
    assert.equal(delegateCalls, 2);

    // Entering the 72h renewal window reboards an unsettled pool once, then respects fresh expiry.
    clock = coinExpiresAt - (POOL_REBOARD_WINDOW_S - 60);
    await mgr.maintain();
    assert.equal(reboardCalls, 1);
    clock += 700;
    await mgr.maintain();
    assert.equal(reboardCalls, 1, "freshly renewed coin is now >72h from expiry");

    // Settled pool (with STATE_PACKET) is skipped by direct reboardPool so packet 32 is never dropped.
    settledHp = 1_200_000n;
    clock = coinExpiresAt - 3600;
    await mgr.maintain();
    assert.equal(reboardCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
