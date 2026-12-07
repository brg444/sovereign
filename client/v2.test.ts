import assert from "node:assert/strict";
import test from "node:test";

import { CSVMultisigTapscript } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { negotiatePrograms } from "../protocol/messages.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import {
  BATCH_GOLDEN_VECTORS,
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  bindBatchIntent,
  bindContracts,
  BUILDER_FEE_GOLDEN_VECTORS,
  CLOSE_SIGHASH_GOLDEN_DIGESTS,
  computeBatchCashflow,
  createRestClient,
  executeCooperativeClose,
  OPTION_GOLDEN_VECTORS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  payoutVtxo,
  resolveClientConfig,
  verifyAndBindBatchQuote,
  verifyAndBindQuote,
  type UserBinding,
} from "./index.ts";

function priv(b: number): Uint8Array {
  const s = new Uint8Array(32);
  s[31] = b;
  return s;
}

test("golden vectors match for V1, frozen V2, V3 (kind 5 & 6), builder fees, and BatchOptionIntentV1", () => {
  for (const v of OPTION_GOLDEN_VECTORS) {
    const b = bindContracts({
      side: v.side,
      kind: v.kind,
      strike: BigInt(v.strike),
      limit: BigInt(v.limit),
      collateral: BigInt(v.collateral),
      premium: BigInt(v.premium),
      programId: v.programId,
      expiry: BigInt(v.expiry),
      deadline: BigInt(v.deadline),
      exit: BigInt(v.exit),
      voidAfter: BigInt(v.voidAfter),
      fallbackDelay: BigInt(v.fallbackDelay),
      finalExitDelay: BigInt(v.finalExitDelay),
      hrp: v.hrp,
      serverKey: hexToBytes(v.serverKeyHex),
      emulatorKey: hexToBytes(v.emulatorKeyHex),
      writerPk: hexToBytes(v.writerPkHex),
      holderPk: hexToBytes(v.holderPkHex),
      oraclePk: hexToBytes(v.oraclePkHex),
      backupPk: hexToBytes(v.backupPkHex),
    });
    assert.equal(b.intentAddress, v.expected.intentAddress, `${v.name} intentAddress`);
    assert.equal(b.vaultAddress, v.expected.vaultAddress, `${v.name} vaultAddress`);
    assert.equal(bytesToHex(b.userPkScript), v.expected.userPkScript, `${v.name} userPkScript`);
    assert.equal(bytesToHex(b.vaultPkScript), v.expected.vaultPkScript, `${v.name} vaultPkScript`);
  }

  for (const v of BUILDER_FEE_GOLDEN_VECTORS) {
    const b = bindContracts({
      side: v.side,
      kind: v.kind,
      strike: BigInt(v.strike),
      limit: BigInt(v.limit),
      collateral: BigInt(v.collateral),
      premium: BigInt(v.premium),
      intentPremium: BigInt(v.intentPremium),
      programId: v.programId,
      expiry: BigInt(v.expiry),
      deadline: BigInt(v.deadline),
      exit: BigInt(v.exit),
      voidAfter: BigInt(v.voidAfter),
      fallbackDelay: BigInt(v.fallbackDelay),
      finalExitDelay: BigInt(v.finalExitDelay),
      hrp: v.hrp,
      serverKey: hexToBytes(v.serverKeyHex),
      emulatorKey: hexToBytes(v.emulatorKeyHex),
      writerPk: hexToBytes(v.writerPkHex),
      holderPk: hexToBytes(v.holderPkHex),
      oraclePk: hexToBytes(v.oraclePkHex),
      backupPk: hexToBytes(v.backupPkHex),
    });
    assert.equal(b.intentAddress, v.expected.intentAddress, `${v.name} intentAddress`);
    assert.equal(b.vaultAddress, v.expected.vaultAddress, `${v.name} vaultAddress`);
  }

  for (const v of BATCH_GOLDEN_VECTORS) {
    const b = bindBatchIntent({
      userPk: hexToBytes(v.userPkHex),
      userPkScript: hexToBytes(v.userPkScript),
      userDeposit: BigInt(v.userDeposit),
      userPayout: BigInt(v.userPayout),
      legs: v.legs.map((l) => ({ vaultPkScript: hexToBytes(l.vaultPkScript), collateral: BigInt(l.collateral) })),
      deadline: BigInt(v.deadline),
      exit: BigInt(v.exit),
      serverKey: hexToBytes(v.serverKeyHex),
      emulatorKey: hexToBytes(v.emulatorKeyHex),
      hrp: v.hrp,
    });
    assert.equal(b.intentAddress, v.expected.intentAddress, `${v.name} intentAddress`);
    assert.equal(bytesToHex(b.intentPkScript), v.expected.intentPkScript, `${v.name} intentPkScript`);
  }

  assert.equal(CLOSE_SIGHASH_GOLDEN_DIGESTS.v2NoPacket33.length, 64);
  assert.equal(CLOSE_SIGHASH_GOLDEN_DIGESTS.v3WithPacket33.length, 64);
});

