import assert from "node:assert/strict";
import test from "node:test";

import { CSVMultisigTapscript, DefaultVtxo, Extension, Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import { DUST_SATS, EXIT, HASHPRICE_POSITION_PROGRAM_ID, TOKENIZED_POOL_PROGRAM_ID } from "./constants.ts";
import { bindHashpricePosition, bindTokenizedPool } from "./contracts.ts";
import { buildHashpriceSettle, hashpriceSettledSats, poolSettledPriceCents } from "./cospend.ts";
import { hashpriceAttestationDigest, hashpriceLegPayoffs } from "./hashprice.ts";
import { bytesToHex } from "./hex.ts";
import { hashpricePoolEvent, nostrPubkey, poolEvent, readHashpricePoolAnnouncement, readPoolAnnouncement } from "./nostr.ts";
import {
  buildHashpriceBurn,
  buildHashpriceIssue,
  buildHashpriceRedeem,
  buildPoolBurn,
  buildPoolIssue,
  buildPoolRedeem,
  parseHashpriceAnnouncement,
  parsePoolAnnouncement,
  poolTokenPayoffs,
  type HashpricePositionAnnouncement,
  type PoolAnnouncement,
} from "./pool.ts";

function priv(seed: number): Uint8Array {
  const b = new Uint8Array(32);
  b[31] = seed;
  return b;
}
const pubX = (seed: number) => schnorr.getPublicKey(priv(seed));
const pubCompressed = (seed: number) => secp256k1.getPublicKey(priv(seed), true);

test("buildPoolIssue, buildPoolBurn, and buildPoolRedeem build valid TokenizedPool offchain txs", () => {
  const oraclePk = pubX(31);
  const pulseKey = pubX(32);
  const deskPriv = priv(33);
  const deskPk = pubX(33);
  const serverKey = pubX(34);
  const emulatorKey = pubCompressed(35);

  const ctrlId = `${"aa".repeat(32)}0000`;
  const longId = `${"bb".repeat(32)}0000`;
  const shortId = `${"cc".repeat(32)}0000`;
  const unitCollateral = 450_000n;
  const strike = 6_650_000n;
  const limit = 5_000_000n;
  const expiry = 1_795_593_000n;

  const bound = bindTokenizedPool({
    kind: 2,
    strike,
    limit,
    collateral: unitCollateral,
    expiry,
    oraclePk,
    pulseKey,
    ctrlId,
    longId,
    shortId,
    serverKey,
    emulatorKey,
  });

  const deskVtxo = new DefaultVtxo.Script({
    pubKey: deskPk,
    serverPubKey: serverKey,
    csvTimelock: { type: "seconds", value: EXIT },
  });
  const checkpoint = CSVMultisigTapscript.encode({
    pubkeys: [serverKey],
    timelock: { type: "seconds", value: EXIT },
  });
  const prevTx = new Transaction().toBytes();

  // 1. Issue q = 5 units (+2,250,000 sats into pool, mint 5 LONG + 5 SHORT)
  const issued = buildPoolIssue({
    pool: { script: bound.poolScript, coin: { txid: "11".repeat(32), vout: 0, value: DUST_SATS, prevTx } },
    ctrlId,
    longId,
    shortId,
    unitCollateral,
    quantity: 5n,
    funding: [{
      coin: { txid: "22".repeat(32), vout: 0, value: 3_000_000n, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.deepEqual(issued.signIndexes, [1]);
  assert.equal(issued.arkTx.getOutput(0)?.amount, DUST_SATS + 5n * unitCollateral);
  assert.equal(issued.arkTx.getOutput(1)?.amount, DUST_SATS);
  assert.equal(issued.arkTx.getOutput(2)?.amount, 3_000_000n - 5n * unitCollateral - DUST_SATS);
  assert.equal(Extension.fromTx(issued.arkTx).getAssetPacket()?.groups.length, 3);

  // 2. Burn q = 2 units (-900,000 sats from pool, keeping 3 LONG + 3 SHORT change)
  const burned = buildPoolBurn({
    pool: { script: bound.poolScript, coin: { txid: "33".repeat(32), vout: 0, value: DUST_SATS + 5n * unitCollateral, prevTx } },
    ctrlId,
    longId,
    shortId,
    unitCollateral,
    quantity: 2n,
    tokenSpends: [{
      coin: { txid: "44".repeat(32), vout: 1, value: DUST_SATS, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
      assets: [
        { assetId: longId, amount: 5n },
        { assetId: shortId, amount: 5n },
      ],
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.equal(burned.arkTx.getOutput(0)?.amount, DUST_SATS + 3n * unitCollateral);
  assert.equal(burned.arkTx.getOutput(1)?.amount, DUST_SATS + 2n * unitCollateral);

  // 3. Redeem 2 LONG and 1 SHORT at settled price $58,250 (midway between $66,500 and $50,000)
  const settledPrice = 5_825_000n;
  const { longPay, shortPay } = poolTokenPayoffs({
    kind: 2,
    priceCents: settledPrice,
    strikeCents: strike,
    limitCents: limit,
    unitCollateral,
  });
  assert.equal(longPay + shortPay, unitCollateral);
  assert.equal(longPay, unitCollateral / 2n);

  const { built: redeemed, payout } = buildPoolRedeem({
    pool: { script: bound.poolScript, coin: { txid: "55".repeat(32), vout: 0, value: DUST_SATS + 3n * unitCollateral, prevTx } },
    kind: 2,
    strikeCents: strike,
    limitCents: limit,
    unitCollateral,
    settledPriceCents: settledPrice,
    ctrlId,
    longId,
    shortId,
    qLong: 2n,
    qShort: 1n,
    tokenSpends: [{
      coin: { txid: "66".repeat(32), vout: 1, value: DUST_SATS, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
      assets: [
        { assetId: longId, amount: 2n },
        { assetId: shortId, amount: 1n },
      ],
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.equal(payout, 2n * longPay + shortPay);
  assert.equal(redeemed.arkTx.getOutput(0)?.amount, DUST_SATS + 3n * unitCollateral - payout);
  assert.equal(redeemed.arkTx.getOutput(1)?.amount, DUST_SATS + payout);
  assert.equal(poolSettledPriceCents(redeemed.arkTx), settledPrice);

  // 4. PoolAnnouncement validation and Nostr NIP-78 round-trip
  const ann: PoolAnnouncement = {
    v: 1,
    type: "tokenized_pool",
    program_id: TOKENIZED_POOL_PROGRAM_ID,
    pool_id: `hp-protect-30d-${expiry}`,
    role: "protect",
    kind: 2,
    days: 30,
    strike: strike.toString(),
    limit: limit.toString(),
    collateral: unitCollateral.toString(),
    expiry: Number(expiry),
    operator_exit_delay: Number(EXIT),
    oracle_pubkey: bytesToHex(oraclePk),
    pulse_key: bytesToHex(pulseKey),
    ctrl_id: ctrlId,
    long_id: longId,
    short_id: shortId,
    pool_address: bound.poolAddress,
    genesis_txid: "77".repeat(32),
    sats_per_ph_day: 52_000,
    desk_pubkey: nostrPubkey(deskPriv),
  };
  assert.deepEqual(parsePoolAnnouncement(ann), ann);
  const ev = poolEvent(deskPriv, ann, 1_795_000_000);
  assert.deepEqual(readPoolAnnouncement(ev), ann);

  // Forged event signed by another key is rejected
  const forged = poolEvent(priv(99), ann, 1_795_000_000);
  assert.equal(readPoolAnnouncement(forged), null);
});

test("HashpricePosition builders issue, burn, settle, redeem all 4 legs and round-trip NIP-78 announcements", () => {
  const oraclePriv = priv(41);
  const oraclePk = pubX(41);
  const pulseKey = pubX(42);
  const deskPriv = priv(43);
  const deskPk = pubX(43);
  const serverKey = pubX(44);
  const emulatorKey = pubCompressed(45);

  const ctrlId = `${"11".repeat(32)}0000`;
  const longCallId = `${"22".repeat(32)}0000`;
  const shortCallId = `${"33".repeat(32)}0000`;
  const longPutId = `${"44".repeat(32)}0000`;
  const shortPutId = `${"55".repeat(32)}0000`;
  const startBlock = 978_480n;
  const endBlock = 982_800n;
  const collateral = 2_340_000n;
  const strike = 1_110_000n;

  const bound = bindHashpricePosition({
    startBlock,
    endBlock,
    collateral,
    strike,
    oraclePk,
    pulseKey,
    ctrlId,
    longCallId,
    shortCallId,
    longPutId,
    shortPutId,
    serverKey,
    emulatorKey,
  });

  const deskVtxo = new DefaultVtxo.Script({
    pubKey: deskPk,
    serverPubKey: serverKey,
    csvTimelock: { type: "seconds", value: EXIT },
  });
  const checkpoint = CSVMultisigTapscript.encode({
    pubkeys: [serverKey],
    timelock: { type: "seconds", value: EXIT },
  });
  const prevTx = new Transaction().toBytes();

  // 1. Issue q = 3 PH/s
  const issued = buildHashpriceIssue({
    pool: { script: bound.poolScript, coin: { txid: "aa".repeat(32), vout: 0, value: DUST_SATS, prevTx } },
    ctrlId,
    longCallId,
    shortCallId,
    longPutId,
    shortPutId,
    collateral,
    quantity: 3n,
    funding: [{
      coin: { txid: "bb".repeat(32), vout: 0, value: 10_000_000n, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.equal(issued.arkTx.getOutput(0)?.amount, DUST_SATS + 3n * collateral);
  assert.equal(Extension.fromTx(issued.arkTx).getAssetPacket()?.groups.length, 5);

  // 2. Burn q = 1 PH/s across all 4 legs
  const burned = buildHashpriceBurn({
    pool: { script: bound.poolScript, coin: { txid: "cc".repeat(32), vout: 0, value: DUST_SATS + 3n * collateral, prevTx } },
    ctrlId,
    longCallId,
    shortCallId,
    longPutId,
    shortPutId,
    collateral,
    quantity: 1n,
    tokenSpends: [{
      coin: { txid: "dd".repeat(32), vout: 1, value: DUST_SATS, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
      assets: [
        { assetId: longCallId, amount: 3n },
        { assetId: shortCallId, amount: 3n },
        { assetId: longPutId, amount: 3n },
        { assetId: shortPutId, amount: 3n },
      ],
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.equal(burned.arkTx.getOutput(0)?.amount, DUST_SATS + 2n * collateral);
  assert.equal(burned.arkTx.getOutput(1)?.amount, DUST_SATS + collateral);

  // 3. Settle at hashprice = 900,000 sats/PH (difficulty up) AND verify zero hashprice parsing too
  const settledHp = 900_000n;
  const oracleSig = schnorr.sign(hashpriceAttestationDigest(startBlock, endBlock, settledHp), oraclePriv);
  const settled = buildHashpriceSettle({
    pool: { script: bound.poolScript, coin: { txid: "ee".repeat(32), vout: 0, value: DUST_SATS + 2n * collateral, prevTx } },
    ctrlId,
    hashprice: settledHp,
    oracleSig,
    checkpoint,
  });
  assert.equal(hashpriceSettledSats(settled.arkTx), settledHp);

  const zeroSig = schnorr.sign(hashpriceAttestationDigest(startBlock, endBlock, 0n), oraclePriv);
  const settledZero = buildHashpriceSettle({
    pool: { script: bound.poolScript, coin: { txid: "ee".repeat(32), vout: 0, value: DUST_SATS + 2n * collateral, prevTx } },
    ctrlId,
    hashprice: 0n,
    oracleSig: zeroSig,
    checkpoint,
  });
  assert.equal(hashpriceSettledSats(settledZero.arkTx), 0n);

  // 4. Redeem short bundle (2 shortCall + 2 longPut) at 900,000 sats/PH -> pays 2 * (1,230,000 + 210,000) = 2,880,000 sats
  const per = hashpriceLegPayoffs({ collateral, strike, hashprice: settledHp });
  const { built: redeemed, payout } = buildHashpriceRedeem({
    pool: { script: bound.poolScript, coin: { txid: "ff".repeat(32), vout: 0, value: DUST_SATS + 2n * collateral, prevTx } },
    collateral,
    strike,
    settledHashprice: settledHp,
    ctrlId,
    longCallId,
    shortCallId,
    longPutId,
    shortPutId,
    qLongCall: 0n,
    qShortCall: 2n,
    qLongPut: 2n,
    qShortPut: 0n,
    tokenSpends: [{
      coin: { txid: "12".repeat(32), vout: 1, value: DUST_SATS, prevTx },
      tapLeafScript: deskVtxo.forfeit(),
      tapTree: deskVtxo.encode(),
      assets: [
        { assetId: shortCallId, amount: 2n },
        { assetId: longPutId, amount: 2n },
      ],
    }],
    recipientScript: deskVtxo.pkScript,
    checkpoint,
  });
  assert.equal(payout, 2n * per.shortPair);
  assert.equal(payout, 2_880_000n);
  assert.equal(hashpriceSettledSats(redeemed.arkTx), settledHp);

  // 5. NIP-78 HashpricePositionAnnouncement round-trip
  const ann: HashpricePositionAnnouncement = {
    v: 1,
    type: "hashprice_position",
    program_id: HASHPRICE_POSITION_PROGRAM_ID,
    pool_id: `hp-30d-${startBlock}-${endBlock}`,
    days: 30,
    start_block: Number(startBlock),
    end_block: Number(endBlock),
    collateral: collateral.toString(),
    strike: strike.toString(),
    operator_exit_delay: Number(EXIT),
    oracle_pubkey: bytesToHex(oraclePk),
    pulse_key: bytesToHex(pulseKey),
    ctrl_id: ctrlId,
    long_call_id: longCallId,
    short_call_id: shortCallId,
    long_put_id: longPutId,
    short_put_id: shortPutId,
    pool_address: bound.poolAddress,
    genesis_txid: "99".repeat(32),
    sats_per_ph_day: 43_711,
    desk_pubkey: nostrPubkey(deskPriv),
  };
  assert.deepEqual(parseHashpriceAnnouncement(ann), ann);
  const ev = hashpricePoolEvent(deskPriv, ann, 1_795_000_000);
  assert.deepEqual(readHashpricePoolAnnouncement(ev), ann);
  assert.equal(readHashpricePoolAnnouncement(hashpricePoolEvent(priv(98), ann, 1_795_000_000)), null);
});
