import assert from "node:assert/strict";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";

import {
  btcCentsForHashpriceUsd,
  computeHashpriceMark,
  encodeHashpricePreimage,
  hashpriceAttestationDigest,
  hashpriceLegPayoffs,
  hashpricePositionSpec,
  hashpriceSeriesSpec,
  networkHashrateEhOf,
  parseMempoolHashprice,
  quoteHashpriceBundles,
  quotePoolTokens,
  realizedHashpriceFromBlocks,
  satsPerPhDayOf,
  usdPerPhDayAt,
  verifyHashpriceAttestation,
} from "./hashprice.ts";
import { holderPayoff } from "./payoff.ts";

const NOW = Date.UTC(2026, 11, 2, 12) / 1000;

test("hashprice formulas match Bitcoin network difficulty and block reward arithmetic", () => {
  const difficulty = 110e12; // ~787.4 EH/s
  const avgReward = 315_000_000; // 3.15 BTC
  const eh = networkHashrateEhOf(difficulty);
  assert.ok(eh > 780 && eh < 795, `expected ~787 EH/s, got ${eh}`);

  const satsDay = satsPerPhDayOf(difficulty, avgReward);
  assert.ok(satsDay > 57_000 && satsDay < 58_000, `expected ~57,606 sats/PH/day, got ${satsDay}`);

  const spotCents = 6_800_000; // $68,000
  const usdDay = usdPerPhDayAt(satsDay, spotCents);
  assert.ok(usdDay > 39 && usdDay < 40, `expected ~$39.17/PH/day, got ${usdDay}`);

  const roundTrip = btcCentsForHashpriceUsd(usdDay, satsDay);
  assert.ok(Math.abs(roundTrip - spotCents) <= 2, `round-trip ${roundTrip} vs ${spotCents}`);
});

test("hashpriceSeriesSpec sizes 1-PH/s TokenizedPool collateral so payout at limit/cap matches USD revenue change", () => {
  const spotCents = 7_000_000; // $70,000
  const satsPerPhDay = 52_000;

  const prot = hashpriceSeriesSpec({ role: "protect", days: 30, spotCents, satsPerPhDay, now: NOW });
  assert.equal(prot.kind, 2);
  assert.ok(prot.strikeCents < spotCents);
  assert.ok(prot.limitCents < prot.strikeCents);
  const maxProtPayout = holderPayoff({
    kind: 2,
    price: BigInt(prot.limitCents),
    strike: BigInt(prot.strikeCents),
    limit: BigInt(prot.limitCents),
    collateral: prot.unitCollateral,
  });
  assert.equal(maxProtPayout, prot.unitCollateral);
  const payoutUsdAtLimit = (Number(maxProtPayout) / 1e8) * (prot.limitCents / 100);
  const expectedFallUsd = (Number(prot.minedSatsPerPh) / 1e8) * ((prot.strikeCents - prot.limitCents) / 100);
  assert.ok(payoutUsdAtLimit >= expectedFallUsd - 0.01 && payoutUsdAtLimit <= expectedFallUsd + 0.5);

  const exp = hashpriceSeriesSpec({ role: "exposure", days: 30, spotCents, satsPerPhDay, now: NOW });
  assert.equal(exp.kind, 3);
  assert.ok(exp.strikeCents > spotCents);
  assert.ok(exp.limitCents > exp.strikeCents);
  const maxExpPayout = holderPayoff({
    kind: 3,
    price: BigInt(exp.limitCents),
    strike: BigInt(exp.strikeCents),
    limit: BigInt(exp.limitCents),
    collateral: exp.unitCollateral,
  });
  assert.equal(maxExpPayout, exp.unitCollateral);
  const payoutUsdAtCap = (Number(maxExpPayout) / 1e8) * (exp.limitCents / 100);
  const expectedGainUsd = (Number(exp.minedSatsPerPh) / 1e8) * ((exp.limitCents - exp.strikeCents) / 100);
  assert.ok(payoutUsdAtCap >= expectedGainUsd - 0.01 && payoutUsdAtCap <= expectedGainUsd + 0.5);
});

test("quotePoolTokens prices Long and Short symmetrically with strict no-arbitrage bounds", () => {
  const spotCents = 7_000_000;
  for (const role of ["protect", "exposure"] as const) {
    const spec = hashpriceSeriesSpec({ role, days: 30, spotCents, satsPerPhDay: 52_000, now: NOW });
    const q = quotePoolTokens({
      kind: spec.kind,
      unitCollateral: spec.unitCollateral,
      spotCents,
      strikeCents: spec.strikeCents,
      limitCents: spec.limitCents,
      expiry: spec.expiry,
      now: NOW,
      vol: 0.55,
      spreadBps: 1000,
    });
    assert.ok(q, `quote for ${role}`);
    assert.equal(q.fairLong + q.fairShort, spec.unitCollateral);
    assert.ok(q.longBid > 0n && q.longBid < q.longAsk && q.longAsk < spec.unitCollateral);
    assert.ok(q.shortBid > 0n && q.shortBid < q.shortAsk && q.shortAsk < spec.unitCollateral);
    assert.ok(q.longAsk + q.shortAsk >= spec.unitCollateral, "selling both legs covers collateral");
    assert.ok(q.longBid + q.shortBid <= spec.unitCollateral, "buying back both legs stays under collateral");
    assert.equal(q.longAsk - q.fairLong, q.shortAsk - q.fairShort, "symmetric option-risk half-spread");
  }
});

