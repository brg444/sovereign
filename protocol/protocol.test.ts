import assert from "node:assert/strict";
import test from "node:test";

import { CSVMultisigTapscript, Extension, Transaction, arkade, networks } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import {
  DUST_SATS,
  EXIT,
  OPTION_VAULT_PROGRAM_ID,
  PAIR,
} from "./constants.ts";
import { bindContracts, bindTokenizedPool, payoutVtxo } from "./contracts.ts";
import {
  buildOptionRefund,
  buildOptionSettle,
  buildPoolSettle,
  decodeWitness,
  encodeWitness,
  optionSettlePriceCents,
  poolSettledPriceCents,
} from "./cospend.ts";
import { centsOf } from "./dia.ts";
import {
  cancelIntentDelegation,
  cancelIntentTemplate,
  Executor,
  executorArtifact,
  reboardPoolDelegation,
  reboardPoolTemplate,
  reboardVaultDelegation,
  reboardVaultTemplate,
} from "./executor.ts";
import { MAINNET_COLLATERAL_MAX, networkProfile } from "./network.ts";
import { btcUsdFixDigest } from "./fixing.ts";
import { bytesToHex, hexToBytes } from "./hex.ts";
import { parsePosition, parseWire, premiumRefusal, requestRefusal, type OptionPosition, type RfqQuote, type RfqRequest } from "./messages.ts";
import { openSealed, positionEvent, readPosition, seal } from "./nostr.ts";
import { settlePayouts } from "./payoff.ts";
import { optionVaultProgram } from "./programs.ts";
import optionIntentArtifact from "../contracts/option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "../contracts/option_vault.artifact.json" with { type: "json" };
import tokenizedPoolArtifact from "../contracts/tokenized_pool.artifact.json" with { type: "json" };

function priv(seed: number): Uint8Array {
  const b = new Uint8Array(32);
  b[31] = seed;
  return b;
}

function pubX(seed: number): Uint8Array {
  return schnorr.getPublicKey(priv(seed));
}

function pubCompressed(seed: number): Uint8Array {
  return secp256k1.getPublicKey(priv(seed), true);
}

test("bindContracts binds both side 0 (Earn / Covered Call) and side 1 (Protect / Buy Put Spread)", () => {
  const writerPk = pubX(11);
  const holderPk = pubX(12);
  const oraclePk = pubX(13);
  const backupPk = pubX(14);
  const serverKey = pubX(15);
  const emulatorKey = pubCompressed(16);

  const side0 = bindContracts({
    side: 0,
    kind: 0,
    strike: 11_500_000n,
    limit: 0n,
    collateral: 100_000_000n,
    premium: 1_500_000n,
    expiry: 1_795_593_000n,
    deadline: 1_795_500_000n,
    exit: EXIT,
    writerPk,
    holderPk,
    oraclePk,
    backupPk,
    serverKey,
    emulatorKey,
  });

  assert.equal(side0.side, 0);
  assert.ok(side0.intentAddress.startsWith("tark1"));
  assert.ok(side0.vaultAddress.startsWith("tark1"));
  assert.equal(bytesToHex(side0.userPkScript), bytesToHex(side0.writerPkScript));
  assert.equal(bytesToHex(side0.solverPkScript), bytesToHex(side0.holderPkScript));
  assert.equal(side0.intent.side, 0n);
  assert.equal(bytesToHex(side0.intent.userPk as Uint8Array), bytesToHex(writerPk));

  const side1 = bindContracts({
    side: 1,
    kind: 2,
    strike: 9_500_000n,
    limit: 7_500_000n,
    collateral: 50_000_000n,
    premium: 4_000_000n,
    expiry: 1_795_593_000n,
    deadline: 1_795_500_000n,
    exit: EXIT,
    writerPk,
    holderPk,
    oraclePk,
    backupPk,
    serverKey,
    emulatorKey,
    hrp: networks.bitcoin.hrp,
  });

  assert.equal(side1.side, 1);
  assert.ok(side1.intentAddress.startsWith("ark1"));
  assert.ok(side1.vaultAddress.startsWith("ark1"));
  assert.equal(bytesToHex(side1.userPkScript), bytesToHex(side1.holderPkScript));
  assert.equal(bytesToHex(side1.solverPkScript), bytesToHex(side1.writerPkScript));
  assert.equal(side1.intent.side, 1n);
  assert.equal(bytesToHex(side1.intent.userPk as Uint8Array), bytesToHex(holderPk));

  // Executor templates & delegations round-trip cleanly
  const cancelDel = cancelIntentDelegation("tpl-cancel", side0);
  assert.equal(cancelDel.variables.side, "");
  const vaultDel = reboardVaultDelegation("tpl-vault", side1);
  assert.equal(vaultDel.variables.limit, "e07072"); // 7_500_000 little-endian script num
  assert.equal((cancelIntentTemplate("art-1").inputs[0]!.spend as { leaf: string }).leaf, "cancelCltv");
  assert.ok(reboardVaultTemplate("art-2").variables.limit);
  assert.ok(
    (executorArtifact(optionVaultArtifact as arkade.ContractArtifact).constructorInputs as { name: string }[])
      .some((i) => i.name === "writerScript.program"),
  );
  assert.ok(
    (executorArtifact(tokenizedPoolArtifact as arkade.ContractArtifact).constructorInputs as { name: string }[])
      .some((i) => i.name === "ctrlId.txid"),
  );
  assert.ok(executorArtifact(optionIntentArtifact as arkade.ContractArtifact));
});

