import assert from "node:assert/strict";
import test from "node:test";

import { SingleKey, Transaction } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { EXIT, type OptionSide } from "../protocol/constants.ts";
import { bindContracts, payoutVtxo, type Terms } from "../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import type { QuoteRow } from "./book.ts";
import { buildIntentFillOutputs, fillQuote, recoverFilled, selectFloat } from "./fill.ts";
import { minCoinExpiry } from "./guards.ts";

const userScriptHex = "5120" + "11".repeat(32);
const deskScriptHex = "5120" + "22".repeat(32);
const vaultScript = "5120" + "33".repeat(32);
const intentScript = "5120" + "44".repeat(32);

function side0FillPsbt() {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: new Uint8Array(32).fill(1), index: 0 });
  tx.addInput({ txid: new Uint8Array(32).fill(2), index: 0 });
  tx.addOutput({ script: hexToBytes(userScriptHex), amount: 1_500_000n });
  tx.addOutput({ script: hexToBytes(vaultScript), amount: 100_000_000n });
  return { id: tx.id, b64: base64.encode(tx.toPSBT()) };
}

function side1FillPsbt() {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: new Uint8Array(32).fill(3), index: 0 });
  tx.addInput({ txid: new Uint8Array(32).fill(4), index: 0 });
  tx.addOutput({ script: hexToBytes(deskScriptHex), amount: 3_000_000n });
  tx.addOutput({ script: hexToBytes(vaultScript), amount: 50_000_000n });
  return { id: tx.id, b64: base64.encode(tx.toPSBT()) };
}

test("buildIntentFillOutputs satisfies OptionIntent covenant for both side 0 and side 1", () => {
  const u = hexToBytes(userScriptHex);
  const s = hexToBytes(deskScriptHex);
  const v = hexToBytes(vaultScript);

  // side 0: Covered Call writer locks 1 BTC + 5,000 sat overpayment; desk funds 1.5M premium with 2M coin
  const s0 = buildIntentFillOutputs({
    side: 0,
    locked: 100_005_000n,
    deskSum: 2_000_000n,
    collateral: 100_000_000n,
    premium: 1_500_000n,
    userPkScript: u,
    solverPkScript: s,
    vaultPkScript: v,
  });
  assert.deepEqual(s0, [
    { script: u, amount: 1_505_000n },
    { script: v, amount: 100_000_000n },
    { script: s, amount: 500_000n },
  ]);

  // side 0 with sub-dust desk change (200 sats): folded into user output 0 so no dust output is emitted
  const s0Dust = buildIntentFillOutputs({
    side: 0,
    locked: 100_000_000n,
    deskSum: 1_500_200n,
    collateral: 100_000_000n,
    premium: 1_500_000n,
    userPkScript: u,
    solverPkScript: s,
    vaultPkScript: v,
  });
  assert.deepEqual(s0Dust, [
    { script: u, amount: 1_500_200n },
    { script: v, amount: 100_000_000n },
  ]);

  // side 1: Option buyer locks 3M premium + 1,000 sat change; desk funds 50M collateral with 60M coin
  const s1 = buildIntentFillOutputs({
    side: 1,
    locked: 3_001_000n,
    deskSum: 60_000_000n,
    collateral: 50_000_000n,
    premium: 3_000_000n,
    userPkScript: u,
    solverPkScript: s,
    vaultPkScript: v,
  });
  assert.deepEqual(s1, [
    { script: s, amount: 13_000_000n },
    { script: v, amount: 50_000_000n },
    { script: u, amount: 1_000n },
  ]);
});