test("H1 legacy client-v0.1.1 compatibility: omitted supported_vault_programs keeps quoting V2 on kinds 0..4", () => {
  const deskVaults = [OPTION_VAULT_V2_PROGRAM_ID, OPTION_VAULT_V3_PROGRAM_ID];
  for (const kind of [0, 1, 2, 3, 4] as const) {
    const neg = negotiatePrograms({ kind, deskVaultPrograms: deskVaults });
    assert.equal(neg?.vaultProgramId, OPTION_VAULT_V2_PROGRAM_ID);
    assert.equal(neg?.intentProgramId, OPTION_INTENT_V1_PROGRAM_ID);
  }
  assert.equal(negotiatePrograms({ kind: 5, deskVaultPrograms: deskVaults }), null);
  const v3Neg = negotiatePrograms({
    kind: 5,
    requestedVaultPrograms: [OPTION_VAULT_V3_PROGRAM_ID, OPTION_VAULT_V2_PROGRAM_ID],
    deskVaultPrograms: deskVaults,
  });
  assert.equal(v3Neg?.vaultProgramId, OPTION_VAULT_V3_PROGRAM_ID);
});

test("verifyAndBindQuote validates V3 + builder fees and rejects unsolicited builder fees", async () => {
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const deskPk = schnorr.getPublicKey(priv(3));
  const userPk = schnorr.getPublicKey(priv(4));
  const oraclePk = schnorr.getPublicKey(priv(5));
  const backupPk = schnorr.getPublicKey(priv(6));
  const builderScript = bytesToHex(payoutVtxo(schnorr.getPublicKey(priv(7)), serverKey, 2048n).pkScript);
  const deskPkHex = bytesToHex(deskPk);
  const userPkHex = bytesToHex(userPk);
  const oraclePkHex = bytesToHex(oraclePk);
  const backupPkHex = bytesToHex(backupPk);

  const config = resolveClientConfig({
    network: "mutinynet",
    desks: [{ name: "Desk", pubkey: deskPkHex }],
    oraclePubkey: oraclePkHex,
    backupPubkey: backupPkHex,
    apiUrl: "https://desk.test",
    transport: "http",
  });
  const userVtxo = payoutVtxo(userPk, serverKey, config.profile.exit);
  const user: UserBinding = {
    pubkey: userPkHex,
    pkScript: bytesToHex(userVtxo.pkScript),
    address: userVtxo.address(config.profile.hrp, serverKey).encode(),
    network: "mutinynet",
    signerKey: userPk,
    payoutKey: userVtxo.tweakedPublicKey,
    bindingKind: "default",
    serverKey,
    emulatorKey,
  };

  const now = 1_800_000_000;
  const expiry = now + 14 * 86_400;
  const deadline = now + 60;
  const collateral = 10_000_000n;
  const vaultPremium = 400_000n;
  const feeBps = 100;
  const feeSats = 4_000n;
  const intentPremium = vaultPremium + feeSats; // side 1 buyer pays premium + fee

  const bound = bindContracts({
    side: 1,
    kind: 5,
    strike: 10_000_000n,
    limit: 12_000_000n,
    collateral,
    premium: vaultPremium,
    intentPremium,
    expiry: BigInt(expiry),
    deadline: BigInt(deadline),
    exit: config.profile.exit,
    writerPk: deskPk,
    holderPk: userPk,
    holderPayoutKey: user.payoutKey,
    oraclePk,
    backupPk,
    voidAfter: config.profile.voidAfter,
    fallbackDelay: config.profile.fallbackDelay,
    finalExitDelay: config.profile.finalExitDelay,
    programId: OPTION_VAULT_V3_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp: config.profile.hrp,
  });

  const wireQuote = {
    v: 1 as const,
    type: "rfq_quote" as const,
    rfq_id: "aa".repeat(32),
    pair: "arkade:BTC->arkade:BTC-OPTION" as const,
    from_amount: intentPremium.toString(),
    to_amount: collateral.toString(),
    vault_premium: vaultPremium.toString(),
    solver_pubkey: deskPkHex,
    valid_until: now + 60,
    vault_program_id: OPTION_VAULT_V3_PROGRAM_ID,
    intent_program_id: OPTION_INTENT_V1_PROGRAM_ID,
    builder: { fee_bps: feeBps, fee_sats: feeSats.toString(), pk_script: builderScript },
    profile: {
      side: 1 as const,
      kind: 5 as const,
      strike: 10_000_000,
      limit: 12_000_000,
      expiry,
      writer_pubkey: deskPkHex,
      writer_pk_script: bytesToHex(bound.writerPkScript),
      holder_pubkey: userPkHex,
      holder_pk_script: bytesToHex(bound.holderPkScript),
      oracle_pubkey: oraclePkHex,
      backup_pubkey: backupPkHex,
      void_after: Number(config.profile.voidAfter),
      fallback_delay: Number(config.profile.fallbackDelay),
      final_exit_delay: Number(config.profile.finalExitDelay),
      deadline,
      exit: Number(config.profile.exit),
      intent_address: bound.intentAddress,
      vault_address: bound.vaultAddress,
    },
  };
  const terms = { side: 1 as const, kind: 5 as const, strike: 10_000_000, limit: 12_000_000, collateral, expiry };

  const ok = verifyAndBindQuote({
    quote: wireQuote,
    expectedDeskPubkey: deskPkHex,
    deskName: "Desk",
    terms,
    user,
    config,
    now,
    builder: { feeBps, pkScript: builderScript },
  });
  assert.ok(ok);
  assert.equal(ok.programId, OPTION_VAULT_V3_PROGRAM_ID);
  assert.equal(ok.sendSats, intentPremium.toString());
  assert.equal(ok.premium, vaultPremium.toString());
  assert.equal(ok.builder?.feeSats, feeSats.toString());

  // Unsolicited builder fee MUST be rejected when caller didn't pass builder config.
  const rejected = verifyAndBindQuote({
    quote: wireQuote,
    expectedDeskPubkey: deskPkHex,
    deskName: "Desk",
    terms,
    user,
    config,
    now,
  });
  assert.equal(rejected, null);

  // REST client rejects tampered intent_address returned by compromised HTTP gateway.
  const rest = createRestClient("https://desk.test", async () =>
    new Response(JSON.stringify({
      ...wireQuote,
      profile: { ...wireQuote.profile, intent_address: "tark1tamperedaddress" },
    }), { status: 200 }),
  );
  const tampered = await rest.requestQuote({ terms, user, config, builder: { feeBps, pkScript: builderScript } });
  assert.equal(tampered.quotes.length, 0);
});