test("buildOptionSettle, buildOptionRefund, and buildPoolSettle produce valid Arkade offchain txs", () => {
  const writerPk = pubX(21);
  const holderPk = pubX(22);
  const oraclePriv = priv(23);
  const oraclePk = pubX(23);
  const backupPk = pubX(24);
  const serverKey = pubX(25);
  const emulatorKey = pubCompressed(26);
  const pulseKey = pubX(27);

  const rawPrice = 58728258984125017358336n;
  const cents = centsOf(rawPrice);
  assert.equal(cents, 5_872_826n);
  const expiry = 1_795_593_000n;
  const time = 1_795_593_002n;
  const nonce = 1_793_790_301_274_586_439n;
  const intentExpiry = 1_795_596_602n;
  const diaSig = hexToBytes(
    "7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280",
  );
  const oracleSig = schnorr.sign(btcUsdFixDigest({ expiry, cents, time }), oraclePriv);

  const bound = bindContracts({
    side: 0,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 100_000_000n,
    premium: 1_500_000n,
    expiry,
    deadline: expiry - 600n,
    exit: EXIT,
    writerPk,
    holderPk,
    oraclePk,
    backupPk,
    serverKey,
    emulatorKey,
  });

  const vaultScript = new arkade.ArkadeProgramScript(optionVaultProgram(), bound.vault, { serverKey, emulatorKey });
  const checkpoint = CSVMultisigTapscript.encode({
    pubkeys: [serverKey],
    timelock: { type: "seconds", value: EXIT },
  });
  const dummyPrevTx = new Transaction().toBytes();
  const coin = { txid: "11".repeat(32), vout: 0, value: 100_000_000n, prevTx: dummyPrevTx };

  const payouts = settlePayouts({
    kind: 0,
    price: cents,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 100_000_000n,
    locked: 100_000_000n,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
  });
  const settled = buildOptionSettle({
    vault: { script: vaultScript, coin },
    fixing: { price: rawPrice, time, nonce, intentExpiry, sig: diaSig, oracleSig },
    payouts,
    checkpoint,
  });
  assert.equal(settled.signIndexes.length, 0);
  assert.equal(optionSettlePriceCents(settled.arkTx), cents);

  const refunded = buildOptionRefund({
    vault: { script: vaultScript, coin },
    premium: 1_500_000n,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
    checkpoint,
  });
  assert.equal(refunded.arkTx.getOutput(0)?.amount, 1_500_000n);
  assert.equal(refunded.arkTx.getOutput(1)?.amount, 98_500_000n);

  // Shell B: TokenizedPool binding & settle with STATE_PACKET (32) + ctrlId asset continuation
  const ctrlId = `${"aa".repeat(32)}0000`;
  const longId = `${"bb".repeat(32)}0000`;
  const shortId = `${"cc".repeat(32)}0000`;
  const pool = bindTokenizedPool({
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 10_000_000n,
    expiry,
    oraclePk,
    pulseKey,
    ctrlId,
    longId,
    shortId,
    serverKey,
    emulatorKey,
  });
  assert.ok(pool.poolAddress.startsWith("tark1"));
  assert.ok(reboardPoolTemplate("art-pool").variables.ctrl_txid);
  const poolDel = reboardPoolDelegation("tpl-pool", pool);
  assert.equal(poolDel.variables.ctrl_txid, "aa".repeat(32));

  const poolSettle = buildPoolSettle({
    pool: { script: pool.poolScript, coin: { txid: "22".repeat(32), vout: 0, value: 10_000_330n, prevTx: dummyPrevTx } },
    ctrlId,
    fixing: { price: rawPrice, time, nonce, intentExpiry, sig: diaSig, oracleSig },
    checkpoint,
  });
  assert.equal(optionSettlePriceCents(poolSettle.arkTx), cents);
  assert.equal(poolSettledPriceCents(poolSettle.arkTx), cents);
  assert.ok(Extension.fromTx(poolSettle.arkTx).getAssetPacket());

  // Witness framing round-trip
  const framed = encodeWitness([new Uint8Array([1, 2, 3]), new Uint8Array(64).fill(9)]);
  const decoded = decodeWitness(framed);
  assert.equal(decoded?.length, 2);
  assert.deepEqual(decoded?.[0], new Uint8Array([1, 2, 3]));
});

