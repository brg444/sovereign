import assert from "node:assert/strict";
import test from "node:test";

import { CSVMultisigTapscript, DefaultVtxo, Extension, Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import { DUST_SATS, EXIT, TOKENIZED_POOL_PROGRAM_ID } from "./constants.ts";
import { bindTokenizedPool } from "./contracts.ts";
import { poolSettledPriceCents } from "./cospend.ts";
import { bytesToHex } from "./hex.ts";
import { nostrPubkey, poolEvent, readPoolAnnouncement } from "./nostr.ts";
import {
  buildPoolBurn,
  buildPoolIssue,
  buildPoolRedeem,
  parsePoolAnnouncement,
  poolTokenPayoffs,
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
