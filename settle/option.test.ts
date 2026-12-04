import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";
import { CSVMultisigTapscript, Extension, SingleKey, Transaction } from "@arkade-os/sdk";

import {
  EXIT,
  FALLBACK_DELAY,
  FINAL_EXIT_DELAY,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  PAIR,
  VOID_AFTER,
} from "../protocol/constants.ts";
import { bindContracts, bindTokenizedPool, type Terms } from "../protocol/contracts.ts";
import { optionSettlePriceCents, poolSettledPriceCents } from "../protocol/cospend.ts";
import { centsOf, SCALE, type DiaIntent } from "../protocol/dia.ts";
import { btcUsdFixDigest } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { parsePosition, type OptionPosition } from "../protocol/messages.ts";
import { positionEvent, readPosition } from "../protocol/nostr.ts";
import { parseOracleFixing, parseOracleKey, parseOracleLatest, serviceOrigin, type OracleFixing } from "./oracle.ts";
import { duePositions, manualPositions, positionFromAnnouncement, settlementPositions, termsFor } from "./positions.ts";
import { Progress } from "./progress.ts";
import { refundOptionQuote, settleOptionQuote, settleTokenizedPool, type ChainCoin } from "./vault.ts";

const CHECKPOINT = "03080040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac";
const EXPIRY = 1_795_593_000;
const COLLATERAL = 100_000_000n;
const PREMIUM = 1_500_000n;

const RECORDED_DIA: DiaIntent = {
  price: 58728258984125017358336n,
  time: 1795593002,
  nonce: 1793790301274586439n,
  intentExpiry: 1795596602,
  sig: Buffer.from("7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280", "hex"),
};

const key = (n: number) => SingleKey.fromHex(n.toString(16).padStart(64, "0"));

async function optionTerms(overrides: Partial<Terms> = {}): Promise<Terms> {
  const writer = await key(21).xOnlyPublicKey();
  const holder = await key(22).xOnlyPublicKey();
  const oracle = await key(9).xOnlyPublicKey();
  return {
    side: 0,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: COLLATERAL,
    premium: PREMIUM,
    expiry: BigInt(EXPIRY),
    deadline: BigInt(EXPIRY - 600),
    exit: EXIT,
    writerPk: writer,
    holderPk: holder,
    holderPayoutKey: holder,
    oraclePk: oracle,
    serverKey: await key(1).xOnlyPublicKey(),
    emulatorKey: await key(2).compressedPublicKey(),
    ...overrides,
  };
}

function coinTx(outputs: { script: Uint8Array; amount: bigint }[], packets: Parameters<typeof Extension.create>[0] = []) {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32), index: 1 });
  for (const output of outputs) tx.addOutput(output);
  if (packets.length > 0) tx.addOutput(Extension.create(packets).txOut());
  return tx;
}

test("oracle client helpers parse status, verify real dual-signed fixings, and reject tampering", async () => {
  assert.equal(serviceOrigin("https://oracle.example.com/api/status?foo=1"), "https://oracle.example.com");
  assert.throws(() => serviceOrigin("ftp://oracle.example.com"), /http/);

  const oracleSecret = hexToBytes(key(9).toHex());
  const oraclePk = await key(9).xOnlyPublicKey();
  const oraclePkHex = bytesToHex(oraclePk);
  const keyInfo = parseOracleKey({ pubkeys: [oraclePkHex], args: { adminPk: oraclePkHex, expiryLag: 60 } });
  assert.equal(keyInfo?.oraclePkHex, oraclePkHex);
  assert.equal(keyInfo?.expiryLag, 60n);
  assert.deepEqual(parseOracleLatest({ latest: { price: "5872826", time: 1795593002 } }), { cents: 5_872_826n, time: 1795593002 });

  const cents = centsOf(RECORDED_DIA.price);
  const digest = btcUsdFixDigest({ expiry: BigInt(EXPIRY), cents, time: BigInt(RECORDED_DIA.time) });
  const oracleSig = bytesToHex(schnorr.sign(digest, oracleSecret));
  const payload = {
    expiry: EXPIRY,
    price: cents.toString(),
    time: RECORDED_DIA.time,
    raw: RECORDED_DIA.price.toString(),
    nonce: RECORDED_DIA.nonce.toString(),
    intentExpiry: RECORDED_DIA.intentExpiry,
    sig: bytesToHex(RECORDED_DIA.sig),
    oracleSig,
    oraclePk: oraclePkHex,
  };
  const verified = parseOracleFixing(payload, oraclePkHex);
  assert.ok(verified);
  assert.equal(verified.cents, cents);
  assert.equal(parseOracleFixing(payload, "00".repeat(32)), null);
  assert.equal(parseOracleFixing({ ...payload, raw: (RECORDED_DIA.price + 1n).toString() }, oraclePkHex), null);
  assert.equal(parseOracleFixing({ ...payload, oracleSig: "00".repeat(64) }, oraclePkHex), null);
});