test("H2 executeCooperativeClose uses transaction-signer and revokes V2 vaults via reboard on timeout", async () => {
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const deskPk = schnorr.getPublicKey(priv(3));
  const userSk = priv(4);
  const userPk = schnorr.getPublicKey(userSk);
  const oraclePk = schnorr.getPublicKey(priv(5));
  const backupPk = schnorr.getPublicKey(priv(6));
  const exit = 2048n;
  const userScript = bytesToHex(payoutVtxo(userPk, serverKey, exit).pkScript);
  const deskScript = bytesToHex(payoutVtxo(deskPk, serverKey, exit).pkScript);
  const checkpoint = CSVMultisigTapscript.encode({ timelock: { value: exit, type: "seconds" }, pubkeys: [serverKey] });

  const basePos = {
    rfqId: "11".repeat(32),
    side: 0 as const,
    kind: 0 as const,
    strike: "11000000",
    limit: "0",
    collateral: "100000000",
    premium: "2000000",
    expiry: 1_800_086_400,
    deadline: 1_800_000_600,
    exit: 2048,
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    writerPubkey: bytesToHex(userPk),
    writerPkScript: userScript,
    holderPubkey: bytesToHex(deskPk),
    holderPkScript: deskScript,
    oraclePubkey: bytesToHex(oraclePk),
    backupPubkey: bytesToHex(backupPk),
    programId: OPTION_VAULT_V2_PROGRAM_ID,
  };
  const liveVault = { txid: "aa".repeat(32), vout: 0, value: 100_000_000n, prevTx: new Uint8Array(10) };
  const closeQuote = {
    v: 1 as const,
    type: "close_quote" as const,
    close_id: "22".repeat(32),
    rfq_id: basePos.rfqId,
    valid_until: 1_800_000_030,
    vault_txid: liveVault.txid,
    vault_vout: 0,
    locked: "100000000",
    holder_amount: "3000000",
    writer_amount: "97000000",
    user_payout: "97000000",
    fair_holder_amount: "2800000",
    spot_cents: 10_000_000,
    vol: 0.65,
    solver_pubkey: bytesToHex(deskPk),
  };

  let inspectedPsbt = false;
  let revokedCalls = 0;
  const timedOut = await executeCooperativeClose({
    closeQuote,
    position: basePos,
    liveVault,
    serverKey,
    emulatorKey,
    checkpoint,
    hrp: "tark",
    minUserPayout: 96_000_000n,
    now: 1_800_000_000,
    timeoutMs: 25,
    signCloseTx: async (ctx) => {
      assert.ok(ctx.arkTxPsbtBase64.length > 20);
      assert.ok(ctx.checkpointTxPsbtBase64.length > 20);
      assert.equal(ctx.userPayout, 97_000_000n);
      inspectedPsbt = true;
      return schnorr.sign(ctx.computeDigest(), userSk);
    },
    submitClose: () => new Promise(() => {}), // desk stalls
    revokeViaReboard: async () => {
      revokedCalls += 1;
      return { result: "reboarded", commitmentTxid: "cc".repeat(32) };
    },
  });
  assert.equal(inspectedPsbt, true);
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.equal(timedOut.revoked, true);
    assert.equal(timedOut.revocationTxid, "cc".repeat(32));
  }
  assert.equal(revokedCalls, 1);

  // V3 with close_deadline does NOT need emergency reboard revocation (on-script packet 33 expires it).
  const v3Timeout = await executeCooperativeClose({
    closeQuote: { ...closeQuote, close_deadline: 1_800_000_030 },
    position: { ...basePos, programId: OPTION_VAULT_V3_PROGRAM_ID },
    liveVault,
    serverKey,
    emulatorKey,
    checkpoint,
    hrp: "tark",
    minUserPayout: 96_000_000n,
    now: 1_800_000_000,
    timeoutMs: 20,
    signCloseTx: async (ctx) => schnorr.sign(ctx.computeDigest(), userSk),
    submitClose: () => new Promise(() => {}),
    revokeViaReboard: async () => {
      revokedCalls += 1;
      return { result: "reboarded", commitmentTxid: "dd".repeat(32) };
    },
  });
  assert.equal(v3Timeout.ok, false);
  if (!v3Timeout.ok) assert.equal(v3Timeout.revoked, false);
  assert.equal(revokedCalls, 1);

  // H-B: hostile far-future V3 close_deadline, bogus V2 close_deadline, and low payout floor are all rejected pre-sign.
  let hostileSigned = false;
  const failSigner = async (ctx: Parameters<typeof executeCooperativeClose>[0]["signCloseTx"] extends (c: infer C) => unknown ? C : never) => {
    hostileSigned = true;
    return schnorr.sign(ctx.computeDigest(), userSk);
  };
  await assert.rejects(() => executeCooperativeClose({
    closeQuote: { ...closeQuote, valid_until: 4_000_000_000, close_deadline: 4_000_000_000 },
    position: { ...basePos, programId: OPTION_VAULT_V3_PROGRAM_ID },
    liveVault, serverKey, emulatorKey, checkpoint, hrp: "tark",
    minUserPayout: 96_000_000n, now: 1_800_000_000,
    signCloseTx: failSigner, submitClose: () => new Promise(() => {}),
  }), /valid_until out of bounds/);
  await assert.rejects(() => executeCooperativeClose({
    closeQuote: { ...closeQuote, close_deadline: 1_800_000_031 },
    position: { ...basePos, programId: OPTION_VAULT_V3_PROGRAM_ID },
    liveVault, serverKey, emulatorKey, checkpoint, hrp: "tark",
    minUserPayout: 96_000_000n, now: 1_800_000_000,
    signCloseTx: failSigner, submitClose: () => new Promise(() => {}),
  }), /close_deadline out of bounds/);
  await assert.rejects(() => executeCooperativeClose({
    closeQuote: { ...closeQuote, close_deadline: 1_800_000_030 },
    position: { ...basePos, programId: OPTION_VAULT_V2_PROGRAM_ID },
    liveVault, serverKey, emulatorKey, checkpoint, hrp: "tark",
    minUserPayout: 96_000_000n, now: 1_800_000_000,
    signCloseTx: failSigner, submitClose: () => new Promise(() => {}),
  }), /non-V3 close quote/);
  await assert.rejects(() => executeCooperativeClose({
    closeQuote: { ...closeQuote, holder_amount: "99999669", writer_amount: "331", user_payout: "331" },
    position: basePos,
    liveVault, serverKey, emulatorKey, checkpoint, hrp: "tark",
    minUserPayout: 96_000_000n, now: 1_800_000_000,
    signCloseTx: failSigner, submitClose: () => new Promise(() => {}),
  }), /below minUserPayout/);
  assert.equal(hostileSigned, false);
});