test("recoverFilled classifies both side 0 (Covered Call) and side 1 (Protect) spent intents", async () => {
  for (const [side, fill, userLock, col, prem] of [
    [0 as OptionSide, side0FillPsbt(), 100_000_000, 100_000_000n, 1_500_000n],
    [1 as OptionSide, side1FillPsbt(), 3_000_000, 50_000_000n, 3_000_000n],
  ] as const) {
    const client = {
      indexer: {
        async getVtxos(filter: { scripts?: string[]; spentOnly?: boolean }) {
          if (filter.scripts?.[0] === vaultScript) {
            return { vtxos: [{ txid: fill.id, value: Number(col) }] };
          }
          return { vtxos: [{ value: userLock, arkTxId: fill.id, spentBy: fill.id }] };
        },
        async getVirtualTxs() {
          return { txs: [fill.b64] };
        },
      },
    };
    const txid = await recoverFilled(client as never, hexToBytes(userScriptHex), intentScript, {
      side,
      collateral: col,
      premium: prem,
      now: 1_790_380_800,
      deadline: 1_790_380_900,
      vaultScript,
    });
    assert.equal(txid, fill.id, `side ${side} recovery failed`);
  }
});

test("selectFloat skips short-expiry coins and caps input count", () => {
  const minExpiry = minCoinExpiry(1_700_000_000);
  const short = { txid: "aa".repeat(32), vout: 0, value: 100_000, expiresAt: new Date((minExpiry - 1) * 1000) };
  const long = { txid: "bb".repeat(32), vout: 0, value: 60_000, expiresAt: new Date(minExpiry * 1000) };
  const noExpiry = { txid: "cc".repeat(32), vout: 0, value: 50_000 };

  assert.deepEqual(selectFloat([short, long], 50_000n, minExpiry), [long]);
  assert.equal(selectFloat([short], 50_000n, minExpiry), null);
  assert.deepEqual(selectFloat([short, noExpiry], 50_000n, minExpiry), [noExpiry]);

  const tiny = Array.from({ length: 10 }, (_, i) => ({ txid: i.toString(16).padStart(64, "0"), vout: 0, value: 10_000 }));
  assert.equal(selectFloat(tiny, 50_000n, undefined, { maxInputs: 4 }), null);
});

async function optionFixture(side: OptionSide, expiry: number, deadline: number) {
  const serverKey = await SingleKey.fromHex("11".repeat(32)).xOnlyPublicKey();
  const emulatorKey = await SingleKey.fromHex("22".repeat(32)).compressedPublicKey();
  const deskPk = await SingleKey.fromHex("33".repeat(32)).xOnlyPublicKey();
  const clientPk = await SingleKey.fromHex("44".repeat(32)).xOnlyPublicKey();
  const oraclePk = await SingleKey.fromHex("55".repeat(32)).xOnlyPublicKey();
  const writerPk = side === 0 ? clientPk : deskPk;
  const holderPk = side === 0 ? deskPk : clientPk;
  const terms: Terms = {
    side,
    kind: 0,
    strike: 11_500_000n,
    limit: 0n,
    collateral: 100_000_000n,
    premium: 1_500_000n,
    expiry: BigInt(expiry),
    deadline: BigInt(deadline),
    exit: EXIT,
    writerPk,
    holderPk,
    oraclePk,
    serverKey,
    emulatorKey,
  };
  const bound = bindContracts(terms);
  const deskScript = payoutVtxo(deskPk, serverKey, EXIT);
  const row: QuoteRow = {
    rfqId: "66".repeat(32),
    side,
    kind: 0,
    collateral: "100000000",
    premium: "1500000",
    strike: "11500000",
    limit: "0",
    expiry,
    deadline,
    validUntil: deadline,
    exit: Number(EXIT),
    writerPubkey: bytesToHex(writerPk),
    writerPkScript: bytesToHex(bound.writerPkScript),
    holderPubkey: bytesToHex(holderPk),
    holderPkScript: bytesToHex(bound.holderPkScript),
    oraclePubkey: bytesToHex(oraclePk),
    backupPubkey: bytesToHex(emulatorKey.subarray(1)),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    intentAddress: bound.intentAddress,
    vaultAddress: bound.vaultAddress,
    status: "open",
    createdAt: deadline - 60,
    clientPubkey: bytesToHex(clientPk),
  };
  return { terms, bound, deskScript, row };
}