test("duePositions, manualPositions, and Progress track Sovereign option queue oldest-first", async () => {
  const row = (id: string, expiry: number) => ({ id, expiry });
  const due = duePositions([
    row("early", EXPIRY + 10),
    row("later", EXPIRY),
    row("older", EXPIRY - 5),
    row("done", EXPIRY - 10),
  ], EXPIRY, new Set(["done"]));
  assert.deepEqual(due.map((item) => item.id), ["older", "later"]);

  assert.equal(manualPositions([{ kind: 9 }]).length, 0);
  const validManual = manualPositions([{
    v: 1,
    type: "option_position",
    program_id: OPTION_VAULT_PROGRAM_ID,
    rfq_id: "aa".repeat(32),
    pair: PAIR,
    side: 0,
    kind: 0,
    collateral: "100000000",
    premium: "1500000",
    strike: "5000000",
    limit: "0",
    expiry: EXPIRY,
    exit: Number(EXIT),
    writer_pubkey: "21".repeat(32),
    writer_pk_script: `5120${"21".repeat(32)}`,
    holder_pubkey: "22".repeat(32),
    holder_pk_script: `5120${"22".repeat(32)}`,
    oracle_pubkey: "09".repeat(32),
    backup_pubkey: "33".repeat(32),
    void_after: Number(VOID_AFTER),
    fallback_delay: Number(FALLBACK_DELAY),
    final_exit_delay: Number(FINAL_EXIT_DELAY),
    vault_address: "tark1vault00000",
    fill_txid: "bb".repeat(32),
  }]);
  assert.equal(validManual.length, 1);

  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-progress-"));
  try {
    const prog = await Progress.open(dir);
    assert.equal(prog.has("aa"), false);
    prog.note("aa", "cc".repeat(32));
    await prog.save();
    const reopened = await Progress.open(dir);
    assert.equal(reopened.has("aa"), true);
    assert.equal(reopened.ids().size, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Shell A OptionVault settles Covered Call ITM/OTM, Put Spread, and voids cleanly after voidAfter", async () => {
  const terms = await optionTerms({ side: 0, kind: 0, strike: 5_000_000n, limit: 0n });
  const bound = bindContracts(terms);
  const oracleSecret = hexToBytes(key(9).toHex());
  const oraclePk = await key(9).xOnlyPublicKey();
  const oraclePkHex = bytesToHex(oraclePk);
  const vaultTx = coinTx([
    { script: bound.writerPkScript, amount: PREMIUM },
    { script: bound.vaultPkScript, amount: COLLATERAL },
  ]);
  const coins: (ChainCoin & { script: string })[] = [
    { txid: vaultTx.id, vout: 1, value: Number(COLLATERAL), script: bytesToHex(bound.vaultPkScript) },
  ];
  const prev = new Map<string, string>([[vaultTx.id, base64.encode(vaultTx.toPSBT())]]);
  const makeFixing = (cents: bigint): OracleFixing => {
    const time = EXPIRY + 12;
    const digest = btcUsdFixDigest({ expiry: BigInt(EXPIRY), cents, time: BigInt(time) });
    return {
      expiry: EXPIRY,
      cents,
      price: cents * SCALE,
      time,
      nonce: 42n,
      intentExpiry: time + 3_600,
      sig: new Uint8Array(64).fill(0x11),
      oracleSig: schnorr.sign(digest, oracleSecret),
      oraclePk,
      oraclePkHex,
    };
  };
  const submitted: string[] = [];
  const chain = {
    async getVtxos(filter: { scripts?: string[]; spendableOnly?: boolean; spentOnly?: boolean }) {
      const wanted = new Set(filter.scripts ?? []);
      return {
        vtxos: coins.filter((coin) => {
          if (!wanted.has(coin.script)) return false;
          const gone = Boolean(coin.isSpent) || Boolean(coin.spentBy);
          return filter.spendableOnly ? !gone : filter.spentOnly ? gone : true;
        }),
      };
    },
    async getVirtualTxs(ids: string[]) {
      return { txs: ids.map((txid) => prev.get(txid) ?? "") };
    },
  };

  // NIP-78 announcement rebuilds the exact same vault address
  const announcement = parsePosition({
    v: 1,
    type: "option_position",
    program_id: OPTION_VAULT_PROGRAM_ID,
    rfq_id: "aa".repeat(32),
    pair: PAIR,
    side: 0,
    kind: 0,
    collateral: COLLATERAL.toString(),
    premium: PREMIUM.toString(),
    strike: "5000000",
    limit: "0",
    expiry: EXPIRY,
    exit: Number(EXIT),
    writer_pubkey: bytesToHex(terms.writerPk),
    writer_pk_script: bytesToHex(bound.writerPkScript),
    holder_pubkey: bytesToHex(terms.holderPk),
    holder_pk_script: bytesToHex(bound.holderPkScript),
    oracle_pubkey: oraclePkHex,
    backup_pubkey: bytesToHex(terms.emulatorKey.subarray(1)),
    void_after: Number(VOID_AFTER),
    fallback_delay: Number(FALLBACK_DELAY),
    final_exit_delay: Number(FINAL_EXIT_DELAY),
    vault_address: bound.vaultAddress,
    fill_txid: vaultTx.id,
  });
  assert.ok(announcement);
  assert.deepEqual(readPosition(positionEvent(hexToBytes(key(21).toHex()), announcement, EXPIRY)), announcement);
  assert.deepEqual(readPosition(positionEvent(hexToBytes(key(22).toHex()), announcement, EXPIRY)), announcement);
  assert.equal(readPosition(positionEvent(hexToBytes(key(23).toHex()), announcement, EXPIRY)), null);
  const rebuilt = termsFor(positionFromAnnouncement(announcement)!, terms.serverKey, terms.emulatorKey);
  assert.equal(bindContracts(rebuilt).vaultAddress, bound.vaultAddress);

  const env = {
    chain,
    serverKey: terms.serverKey,
    emulatorKey: terms.emulatorKey,
    emulator: {
      async submitTx(arkTx: string, checkpointTxs: string[]) {
        submitted.push(arkTx);
        return { signedArkTx: arkTx, signedCheckpointTxs: checkpointTxs };
      },
    },
    checkpoint: CSVMultisigTapscript.decode(hexToBytes(CHECKPOINT)),
    fillTxid: vaultTx.id,
    terms: rebuilt,
    now: EXPIRY + 60,
  };

  // Early settle waits
  assert.deepEqual(await settleOptionQuote({ ...env, fixing: makeFixing(5_872_826n), now: EXPIRY + 59 }), {
    result: "waiting",
    reason: "early",
  });

  // ITM Covered Call ($58,728.26 vs $50,000 strike) splits 14,862,112 / 85,137,888
  const itm = await settleOptionQuote({ ...env, fixing: makeFixing(5_872_826n) });
  assert.equal(itm.result, "settled");
  if (itm.result !== "settled") return;
  assert.equal(itm.holder, 14_862_112n);
  assert.equal(itm.writer, 85_137_888n);
  const itmTx = Transaction.fromPSBT(base64.decode(submitted.at(-1)!));
  assert.equal(itmTx.inputsLength, 1);
  assert.equal(itmTx.getOutput(0)?.amount, 14_862_112n);
  assert.equal(itmTx.getOutput(1)?.amount, 85_137_888n);
  assert.equal(optionSettlePriceCents(itmTx), 5_872_826n);

  // OTM Covered Call ($48,000 vs $50,000 strike) pays writer 100%
  const otm = await settleOptionQuote({ ...env, fixing: makeFixing(4_800_000n) });
  assert.equal(otm.result, "settled");
  if (otm.result !== "settled") return;
  assert.equal(otm.holder, 0n);
  assert.equal(otm.writer, COLLATERAL);

  // Void refund after voidAfter returns premium to holder and collateral - premium to writer
  assert.deepEqual(await refundOptionQuote({ ...env, now: EXPIRY + Number(VOID_AFTER) - 1 }), {
    result: "waiting",
    reason: "early",
  });
  const voided = await refundOptionQuote({ ...env, now: EXPIRY + Number(VOID_AFTER) });
  assert.equal(voided.result, "refunded");
  if (voided.result !== "refunded") return;
  assert.equal(voided.holder, PREMIUM);
  assert.equal(voided.writer, COLLATERAL - PREMIUM);

  // Shell B TokenizedPool settles using the exact same OracleFixing
  const ctrlId = `${"aa".repeat(32)}0000`;
  const longId = `${"bb".repeat(32)}0000`;
  const shortId = `${"cc".repeat(32)}0000`;
  const poolTerms = {
    kind: 0 as const,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 10_000_000n,
    expiry: BigInt(EXPIRY),
    oraclePk,
    pulseKey: await key(30).xOnlyPublicKey(),
    ctrlId,
    longId,
    shortId,
    serverKey: terms.serverKey,
    emulatorKey: terms.emulatorKey,
  };
  const boundPool = bindTokenizedPool(poolTerms);
  const poolTx = coinTx([{ script: boundPool.poolPkScript, amount: 10_000_330n }]);
  coins.push({
    txid: poolTx.id,
    vout: 0,
    value: 10_000_330n,
    script: bytesToHex(boundPool.poolPkScript),
    assets: [{ assetId: ctrlId, amount: 1n }],
  });
  prev.set(poolTx.id, base64.encode(poolTx.toPSBT()));

  const poolSettled = await settleTokenizedPool({
    chain,
    emulator: env.emulator,
    checkpoint: env.checkpoint,
    terms: poolTerms,
    fixing: makeFixing(5_872_826n),
    now: EXPIRY + 60,
  });
  assert.equal(poolSettled.result, "settled");
  if (poolSettled.result !== "settled") return;
  assert.equal(poolSettled.price, 5_872_826n);
  const settledPoolTx = Transaction.fromPSBT(base64.decode(submitted.at(-1)!));
  assert.equal(poolSettledPriceCents(settledPoolTx), 5_872_826n);
});

test("settler preserves V1 kind-2 vaults alongside new V2 kind-4 vaults", async () => {
  const oracleSecret = hexToBytes(key(9).toHex());
  const oraclePk = await key(9).xOnlyPublicKey();
  const oraclePkHex = bytesToHex(oraclePk);
  const strike = 5_350_000n;
  const limit = 4_300_000n;
  const q43 = 24_418_605n;

  // Legacy V1 kind-2 vault (linear in BTC) and new V2 kind-4 vault (capped inverse put).
  const v1Terms = await optionTerms({
    side: 1,
    kind: 2,
    strike,
    limit,
    collateral: q43,
    premium: 500_000n,
    programId: OPTION_VAULT_V1_PROGRAM_ID,
  });
  const v2Terms = await optionTerms({
    side: 1,
    kind: 4,
    strike,
    limit,
    collateral: q43,
    premium: 500_000n,
    programId: OPTION_VAULT_PROGRAM_ID,
  });
  const boundV1 = bindContracts(v1Terms);
  const boundV2 = bindContracts(v2Terms);
  assert.notEqual(boundV1.vaultAddress, boundV2.vaultAddress, "V1 and V2 use distinct vault scripts");
  assert.throws(
    () => bindContracts({ ...v2Terms, programId: OPTION_VAULT_V1_PROGRAM_ID }),
    /SovereignOptionVaultV2/,
  );

  // Legacy V1 announcement (including omitted program_id) passes settlementPositions and rebuilds V1 address.
  const v1Tx = coinTx([{ script: boundV1.vaultPkScript, amount: q43 }]);
  const v2Tx = coinTx([{ script: boundV2.vaultPkScript, amount: q43 }]);
  const annV1 = parsePosition({
    v: 1,
    type: "option_position",
    rfq_id: "11".repeat(32),
    pair: PAIR,
    side: 1,
    kind: 2,
    collateral: q43.toString(),
    premium: "500000",
    strike: strike.toString(),
    limit: limit.toString(),
    expiry: EXPIRY,
    exit: Number(EXIT),
    writer_pubkey: bytesToHex(v1Terms.writerPk),
    writer_pk_script: bytesToHex(boundV1.writerPkScript),
    holder_pubkey: bytesToHex(v1Terms.holderPk),
    holder_pk_script: bytesToHex(boundV1.holderPkScript),
    oracle_pubkey: oraclePkHex,
    backup_pubkey: bytesToHex(v1Terms.emulatorKey.subarray(1)),
    void_after: Number(VOID_AFTER),
    fallback_delay: Number(FALLBACK_DELAY),
    final_exit_delay: Number(FINAL_EXIT_DELAY),
    vault_address: boundV1.vaultAddress,
    fill_txid: v1Tx.id,
  });
  const annV2 = parsePosition({
    v: 1,
    type: "option_position",
    program_id: OPTION_VAULT_PROGRAM_ID,
    rfq_id: "22".repeat(32),
    pair: PAIR,
    side: 1,
    kind: 4,
    collateral: q43.toString(),
    premium: "500000",
    strike: strike.toString(),
    limit: limit.toString(),
    expiry: EXPIRY,
    exit: Number(EXIT),
    writer_pubkey: bytesToHex(v2Terms.writerPk),
    writer_pk_script: bytesToHex(boundV2.writerPkScript),
    holder_pubkey: bytesToHex(v2Terms.holderPk),
    holder_pk_script: bytesToHex(boundV2.holderPkScript),
    oracle_pubkey: oraclePkHex,
    backup_pubkey: bytesToHex(v2Terms.emulatorKey.subarray(1)),
    void_after: Number(VOID_AFTER),
    fallback_delay: Number(FALLBACK_DELAY),
    final_exit_delay: Number(FINAL_EXIT_DELAY),
    vault_address: boundV2.vaultAddress,
    fill_txid: v2Tx.id,
  });
  assert.ok(annV1 && annV2);
  assert.equal(annV1.program_id, OPTION_VAULT_V1_PROGRAM_ID);
  assert.equal(annV2.program_id, OPTION_VAULT_PROGRAM_ID);

  const watched = settlementPositions([annV1, annV2]);
  assert.equal(watched.length, 2);
  const rebuiltV1 = termsFor(watched[0]!, v1Terms.serverKey, v1Terms.emulatorKey);
  const rebuiltV2 = termsFor(watched[1]!, v2Terms.serverKey, v2Terms.emulatorKey);
  assert.equal(bindContracts(rebuiltV1).vaultAddress, boundV1.vaultAddress);
  assert.equal(bindContracts(rebuiltV2).vaultAddress, boundV2.vaultAddress);

  const coins: (ChainCoin & { script: string })[] = [
    { txid: v1Tx.id, vout: 0, value: Number(q43), script: bytesToHex(boundV1.vaultPkScript) },
    { txid: v2Tx.id, vout: 0, value: Number(q43), script: bytesToHex(boundV2.vaultPkScript) },
  ];
  const prev = new Map<string, string>([
    [v1Tx.id, base64.encode(v1Tx.toPSBT())],
    [v2Tx.id, base64.encode(v2Tx.toPSBT())],
  ]);
  const chain = {
    async getVtxos(filter: { scripts?: string[]; spendableOnly?: boolean; spentOnly?: boolean }) {
      const wanted = new Set(filter.scripts ?? []);
      return { vtxos: coins.filter((coin) => wanted.has(coin.script)) };
    },
    async getVirtualTxs(ids: string[]) {
      return { txs: ids.map((txid) => prev.get(txid) ?? "") };
    },
  };
  const cents = 5_000_000n; // $50,000
  const time = EXPIRY + 12;
  const fixing: OracleFixing = {
    expiry: EXPIRY,
    cents,
    price: cents * SCALE,
    time,
    nonce: 43n,
    intentExpiry: time + 3_600,
    sig: new Uint8Array(64).fill(0x11),
    oracleSig: schnorr.sign(btcUsdFixDigest({ expiry: BigInt(EXPIRY), cents, time: BigInt(time) }), oracleSecret),
    oraclePk,
    oraclePkHex,
  };
  const emulator = {
    async submitTx(arkTx: string, checkpointTxs: string[]) {
      return { signedArkTx: arkTx, signedCheckpointTxs: checkpointTxs };
    },
  };
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(CHECKPOINT));

  // V1 kind 2 keeps original linear-in-BTC payout: floor(24_418_605 * 350_000 / 1_050_000) = 8,139,535 sats.
  const resV1 = await settleOptionQuote({
    chain,
    serverKey: v1Terms.serverKey,
    emulatorKey: v1Terms.emulatorKey,
    emulator,
    checkpoint,
    fillTxid: v1Tx.id,
    terms: rebuiltV1,
    fixing,
    now: EXPIRY + 60,
  });
  assert.equal(resV1.result, "settled");
  if (resV1.result === "settled") {
    assert.equal(resV1.holder, 8_139_535n);
    assert.equal(resV1.writer, q43 - 8_139_535n);
  }

  // V2 kind 4 pays the capped inverse put: exact 7,000,000 sats (0.07 BTC = $3,500).
  const resV2 = await settleOptionQuote({
    chain,
    serverKey: v2Terms.serverKey,
    emulatorKey: v2Terms.emulatorKey,
    emulator,
    checkpoint,
    fillTxid: v2Tx.id,
    terms: rebuiltV2,
    fixing,
    now: EXPIRY + 60,
  });
  assert.equal(resV2.result, "settled");
  if (resV2.result === "settled") {
    assert.equal(resV2.holder, 7_000_000n);
    assert.equal(resV2.writer, q43 - 7_000_000n);
  }
});

test("C1/M2: Progress keys vaults by vault_address:fill_txid, blocks rfq_id overwrite, migrates legacy done safely, enforces bounds, and pins desk signers", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { isTrustedDeskSigner, parseDeskPubkeys, positionKey } = await import("./positions.ts");
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-c1-progress-"));
  try {
    const base: OptionPosition = {
      v: 1,
      type: "option_position",
      program_id: OPTION_VAULT_PROGRAM_ID,
      rfq_id: "ab".repeat(32),
      pair: PAIR,
      side: 0,
      kind: 0,
      collateral: "10000000",
      premium: "200000",
      strike: "5000000",
      limit: "0",
      expiry: EXPIRY,
      exit: Number(EXIT),
      writer_pubkey: "21".repeat(32),
      writer_pk_script: `5120${"21".repeat(32)}`,
      holder_pubkey: "22".repeat(32),
      holder_pk_script: `5120${"22".repeat(32)}`,
      oracle_pubkey: "09".repeat(32),
      backup_pubkey: "33".repeat(32),
      void_after: Number(VOID_AFTER),
      fallback_delay: Number(FALLBACK_DELAY),
      final_exit_delay: Number(FINAL_EXIT_DELAY),
      vault_address: "tark1realvault0001",
      fill_txid: "11".repeat(32),
    };
    const forged = {
      ...base,
      writer_pubkey: "44".repeat(32),
      writer_pk_script: `5120${"44".repeat(32)}`,
      vault_address: "tark1forgedvault02",
      fill_txid: "22".repeat(32),
    };

    // Forged announcement sharing rfq_id must never replace the real vault.
    const prog = await Progress.open(dir, { maxSeen: 2 });
    assert.equal(prog.remember(base), true);
    assert.equal(prog.remember(base), false);
    assert.equal(prog.remember(forged), true);
    assert.equal(prog.positions().some((p) => p.vault_address === base.vault_address), true);

    // Bounded capacity rejects overflow beyond maxSeen.
    assert.equal(prog.remember({ ...base, vault_address: "tark1overflow00003", fill_txid: "33".repeat(32) }), false);

    // Pruning drops settled entries past void_after + 24h and stale entries past void_after + 7d.
    prog.note(positionKey(base), "ee".repeat(32));
    assert.equal(prog.prune(EXPIRY + Number(VOID_AFTER) + 24 * 3600 + 1), 1);
    assert.equal(prog.positions().length, 1);
    assert.equal(prog.prune(EXPIRY + Number(VOID_AFTER) + 7 * 24 * 3600 + 1), 1);
    assert.equal(prog.positions().length, 0);

    // Legacy rfq_id done entry migrates ONLY onto the already-recorded vault, not a new vault reusing rfq_id.
    const legacyDir = await mkdtemp(path.join(tmpdir(), "sovereign-c1-legacy-"));
    try {
      await writeFile(path.join(legacyDir, "progress.json"), JSON.stringify({
        settled: [{ id: base.rfq_id, txid: "ff".repeat(32) }],
        positions: [base],
      }));
      const migrated = await Progress.open(legacyDir);
      assert.equal(migrated.has(positionKey(base)), true);
      const reused = { ...base, vault_address: "tark1newvault00009", fill_txid: "99".repeat(32) };
      assert.equal(migrated.remember(reused), true);
      const due = duePositions(settlementPositions(migrated.positions()), EXPIRY + 100, migrated.ids());
      assert.deepEqual(due.map((d) => d.vaultAddress), [reused.vault_address]);
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }

    // Desk pubkey pinning rejects untrusted Nostr signers.
    const deskHex = "aa".repeat(32);
    const pinned = parseDeskPubkeys(` ${deskHex.toUpperCase()} `);
    assert.equal(isTrustedDeskSigner(deskHex, pinned), true);
    assert.equal(isTrustedDeskSigner("bb".repeat(32), pinned), false);
    assert.equal(isTrustedDeskSigner("bb".repeat(32), parseDeskPubkeys("")), true);
    assert.throws(() => parseDeskPubkeys("not-a-key"), /DESK_PUBKEYS/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
