import assert from "node:assert/strict";
import test from "node:test";

import { Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { PAIR } from "../protocol/constants.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { bindContracts } from "../protocol/option-contracts.ts";
import {
  applyUpdate,
  baselineDefaultAddress,
  canForget,
  classifyError,
  createSovereignClient,
  fillFundingTxidFromPsbt,
  fromAnnouncement,
  fromQuote,
  isRfqReady,
  isWatched,
  networkProfile,
  normalizeRefusalCode,
  OPTION_GOLDEN_VECTORS,
  recoverAnnouncement,
  resolveClientConfig,
  verifiedSignerKey,
  type ChainUpdate,
  type FirmQuote,
  type Position,
} from "./index.ts";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const TX1 = "1".repeat(64);
const TX2 = "2".repeat(64);
const TX3 = "3".repeat(64);
const TX4 = "4".repeat(64);
const TX5 = "5".repeat(64);

function makeQuote(overrides: Partial<FirmQuote> = {}): FirmQuote {
  return {
    rfqId: "rfq-1",
    desk: "Sovereign",
    deskPubkey: HEX_A,
    validUntil: 1_750_000_060,
    side: 0,
    kind: 0,
    strike: "11500000",
    limit: "0",
    collateral: "10000000",
    premium: "150000",
    expiry: 1_752_592_000,
    deadline: 1_750_000_060,
    exit: 2048,
    voidAfter: 86400,
    fallbackDelay: 22016,
    finalExitDelay: 108032,
    writerPubkey: HEX_C,
    writerPkScript: `5120${HEX_C}`,
    holderPubkey: HEX_A,
    holderPkScript: `5120${HEX_A}`,
    oraclePubkey: HEX_B,
    backupPubkey: "d".repeat(64),
    programId: "SovereignOptionVaultV2",
    intentAddress: "tark1intent",
    vaultAddress: "tark1vault",
    userAddress: "tark1user",
    userPubkey: HEX_C,
    userPkScript: `5120${HEX_C}`,
    sendSats: "10000000",
    ...overrides,
  };
}

function makeUpdate(overrides: Partial<ChainUpdate> = {}): ChainUpdate {
  return {
    phase: "open",
    refundable: false,
    fundingTxid: "",
    closeTxid: "",
    fillTxid: "",
    refundTxid: "",
    vaultTxid: "",
    vault: "none",
    unrolled: false,
    settleTxid: "",
    received: "",
    fixCents: "",
    ...overrides,
  };
}

test("rfqReady requires backupPubkey distinct from desk and oracle on mainnet", () => {
  const mutiny = resolveClientConfig({
    network: "mutinynet",
    desks: [{ name: "Desk", pubkey: HEX_A }],
    oraclePubkey: HEX_B,
  });
  assert.equal(isRfqReady(mutiny), true);

  const mainNoBackup = resolveClientConfig({
    network: "bitcoin",
    desks: [{ name: "Desk", pubkey: HEX_A }],
    oraclePubkey: HEX_B,
  });
  assert.equal(isRfqReady(mainNoBackup), false);

  const mainReusedBackup = resolveClientConfig({
    network: "bitcoin",
    desks: [{ name: "Desk", pubkey: HEX_A }],
    oraclePubkey: HEX_B,
    backupPubkey: HEX_B,
  });
  assert.equal(mainReusedBackup.backupPubkey, null);
  assert.equal(isRfqReady(mainReusedBackup), false);

  const mainValid = resolveClientConfig({
    network: "bitcoin",
    desks: [{ name: "Desk", pubkey: HEX_A }],
    oraclePubkey: HEX_B,
    backupPubkey: HEX_C,
  });
  assert.equal(isRfqReady(mainValid), true);
});

test("baselineDefaultAddress always passes verifiedSignerKey for both mainnet and mutinynet", () => {
  const priv = (n: number) => {
    const b = new Uint8Array(32);
    b[31] = n;
    return b;
  };
  const serverKey = secp256k1.getPublicKey(priv(1), true);
  const signerHex = bytesToHex(schnorr.getPublicKey(priv(9)));

  for (const net of ["bitcoin", "mutinynet"] as const) {
    const profile = networkProfile(net);
    const base = baselineDefaultAddress(signerHex, serverKey, profile);
    const verified = verifiedSignerKey(base.address, signerHex, serverKey, profile.exit);
    assert.ok(verified);
    assert.equal(bytesToHex(verified), signerHex);
  }
});

test("applyUpdate keeps fillTxid, refundTxid, and vaultTxid cleanly separated across refund and vault renewal", () => {
  // 1. Intent cancel-refund sets refundTxid and NEVER pollutes fillTxid.
  const sending = fromQuote(makeQuote(), 10_000_000, "", 10_000_000n, 1_750_000_000);
  const refundedRes = applyUpdate(
    sending,
    makeUpdate({ phase: "refunded", fundingTxid: TX1, closeTxid: TX2, refundTxid: TX2 }),
    1_750_000_100,
  );
  assert.equal(refundedRes.action, "update");
  if (refundedRes.action === "update") {
    assert.equal(refundedRes.position.status, "returned");
    assert.equal(refundedRes.position.fundingTxid, TX1);
    assert.equal(refundedRes.position.refundTxid, TX2);
    assert.equal(refundedRes.position.fillTxid, "");
  }

  // 2. Filled vault records immutable fillTxid, while later round renewals advance vaultTxid only.
  const filledRes = applyUpdate(
    sending,
    makeUpdate({ phase: "filled", fundingTxid: TX1, closeTxid: TX2, fillTxid: TX2, vaultTxid: TX2, vault: "live" }),
    1_750_000_020,
  );
  assert.equal(filledRes.action, "update");
  assert.equal(filledRes.position.status, "active");
  assert.equal(filledRes.position.fillTxid, TX2);
  assert.equal(filledRes.position.vaultTxid, TX2);

  const renewedRes = applyUpdate(
    filledRes.position,
    makeUpdate({ phase: "filled", fundingTxid: TX1, closeTxid: TX3, fillTxid: TX3, vaultTxid: TX3, vault: "live" }),
    1_750_100_000,
  );
  assert.equal(renewedRes.action, "update");
  assert.equal(renewedRes.position.fillTxid, TX2); // Immutable fill txid preserved!
  assert.equal(renewedRes.position.vaultTxid, TX3); // Vault coin outpoint updated!
  assert.equal(renewedRes.position.refundTxid, "");
});

test("applyUpdate respects sendAttemptedAt grace, RANK monotonicity, lapsed-only-from-sending, and 3-miss announcement drop", () => {
  const quote = makeQuote({ deadline: 1_000, expiry: 100_000 });
  const attempted: Position = { ...fromQuote(quote, 10_000_000, "", 10_000_000n, 950), sendAttemptedAt: 960 };

  // Past deadline + FILL_GRACE_S, sendAttemptedAt keeps status in "sending" for LAPSE_WATCH_S.
  const stillSending = applyUpdate(attempted, makeUpdate({ phase: "open" }), 1_100);
  assert.equal(stillSending.action, "update");
  assert.equal(stillSending.position.status, "sending");

  // Past deadline + LAPSE_WATCH_S, lapses cleanly.
  const lapsed = applyUpdate(attempted, makeUpdate({ phase: "open" }), 1_000 + 86_401);
  assert.equal(lapsed.action, "update");
  assert.equal(lapsed.position.status, "lapsed");

  // Once deposited, an open/expired read cannot downgrade to lapsed.
  const deposited: Position = { ...attempted, status: "deposited" };
  const noop = applyUpdate(deposited, makeUpdate({ phase: "open" }), 1_000 + 86_401);
  assert.equal(noop.action, "noop");

  // Unbacked NIP-78 announcement drops after 3 consecutive misses.
  const announced = fromAnnouncement(
    {
      v: 1,
      type: "option_position",
      pair: PAIR,
      rfq_id: "ann-1",
      side: 0,
      kind: 0,
      strike: "11500000",
      limit: "0",
      collateral: "10000000",
      premium: "150000",
      expiry: 100_000,
      exit: 2048,
      void_after: 86400,
      fallback_delay: 22016,
      final_exit_delay: 108032,
      writer_pubkey: HEX_C,
      writer_pk_script: `5120${HEX_C}`,
      holder_pubkey: HEX_A,
      holder_pk_script: `5120${HEX_A}`,
      oracle_pubkey: HEX_B,
      backup_pubkey: "d".repeat(64),
      program_id: "SovereignOptionVaultV2",
      vault_address: "tark1vault",
      fill_txid: TX4,
    },
    { address: "tark1user", pubkey: HEX_C, pkScript: `5120${HEX_C}` },
  );
  const m1 = applyUpdate(announced, makeUpdate({ phase: "filled", vault: "none" }), 2_000, 0);
  assert.equal(m1.action, "noop");
  assert.equal(m1.missCount, 1);
  const m2 = applyUpdate(announced, makeUpdate({ phase: "filled", vault: "none" }), 2_000, 1);
  assert.equal(m2.action, "noop");
  assert.equal(m2.missCount, 2);
  const m3 = applyUpdate(announced, makeUpdate({ phase: "filled", vault: "none" }), 2_000, 2);
  assert.equal(m3.action, "drop");
});

test("recoverAnnouncement merges fillTxid without overwriting local contract terms or conflicting vaults", () => {
  const local = fromQuote(makeQuote({ rfqId: "r1", vaultAddress: "tark1vaultA" }), 10_000_000, "", 10_000_000n, 1_000);
  const baseAnn: import("./index.ts").OptionPosition = {
    v: 1,
    type: "option_position",
    pair: PAIR,
    rfq_id: "r1",
    side: 0 as const,
    kind: 0 as const,
    strike: "99999999",
    limit: "0",
    collateral: "10000000",
    premium: "150000",
    expiry: local.expiry,
    exit: 2048,
    void_after: 86400,
    fallback_delay: 22016,
    final_exit_delay: 108032,
    writer_pubkey: HEX_C,
    writer_pk_script: `5120${HEX_C}`,
    holder_pubkey: HEX_A,
    holder_pk_script: `5120${HEX_A}`,
    oracle_pubkey: HEX_B,
    backup_pubkey: "d".repeat(64),
    program_id: "SovereignOptionVaultV2",
    vault_address: "tark1vaultA",
    fill_txid: TX5,
  };
  const user = { address: "tark1user", pubkey: HEX_C, pkScript: `5120${HEX_C}` };

  // Matching vault updates fillTxid only, keeping original strike.
  const merged = recoverAnnouncement([local], baseAnn, user);
  assert.equal(merged.updated, true);
  assert.equal(merged.added, false);
  assert.equal(merged.positions[0]!.fillTxid, TX5);
  assert.equal(merged.positions[0]!.strike, "11500000");

  // Conflicting vault address is rejected.
  const conflict = recoverAnnouncement([local], { ...baseAnn, vault_address: "tark1evil" }, user);
  assert.equal(conflict.updated, false);
  assert.equal(conflict.positions[0]!.fillTxid, "");
});

test("settleVault returns unfixed ONLY on HTTP 404, never on 425/400/502/bad-signature", async () => {
  const client = createSovereignClient({
    network: "mutinynet",
    desks: [{ name: "Sovereign", pubkey: HEX_A }],
    oraclePubkey: HEX_B,
    oracleFixingUrl: "https://sovereign.example/oracle/fixing",
    storageMode: "memory",
  });
  const pos = fromQuote(makeQuote({ expiry: 1_750_000_000, oraclePubkey: HEX_B }), 10_000_000, "", 10_000_000n, 1_749_999_000);
  const afterLag = pos.expiry + 120;

  // Wrong pinned oracle key -> mismatch (never unfixed)
  const wrongKey = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_C,
    now: afterLag,
  });
  assert.equal(wrongKey.result, "mismatch");

  // Early -> waiting
  const early = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: pos.expiry + 10,
  });
  assert.equal(early.result, "waiting");

  // 425 (waiting for close print) -> unavailable
  const r425 = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: afterLag,
    fetchFixing: async () => ({ status: 425, fixing: null, error: "waiting for close print" }),
  });
  assert.equal(r425.result, "unavailable");

  // 400 -> unavailable
  const r400 = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: afterLag,
    fetchFixing: async () => ({ status: 400, fixing: null, error: "expiry" }),
  });
  assert.equal(r400.result, "unavailable");

  // 502 proxy down -> unavailable
  const r502 = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: afterLag,
    fetchFixing: async () => ({ status: 502, fixing: null, error: "oracle" }),
  });
  assert.equal(r502.result, "unavailable");

  // Invalid signature / wrong-network oracle key -> mismatch (blocks void refund!)
  const badSig = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: afterLag,
    fetchFixing: async () => ({ status: 502, fixing: null, invalidSignature: true, error: "invalid fixing signature" }),
  });
  assert.equal(badSig.result, "mismatch");

  // 404 (no sample) -> unfixed (the ONLY case allowed to fall through to void refund!)
  const r404 = await client.settleVault(pos, {
    expectedOraclePubkey: HEX_B,
    now: afterLag,
    fetchFixing: async () => ({ status: 404, fixing: null, error: "no sample" }),
  });
  assert.equal(r404.result, "unfixed");

  client.dispose();
  await assert.rejects(() => client.sessionKeys(), /disposed/);
});