test("fillQuote enforces coin expiry, checkFill guard, and exact float outlay for side 0 Covered Call", async () => {
  const now = 1_700_000_000;
  const expiry = now + 30 * 86_400; // 30-day Covered Call (reboardable)
  const deadline = now + 60;
  const minExpiry = minCoinExpiry(expiry, now); // caps at now + 3600s reboard runway
  const { terms, bound, deskScript, row } = await optionFixture(0, expiry, deadline);
  const mockClient = (utxos: { txid: string; vout: number; value: number; expiresAt?: Date }[]) => ({
    contract: () => ({
      pkScript: bound.intentPkScript,
      getUtxos: async () => utxos,
      functions: {
        finalize() {
          throw new Error("should not finalize");
        },
      },
    }),
    indexer: {
      getVtxos: async () => ({ vtxos: [] }),
      getVirtualTxs: async () => ({ txs: [] }),
    },
  });

  const shortCoin = { txid: "aa".repeat(32), vout: 0, value: 100_000_000, expiresAt: new Date((minExpiry - 10) * 1000) };
  const declinedShort = await fillQuote({
    client: mockClient([shortCoin]) as never,
    termsFor: () => terms,
    deskScript,
    row,
    now,
    float: [{ txid: "bb".repeat(32), vout: 0, value: 2_000_000, expiresAt: new Date((minExpiry + 600) * 1000) }],
  });
  assert.equal(declinedShort.result, "declined");
  assert.equal(declinedShort.reason, "coin_expiry");

  // 7-day VTXO is plenty for a 30-day Covered Call because OptionVault.reboard() renews it
  const sevenDayCoin = { txid: "cc".repeat(32), vout: 0, value: 100_000_000, expiresAt: new Date((now + 7 * 86_400) * 1000) };
  const declinedPrice = await fillQuote({
    client: mockClient([sevenDayCoin]) as never,
    termsFor: () => terms,
    deskScript,
    row,
    now,
    float: [{ txid: "bb".repeat(32), vout: 0, value: 2_000_000, expiresAt: new Date((now + 7 * 86_400) * 1000) }],
    checkFill: async () => "decline",
  });
  assert.equal(declinedPrice.result, "declined");
  assert.equal(declinedPrice.reason, "price_moved");

  // Desk needs only 1.5M premium (not 1 BTC) on side 0; 1M float is short
  const shortFloat = await fillQuote({
    client: mockClient([sevenDayCoin]) as never,
    termsFor: () => terms,
    deskScript,
    row,
    now,
    float: [{ txid: "bb".repeat(32), vout: 0, value: 1_000_000, expiresAt: new Date((now + 7 * 86_400) * 1000) }],
    checkFill: async () => "allow",
  });
  assert.equal(shortFloat.result, "short");
});

test("M-A/B-NEW-2: side-1 overfunded intent with builder fee emits userChange at outputs[2] before builder", () => {
  const builderScriptHex = "5120" + "55".repeat(32);
  const outs = buildIntentFillOutputs({
    side: 1,
    collateral: 100_000_000n,
    premium: 2_000_000n,
    builderFee: 100_000n,
    builderPkScript: hexToBytes(builderScriptHex),
    locked: 2_100_331n, // overfunded by 331 sats (> DUST_SATS)
    deskSum: 100_100_000n,
    userPkScript: hexToBytes(userScriptHex),
    solverPkScript: hexToBytes(deskScriptHex),
    vaultPkScript: hexToBytes(vaultScript),
  });
  assert.equal(outs.length, 4);
  assert.equal(bytesToHex(outs[0]!.script), deskScriptHex);
  assert.equal(outs[0]!.amount, 2_100_000n);
  assert.equal(bytesToHex(outs[1]!.script), vaultScript);
  assert.equal(outs[1]!.amount, 100_000_000n);
  // OptionIntentV1 requires overfunding change at tx.outputs[2].
  assert.equal(bytesToHex(outs[2]!.script), userScriptHex);
  assert.equal(outs[2]!.amount, 331n);
  assert.equal(bytesToHex(outs[3]!.script), builderScriptHex);
  assert.equal(outs[3]!.amount, 100_000n);
});