test("parseMempoolHashprice computes live stats from mempool.space payloads", () => {
  const snap = parseMempoolHashprice({
    hashrateBody: { currentDifficulty: 120e12, currentHashrate: 850e18 },
    diffBody: { difficultyChange: 2.345, remainingBlocks: 812, estimatedRetargetDate: 1_796_000_000_000 },
    blocksBody: [
      { height: 920_001, extras: { reward: 316_000_000, totalFees: 3_500_000 } },
      { height: 920_002, extras: { reward: 314_000_000, totalFees: 1_500_000 } },
    ],
    spotCents: 6_500_000,
    now: NOW,
  });
  assert.equal(snap.blockHeight, 920_002);
  assert.equal(snap.avgBlockRewardSats, 315_000_000);
  assert.equal(snap.avgFeeSats, 2_500_000);
  assert.equal(snap.difficultyChangePct, 2.35);
  assert.equal(snap.remainingBlocks, 812);
  assert.equal(snap.estimatedRetargetAt, 1_796_000_000);
  assert.ok(snap.satsPerPhDay > 52_000 && snap.satsPerPhDay < 53_500);
  assert.ok(snap.usdPerPhDay !== null && snap.usdPerPhDay > 34 && snap.usdPerPhDay < 35);
});

test("hashpriceLegPayoffs matches Marco's published payoff table and conserves collateral", () => {
  const rows = [
    { collateral: 8_500_000n, strike: 4_250_000n, hashprice: 5_000_000n, longCall: 750_000n, shortCall: 3_500_000n, longPut: 0n, shortPut: 4_250_000n },
    { collateral: 2_340_000n, strike: 1_110_000n, hashprice: 1_110_000n, longCall: 0n, shortCall: 1_230_000n, longPut: 0n, shortPut: 1_110_000n },
    { collateral: 2_340_000n, strike: 1_110_000n, hashprice: 900_000n, longCall: 0n, shortCall: 1_230_000n, longPut: 210_000n, shortPut: 900_000n },
    { collateral: 2_340_000n, strike: 1_110_000n, hashprice: 2_550_000n, longCall: 1_230_000n, shortCall: 0n, longPut: 0n, shortPut: 1_110_000n },
    { collateral: 2_340_000n, strike: 1_110_000n, hashprice: 0n, longCall: 0n, shortCall: 1_230_000n, longPut: 1_110_000n, shortPut: 0n },
  ];
  for (const r of rows) {
    const p = hashpriceLegPayoffs({ collateral: r.collateral, strike: r.strike, hashprice: r.hashprice });
    assert.equal(p.longCall, r.longCall);
    assert.equal(p.shortCall, r.shortCall);
    assert.equal(p.longPut, r.longPut);
    assert.equal(p.shortPut, r.shortPut);
    assert.equal(p.longPair + p.shortPair, r.collateral);
    assert.equal(p.longPair, r.hashprice < r.collateral ? r.hashprice : r.collateral);
  }
});

test("hashprice attestation preimage, Schnorr verification, block mark, and bundle quotes work cleanly", () => {
  const pre = encodeHashpricePreimage(900_000n, 904_320n, 1_310_000n);
  assert.equal(pre.length, 24);
  const sk = new Uint8Array(32);
  sk[31] = 7;
  const pk = schnorr.getPublicKey(sk);
  const digest = hashpriceAttestationDigest(900_000n, 904_320n, 1_310_000n);
  const sig = schnorr.sign(digest, sk);
  assert.equal(verifyHashpriceAttestation(pk, { startBlock: 900_000n, endBlock: 904_320n, hashprice: 1_310_000n, oracleSig: sig }), true);
  assert.equal(verifyHashpriceAttestation(pk, { startBlock: 900_000n, endBlock: 904_320n, hashprice: 1_310_001n, oracleSig: sig }), false);

  const spec = hashpricePositionSpec({ days: 30, currentBlock: 978_500, satsPerPhDay: 43_711 });
  assert.equal(spec.blockCount, 4_320);
  assert.equal(spec.endBlock - spec.startBlock, 4_320);
  assert.equal(spec.strikeSats, 1_310_000n);
  assert.equal(spec.collateralSats, 2_620_000n);

  const mark = computeHashpriceMark({
    collateral: spec.collateralSats,
    strike: spec.strikeSats,
    quantity: 10n,
    startBlock: BigInt(spec.startBlock),
    endBlock: BigInt(spec.endBlock),
    currentBlock: BigInt(spec.startBlock + 1_440),
    satsPerPhDay: 43_711n,
  });
  assert.equal(mark.blocksElapsed, 1_440n);
  assert.equal(mark.blocksLeft, 2_880n);
  assert.equal(mark.longPair + mark.shortPair, spec.collateralSats);

  const q = quoteHashpriceBundles({ collateral: spec.collateralSats, estimatedHashprice: mark.estimatedHashprice });
  assert.ok(q);
  assert.equal(q.fairLong + q.fairShort, spec.collateralSats);
  assert.ok(q.longBid < q.longAsk && q.shortBid < q.shortAsk);
  assert.ok(q.longAsk + q.shortAsk >= spec.collateralSats);
  assert.ok(q.longBid + q.shortBid <= spec.collateralSats);

  const realized = realizedHashpriceFromBlocks([
    { rewardSats: 315_000_000, difficulty: 110e12 },
    { rewardSats: 315_000_000, difficulty: 110e12 },
  ]);
  assert.ok(realized > 700n && realized < 900n);
});