test("OPTION_GOLDEN_VECTORS reproduce exact intentAddress, vaultAddress, userPkScript, and vaultPkScript", () => {
  assert.ok(OPTION_GOLDEN_VECTORS.length >= 6);
  for (const v of OPTION_GOLDEN_VECTORS) {
    const bound = bindContracts({
      side: v.side,
      kind: v.kind,
      strike: BigInt(v.strike),
      limit: BigInt(v.limit),
      collateral: BigInt(v.collateral),
      premium: BigInt(v.premium),
      expiry: BigInt(v.expiry),
      deadline: BigInt(v.deadline),
      exit: BigInt(v.exit),
      voidAfter: BigInt(v.voidAfter),
      fallbackDelay: BigInt(v.fallbackDelay),
      finalExitDelay: BigInt(v.finalExitDelay),
      writerPk: hexToBytes(v.writerPkHex),
      holderPk: hexToBytes(v.holderPkHex),
      oraclePk: hexToBytes(v.oraclePkHex),
      backupPk: hexToBytes(v.backupPkHex),
      serverKey: hexToBytes(v.serverKeyHex),
      emulatorKey: hexToBytes(v.emulatorKeyHex),
      programId: v.programId,
      hrp: v.hrp,
    });
    assert.equal(bound.intentAddress, v.expected.intentAddress, `${v.name} intentAddress`);
    assert.equal(bound.vaultAddress, v.expected.vaultAddress, `${v.name} vaultAddress`);
    assert.equal(bytesToHex(bound.userPkScript), v.expected.userPkScript, `${v.name} userPkScript`);
    assert.equal(bytesToHex(bound.vaultPkScript), v.expected.vaultPkScript, `${v.name} vaultPkScript`);
  }
});