test("verifyAndBindBatchQuote verifies zero-cost collar and rejects M3 skewed leg premiums", () => {
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const deskPk = schnorr.getPublicKey(priv(3));
  const userPk = schnorr.getPublicKey(priv(4));
  const oraclePk = schnorr.getPublicKey(priv(5));
  const backupPk = schnorr.getPublicKey(priv(6));
  const deskPkHex = bytesToHex(deskPk);
  const userPkHex = bytesToHex(userPk);
  const oraclePkHex = bytesToHex(oraclePk);
  const backupPkHex = bytesToHex(backupPk);

  const config = resolveClientConfig({
    network: "mutinynet",
    desks: [{ name: "Desk", pubkey: deskPkHex }],
    oraclePubkey: oraclePkHex,
    backupPubkey: backupPkHex,
  });
  const userVtxo = payoutVtxo(userPk, serverKey, config.profile.exit);
  const user: UserBinding = {
    pubkey: userPkHex,
    pkScript: bytesToHex(userVtxo.pkScript),
    address: userVtxo.address(config.profile.hrp, serverKey).encode(),
    network: "mutinynet",
    signerKey: userPk,
    payoutKey: userVtxo.tweakedPublicKey,
    bindingKind: "default",
    serverKey,
    emulatorKey,
  };
  const now = 1_800_000_000;
  const expiry = now + 30 * 86_400;
  const deadline = now + 120;
  const mkLeg = (side: 0 | 1, kind: 0 | 1, strike: number, prem: bigint) =>
    bindContracts({
      side, kind, strike: BigInt(strike), limit: 0n, collateral: 100_000_000n, premium: prem,
      expiry: BigInt(expiry), deadline: BigInt(deadline), exit: config.profile.exit,
      writerPk: side === 0 ? userPk : deskPk,
      payoutKey: side === 0 ? user.payoutKey : undefined,
      holderPk: side === 0 ? deskPk : userPk,
      holderPayoutKey: side === 1 ? user.payoutKey : undefined,
      oraclePk, backupPk,
      voidAfter: config.profile.voidAfter, fallbackDelay: config.profile.fallbackDelay, finalExitDelay: config.profile.finalExitDelay,
      programId: OPTION_VAULT_V2_PROGRAM_ID, serverKey, emulatorKey, hrp: config.profile.hrp,
    });

  // Zero-cost collar with 150-sat sub-dust credit (`M2`).
  const b0 = mkLeg(0, 0, 10_000_000, 7_200_150n);
  const b1 = mkLeg(1, 1, 10_000_000, 7_200_000n);
  const cash = computeBatchCashflow([
    { side: 0, collateral: 100_000_000n, premium: 7_200_150n },
    { side: 1, collateral: 100_000_000n, premium: 7_200_000n },
  ]);
  assert.equal(cash.ok, true);
  if (!cash.ok) return;
  const bb = bindBatchIntent({
    userPk, userPkScript: userVtxo.pkScript, userDeposit: cash.flow.userDeposit, userPayout: cash.flow.userPayout,
    legs: [
      { vaultPkScript: b0.vaultPkScript, collateral: 100_000_000n },
      { vaultPkScript: b1.vaultPkScript, collateral: 100_000_000n },
    ],
    deadline: BigInt(deadline), exit: config.profile.exit, serverKey, emulatorKey, hrp: config.profile.hrp,
  });

  const ids = ["01".repeat(32), "02".repeat(32)];
  const reqLegs = [
    { side: 0 as const, kind: 0 as const, strike: 10_000_000, limit: 0, collateral: 100_000_000n, expiry },
    { side: 1 as const, kind: 1 as const, strike: 10_000_000, limit: 0, collateral: 100_000_000n, expiry },
  ];
  const quote = {
    v: 1 as const,
    type: "batch_rfq_quote" as const,
    batch_id: "aa".repeat(32),
    pair: "arkade:BTC->arkade:BTC-OPTION" as const,
    solver_pubkey: deskPkHex,
    valid_until: now + 60,
    deadline,
    exit: Number(config.profile.exit),
    intent_program_id: BATCH_OPTION_INTENT_V1_PROGRAM_ID,
    batch_intent_address: bb.intentAddress,
    user_deposit: cash.flow.userDeposit.toString(),
    user_payout: cash.flow.userPayout.toString(),
    legs: [
      {
        rfq_id: ids[0]!, side: 0 as const, kind: 0 as const, strike: 10_000_000, limit: 0, expiry,
        collateral: "100000000", premium: "7200150", vault_program_id: OPTION_VAULT_V2_PROGRAM_ID,
        writer_pubkey: userPkHex, writer_pk_script: bytesToHex(b0.writerPkScript),
        holder_pubkey: deskPkHex, holder_pk_script: bytesToHex(b0.holderPkScript),
        oracle_pubkey: oraclePkHex, backup_pubkey: backupPkHex,
        void_after: Number(config.profile.voidAfter), fallback_delay: Number(config.profile.fallbackDelay),
        final_exit_delay: Number(config.profile.finalExitDelay), vault_address: b0.vaultAddress,
      },
      {
        rfq_id: ids[1]!, side: 1 as const, kind: 1 as const, strike: 10_000_000, limit: 0, expiry,
        collateral: "100000000", premium: "7200000", vault_program_id: OPTION_VAULT_V2_PROGRAM_ID,
        writer_pubkey: deskPkHex, writer_pk_script: bytesToHex(b1.writerPkScript),
        holder_pubkey: userPkHex, holder_pk_script: bytesToHex(b1.holderPkScript),
        oracle_pubkey: oraclePkHex, backup_pubkey: backupPkHex,
        void_after: Number(config.profile.voidAfter), fallback_delay: Number(config.profile.fallbackDelay),
        final_exit_delay: Number(config.profile.finalExitDelay), vault_address: b1.vaultAddress,
      },
    ],
  };

  const ok = verifyAndBindBatchQuote({
    quote, expectedDeskPubkey: deskPkHex, deskName: "Desk",
    requestedLegs: reqLegs, requestedLegIds: ids, user, config, now,
    referenceSpotCents: 10_000_000, referenceVols: [0.65, 0.65],
  });
  assert.ok(ok);
  assert.equal(ok.firm.dustSnapped, true);
  assert.equal(ok.firm.userPayout, "0");

  // M3: skewed leg premiums (40M each) rejected when reference vol is supplied!
  const s0 = mkLeg(0, 0, 10_000_000, 40_000_000n);
  const s1 = mkLeg(1, 1, 10_000_000, 40_000_000n);
  const sbb = bindBatchIntent({
    userPk, userPkScript: userVtxo.pkScript, userDeposit: 100_000_000n, userPayout: 0n,
    legs: [
      { vaultPkScript: s0.vaultPkScript, collateral: 100_000_000n },
      { vaultPkScript: s1.vaultPkScript, collateral: 100_000_000n },
    ],
    deadline: BigInt(deadline), exit: config.profile.exit, serverKey, emulatorKey, hrp: config.profile.hrp,
  });
  const skewed = verifyAndBindBatchQuote({
    quote: {
      ...quote,
      batch_intent_address: sbb.intentAddress,
      user_deposit: "100000000",
      user_payout: "0",
      legs: [
        { ...quote.legs[0]!, premium: "40000000", vault_address: s0.vaultAddress },
        { ...quote.legs[1]!, premium: "40000000", vault_address: s1.vaultAddress },
      ],
    },
    expectedDeskPubkey: deskPkHex, deskName: "Desk",
    requestedLegs: reqLegs, requestedLegIds: ids, user, config, now,
    referenceSpotCents: 10_000_000, referenceVols: [0.65, 0.65],
  });
  assert.equal(skewed, null);

  // H-C: missing referenceVols or zero referenceSpotCents rejected.
  const noVols = verifyAndBindBatchQuote({
    quote, expectedDeskPubkey: deskPkHex, deskName: "Desk",
    requestedLegs: reqLegs, requestedLegIds: ids, user, config, now,
    referenceSpotCents: 10_000_000, referenceVols: [],
  });
  assert.equal(noVols, null);
  const zeroSpot = verifyAndBindBatchQuote({
    quote, expectedDeskPubkey: deskPkHex, deskName: "Desk",
    requestedLegs: reqLegs, requestedLegIds: ids, user, config, now,
    referenceSpotCents: 0, referenceVols: [0.65, 0.65],
  });
  assert.equal(zeroSpot, null);
});