test("RFQ messages, OptionPosition, and NIP-44 / NIP-78 Nostr sealing round-trip", () => {
  const clientPriv = priv(31);
  const deskPriv = priv(32);
  const clientPub = bytesToHex(pubX(31));
  const deskPub = bytesToHex(pubX(32));
  const oraclePub = bytesToHex(pubX(33));
  const backupPub = bytesToHex(pubX(34));
  const serverKey = pubX(35);
  const emulatorKey = pubCompressed(36);
  const clientScript = bytesToHex(payoutVtxo(pubX(31), serverKey, EXIT).pkScript);
  const deskScript = bytesToHex(payoutVtxo(pubX(32), serverKey, EXIT).pkScript);

  const req: RfqRequest = {
    v: 1,
    type: "rfq_request",
    rfq_id: "ab".repeat(32),
    pair: PAIR,
    amount_side: "from",
    amount: "100000000",
    profile: {
      side: 0,
      kind: 0,
      strike: 11_500_000,
      limit: 0,
      expiry: 1_800_000_000,
      user_pubkey: clientPub,
      user_pk_script: clientScript,
    },
  };
  assert.deepEqual(parseWire(req), req);
  assert.equal(requestRefusal(req, 1_800_000_000 - 86_400), "");
  assert.equal(requestRefusal(req, 1_800_000_000 - 60), "expiry");
  assert.equal(premiumRefusal(1_500_000n, 100_000_000n), "");
  assert.equal(premiumRefusal(DUST_SATS, 100_000_000n), "premium");

  // Sealed RFQ round-trip
  const sealed = seal(clientPriv, deskPub, req, 1_799_000_000);
  assert.deepEqual(openSealed(deskPriv, sealed), req);

  const quote: RfqQuote = {
    v: 1,
    type: "rfq_quote",
    rfq_id: req.rfq_id,
    pair: PAIR,
    from_amount: "100000000",
    to_amount: "1500000",
    solver_pubkey: deskPub,
    valid_until: 1_799_000_060,
    profile: {
      side: 0,
      kind: 0,
      strike: 11_500_000,
      limit: 0,
      expiry: 1_800_000_000,
      writer_pubkey: clientPub,
      writer_pk_script: clientScript,
      holder_pubkey: deskPub,
      holder_pk_script: deskScript,
      oracle_pubkey: oraclePub,
      backup_pubkey: backupPub,
      void_after: 86_400,
      fallback_delay: 22_016,
      final_exit_delay: 108_032,
      deadline: 1_799_000_060,
      exit: Number(EXIT),
      intent_address: bindContracts({
        side: 0,
        kind: 0,
        strike: 11_500_000n,
        limit: 0n,
        collateral: 100_000_000n,
        premium: 1_500_000n,
        expiry: 1_800_000_000n,
        deadline: 1_799_000_060n,
        exit: EXIT,
        writerPk: pubX(31),
        holderPk: pubX(32),
        oraclePk: pubX(33),
        backupPk: pubX(34),
        serverKey,
        emulatorKey,
      }).intentAddress,
      vault_address: bindContracts({
        side: 0,
        kind: 0,
        strike: 11_500_000n,
        limit: 0n,
        collateral: 100_000_000n,
        premium: 1_500_000n,
        expiry: 1_800_000_000n,
        deadline: 1_799_000_060n,
        exit: EXIT,
        writerPk: pubX(31),
        holderPk: pubX(32),
        oraclePk: pubX(33),
        backupPk: pubX(34),
        serverKey,
        emulatorKey,
      }).vaultAddress,
    },
  };
  assert.deepEqual(parseWire(quote), quote);

  const pos: OptionPosition = {
    v: 1,
    type: "option_position",
    program_id: OPTION_VAULT_PROGRAM_ID,
    rfq_id: req.rfq_id,
    pair: PAIR,
    side: 0,
    kind: 0,
    collateral: "100000000",
    premium: "1500000",
    strike: "11500000",
    limit: "0",
    expiry: 1_800_000_000,
    exit: Number(EXIT),
    writer_pubkey: clientPub,
    writer_pk_script: clientScript,
    holder_pubkey: deskPub,
    holder_pk_script: deskScript,
    oracle_pubkey: oraclePub,
    backup_pubkey: backupPub,
    void_after: 86_400,
    fallback_delay: 22_016,
    final_exit_delay: 108_032,
    vault_address: quote.profile.vault_address,
    fill_txid: "cd".repeat(32),
  };
  assert.deepEqual(parsePosition(pos), pos);
  // Backup key matching either writer or holder is rejected
  assert.equal(parsePosition({ ...pos, backup_pubkey: clientPub }), null);
  assert.equal(parsePosition({ ...pos, backup_pubkey: deskPub }), null);
  // Signed NIP-78 event verifies
  const ev = positionEvent(deskPriv, pos, 1_799_000_010);
  assert.deepEqual(readPosition(ev), pos);
});