test("fillFundingTxidFromPsbt extracts input 0 txid cleanly and helpers classify errors/refusals", () => {
  const tx = new Transaction({ version: 2 });
  tx.addInput({ txid: TX1, index: 0 });
  tx.addOutput({ script: hexToBytes(`5120${HEX_A}`), amount: 100_000n });
  const b64 = base64.encode(tx.toPSBT());
  assert.equal(fillFundingTxidFromPsbt(b64), TX1);
  assert.equal(fillFundingTxidFromPsbt("not-base64"), "");

  assert.equal(normalizeRefusalCode("float short"), "float_short");
  assert.equal(normalizeRefusalCode("no_answer"), "no_answer");
  assert.equal(normalizeRefusalCode("mystery"), "unknown");
  assert.equal(classifyError("cancel", new Error("failed to execute arkade script")), "script_refused_cancel");
  assert.equal(classifyError("refund", new Error("VTXO_ALREADY_UNROLLED")), "unrolled");

  const returned = { ...fromQuote(makeQuote(), 10_000_000, "", 10_000_000n, 1_000), status: "returned" as const };
  assert.equal(isWatched(returned, 2_000), false);
  assert.equal(canForget(returned, makeUpdate({ phase: "refunded" })), true);
  assert.equal(canForget(returned, makeUpdate({ phase: "funded" })), false);
});