test("H-NEW-2: watchRowFor carries intentPremium so side-0 builder-fee fills classify as filled", async () => {
  const { watchRowFor } = await import("./index.ts");
  const { classifyIntent } = await import("../protocol/intent-state.ts");
  const userScript = "5120" + "aa".repeat(32);
  const builderScript = "5120" + "bb".repeat(32);
  const vaultScript = "5120" + "cc".repeat(32);
  const row = watchRowFor({
    rfqId: "11".repeat(32),
    desk: "Desk",
    deskPubkey: "22".repeat(32),
    side: 0,
    kind: 0,
    strike: "11000000",
    limit: "0",
    collateral: "100000000",
    premium: "150000",
    intentPremium: "148500",
    expiry: 1_800_086_400,
    deadline: 1_800_000_060,
    validUntil: 1_800_000_060,
    sendSats: "100000000",
    exit: 2048,
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    writerPubkey: "11".repeat(32),
    writerPkScript: userScript,
    holderPubkey: "22".repeat(32),
    holderPkScript: "5120" + "dd".repeat(32),
    oraclePubkey: "33".repeat(32),
    backupPubkey: "44".repeat(32),
    intentAddress: "tark1intent",
    vaultAddress: "tark1vault",
    userAddress: "tark1user",
    userPubkey: "11".repeat(32),
    userPkScript: userScript,
    status: "sending",
    refundable: false,
    createdAt: 1_800_000_000,
    spotCents: "10000000",
    fundingTxid: "",
    fillTxid: "",
    refundTxid: "",
    vaultTxid: "",
    settleTxid: "",
    walletTxid: "",
    received: "",
    fixCents: "",
    unrolled: false,
    uri: "",
  });
  assert.equal(row.intentPremium, 148_500n);
  const view = classifyIntent({
    coins: [{ value: 100_000_000n, spent: true, spentBy: "fe".repeat(32), txid: "ab".repeat(32) }],
    spends: {
      ["fe".repeat(32)]: [
        { script: userScript, amount: 148_500n },
        { script: vaultScript, amount: 100_000_000n },
        { script: builderScript, amount: 1_500n },
      ],
    },
    collateral: row.collateral,
    premium: row.intentPremium ?? row.premium,
    writerScript: row.userPkScript,
    now: 1_800_000_010,
    deadline: row.deadline,
    side: 0,
  });
  assert.equal(view.phase, "filled");

  // Side 1: depositing only vaultPremium (150k < intentPremium 151.5k) must NOT report funded/waiting-fill.
  const side1Under = classifyIntent({
    coins: [{ value: 150_000n, spent: false, spentBy: "", txid: "cd".repeat(32) }],
    spends: {},
    collateral: 100_000_000n,
    premium: 151_500n,
    writerScript: userScript,
    vaultScript,
    now: 1_800_000_010,
    deadline: 1_800_000_060,
    side: 1,
  });
  assert.equal(side1Under.phase, "open");
});