test("L2: inspectSealed extracts rfq_id from malformed rfq_request frames so the desk can refuse immediately", async () => {
  const { encrypt, getConversationKey } = await import("nostr-tools/nip44");
  const { getPublicKey } = await import("nostr-tools/pure");
  const { inspectSealed } = await import("./nostr.ts");
  const clientSk = new Uint8Array(32).fill(5);
  const deskSk = new Uint8Array(32).fill(6);
  const clientPk = getPublicKey(clientSk);
  const deskPk = getPublicKey(deskSk);
  const conv = getConversationKey(clientSk, deskPk);

  const malformed = {
    v: 1,
    type: "rfq_request",
    rfq_id: "aa".repeat(32),
    pair: "BTC/USD",
    amount_side: "to",
    amount: "100000",
    profile: { side: 1, kind: 4, strike: 5_000_000, limit: 6_000_000, expiry: 1_800_000_000 },
  };
  const opened = inspectSealed(deskSk, { pubkey: clientPk, content: encrypt(JSON.stringify(malformed), conv) });
  assert.deepEqual(opened, { ok: false, invalidRfqId: "aa".repeat(32) });

  const garbage = inspectSealed(deskSk, { pubkey: clientPk, content: encrypt("{not-json", conv) });
  assert.deepEqual(garbage, { ok: false });
  const badType = inspectSealed(deskSk, {
    pubkey: clientPk,
    content: encrypt(JSON.stringify({ type: "other", rfq_id: "aa".repeat(32) }), conv),
  });
  assert.deepEqual(badType, { ok: false });
});

test("Executor.connect accepts operatorPubkey and legacy serverPubkey, and rejects mismatches", async () => {
  const serverKey = pubCompressed(41);
  const emulatorKey = pubCompressed(42);
  const wrongKey = pubCompressed(43);
  const origFetch = globalThis.fetch;
  try {
    let payload: Record<string, string> = {
      operatorPubkey: bytesToHex(serverKey),
      emulatorPubkey: bytesToHex(emulatorKey),
    };
    globalThis.fetch = (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
    assert.ok(await Executor.connect("https://executor.example", { serverKey, emulatorKey }));

    // Legacy serverPubkey still accepted when operatorPubkey is absent
    payload = { serverPubkey: bytesToHex(serverKey), emulatorPubkey: bytesToHex(emulatorKey) };
    assert.ok(await Executor.connect("https://executor.example", { serverKey, emulatorKey }));

    // Mismatched operatorPubkey or emulatorPubkey returns undefined
    payload = { operatorPubkey: bytesToHex(wrongKey), emulatorPubkey: bytesToHex(emulatorKey) };
    assert.equal(await Executor.connect("https://executor.example", { serverKey, emulatorKey }), undefined);
    payload = { operatorPubkey: bytesToHex(serverKey), emulatorPubkey: bytesToHex(wrongKey) };
    assert.equal(await Executor.connect("https://executor.example", { serverKey, emulatorKey }), undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("E6: pool executor renewal templates forward assets and pair unsettled/settled packet rules", async () => {
  const {
    reboardHashpriceSettledTemplate,
    reboardHashpriceTemplate,
    reboardPoolSettledTemplate,
    reboardPoolTemplate,
  } = await import("./executor.ts");
  for (const [unsettled, settled] of [
    [reboardPoolTemplate("art1"), reboardPoolSettledTemplate("art1")],
    [reboardHashpriceTemplate("art2"), reboardHashpriceSettledTemplate("art2")],
  ] as const) {
    assert.deepEqual(unsettled.outputs[0]?.assets, [{ from: "pool" }]);
    assert.deepEqual(settled.outputs[0]?.assets, [{ from: "pool" }]);
    assert.deepEqual(unsettled.packets, { unmatched: "reject" });
    assert.deepEqual(settled.packets, {
      unmatched: "reject",
      rules: [{ type: 32, action: "copy", from: "pool" }],
    });
  }
});

test("Bitcoin mainnet profile defaults collateralMax to 0.5 BTC (arkade.computer vtxoMaxAmount)", () => {
  const btc = networkProfile("bitcoin");
  assert.equal(MAINNET_COLLATERAL_MAX, 50_000_000n);
  assert.equal(btc.collateralMax, 50_000_000n);
  assert.ok(btc.collateralMax >= btc.collateralMin);
});
