import assert from "node:assert/strict";
import test from "node:test";

import { ArkAddress, CSVMultisigTapscript, Transaction, arkade } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { EXIT, OPTION_VAULT_PROGRAM_ID, PAIR } from "../../protocol/constants.ts";
import { buildOptionRefund, buildOptionSettle } from "../../protocol/cospend.ts";
import { bindContracts, payoutVtxo } from "../../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../../protocol/hex.ts";
import { parseWire, type RfqQuote } from "../../protocol/messages.ts";
import { settlePayouts } from "../../protocol/payoff.ts";
import { optionVaultProgram } from "../../protocol/programs.ts";
import { positionFromAnnouncement, termsFor as settlerTerms } from "../../settle/positions.ts";
import { clock } from "./format.ts";
import { storedTerms, termsFrom, verifiedSignerKey } from "./fund.ts";
import { NAV_ICON, navHtml, navItems, parseRoute, positionsListHtml } from "./routes.ts";
import { bundlePayoutAt, indicativePoolCatalog, verifyPoolContract } from "./hashprice.ts";
import { FILL_GRACE_S, LAPSE_WATCH_S, nextStatus, shouldKeepBeforeForget, type Position } from "./store.ts";
import { clientAt, clientBitcoinAt, earnTerms, expiryFor, protectTerms, underwriteTerms, upsideTerms, valueAt } from "./terms.ts";
import { VaultUnresolved, readVault, type VaultChain, type VaultChainCoin } from "./watch.ts";

function priv(seed: number): Uint8Array {
  const b = new Uint8Array(32);
  b[31] = seed;
  return b;
}
const pubX = (seed: number) => schnorr.getPublicKey(priv(seed));

const serverKey = secp256k1.getPublicKey(priv(1), true);
const emulatorKey = secp256k1.getPublicKey(priv(2), true);
const deskPk = pubX(3);
const oraclePk = pubX(4);
const userPk = pubX(5);
const NOW = Date.UTC(2026, 11, 2, 12) / 1000;

test("expiries land on a Friday at 08:00 UTC, on the desk's 300 s grid, at least two days out", () => {
  for (const days of [1, 7, 30, 90, 180]) {
    const expiry = expiryFor(days, NOW);
    const d = new Date(expiry * 1000);
    assert.equal(d.getUTCDay(), 5);
    assert.equal(d.getUTCHours(), 8);
    assert.equal(expiry % 300, 0);
    assert.ok(expiry >= NOW + 2 * 86_400);
    if (days >= 7) assert.ok(Math.abs(expiry - (NOW + days * 86_400)) <= 3.5 * 86_400);
    assert.ok(expiry <= NOW + 180 * 86_400);
  }
});

test("Earn keeps all its Bitcoin at or below the cap and the cap's dollar value above it", () => {
  const t = earnTerms({ collateral: 10_000_000n, days: 30, capPct: 15, spotCents: 6_000_000, now: NOW });
  assert.equal(t.strike, 6_900_000);
  assert.equal(clientAt(t, 5_000_000), 10_000_000n);
  assert.equal(clientAt(t, 6_900_000), 10_000_000n);
  // At $138,000, twice the cap, the client keeps half its Bitcoin: still worth $6,900.
  assert.equal(clientAt(t, 13_800_000), 5_000_000n);
  assert.equal(clientBitcoinAt(t, 70_000n, 13_800_000), 5_070_000n);
});

test("Protect's put spread pays at least the dollar fall down to its limit, and the full lock below", () => {
  const t = protectTerms({ notional: 10_000_000n, days: 30, strikePct: 5, limitPct: 30, spotCents: 6_000_000, now: NOW });
  assert.equal(t.kind, 2);
  assert.equal(t.strike, 5_700_000);
  assert.equal(t.limit, 4_000_000);
  for (const cents of [5_600_000, 5_000_000, 4_500_000, 4_000_000]) {
    const paidUsd = (Number(clientAt(t, cents)) / 1e8) * (cents / 100);
    const fallUsd = (Number(t.notional) / 1e8) * ((t.strike - cents) / 100);
    assert.ok(paidUsd >= fallUsd - 0.01, `at ${cents}: ${paidUsd} < ${fallUsd}`);
  }
  assert.equal(clientAt(t, 3_000_000), t.collateral);
  assert.equal(clientAt(t, 5_800_000), 0n);
});

test("Protect at half the strike is the limited put: the exact dollar fall per Bitcoin", () => {
  const t = protectTerms({ notional: 10_000_000n, days: 30, strikePct: 0, limitPct: 50, spotCents: 6_000_000, now: NOW });
  assert.equal(t.kind, 1);
  assert.equal(t.limit, 0);
  assert.equal(t.collateral, t.notional);
  const v = valueAt(t, 0n, 4_000_000);
  assert.ok(Math.abs(v.with - 6_000) < 0.01, `held at ${v.with}`);
});

test("Upside's call spread pays the dollar rise in full at its cap, and holds that Bitcoin above it", () => {
  const t = upsideTerms({ notional: 10_000_000n, days: 30, strikePct: 5, capPct: 30, spotCents: 6_000_000, now: NOW });
  assert.equal(t.kind, 3);
  assert.equal(t.side, 1);
  assert.equal(t.strike, 6_300_000);
  assert.equal(t.limit, 8_200_000);
  assert.equal(clientAt(t, 6_300_000), 0n);
  const atCap = (Number(clientAt(t, t.limit)) / 1e8) * (t.limit / 100);
  assert.ok(Math.abs(atCap - 1_900) < 0.1, `at the cap ${atCap}`);
  assert.equal(clientAt(t, 10_000_000), t.collateral);
  // Below the strike the result is the premium lost; nothing is compared against holding.
  assert.equal(clientBitcoinAt(t, 50_000n, 5_000_000), -50_000n);
  assert.equal(valueAt(t, 50_000n, 5_000_000).without, 0);
});

test("Underwrite keeps everything at the strike, loses all at the limit, and doubles the dollar fall in between on kind 1", () => {
  const t = underwriteTerms({ collateral: 10_000_000n, days: 30, strikePct: 10, limitPct: 50, spotCents: 6_000_000, now: NOW });
  assert.equal(t.side, 0);
  assert.equal(t.kind, 1);
  assert.equal(t.strike, 5_400_000);
  assert.equal(clientAt(t, 5_400_000), 10_000_000n);
  assert.equal(clientAt(t, 2_700_000), 0n);
  // $43,200: holding loses $1,080 on ₿0.1 from the strike; underwriting loses twice that.
  const v = valueAt(t, 0n, 4_320_000);
  assert.ok(Math.abs(v.with - (5_400 - 2 * 1_080)) < 0.01, `kept ${v.with}`);
  const spread = underwriteTerms({ collateral: 10_000_000n, days: 30, strikePct: 10, limitPct: 20, spotCents: 6_000_000, now: NOW });
  assert.equal(spread.kind, 2);
  assert.equal(spread.limit, 4_300_000);
  assert.equal(clientAt(spread, 4_300_000), 0n);
  assert.equal(clientAt(spread, 4_850_000), 5_000_000n);
});

test("the client and the desk derive the same contracts from a quote, for every product: all four kinds, written and bought", () => {
  const user = payoutVtxo(userPk, serverKey, EXIT);
  const address = user.address("tark", serverKey.subarray(1)).encode();
  const decoded = ArkAddress.decode(address);
  const signer = verifiedSignerKey(address, bytesToHex(userPk), serverKey, EXIT);
  assert.ok(signer);
  const pasted = { payoutKey: decoded.vtxoTaprootKey.subarray(-32), serverKey, emulatorKey };
  const deskScript = bytesToHex(payoutVtxo(deskPk, serverKey, EXIT).pkScript);
  for (const [side, kindFor] of [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [1, 3]] as const) {
    for (const binding of [{ signerKey: signer, payoutKey: pasted.payoutKey, serverKey, emulatorKey }, pasted]) {
      const quote = {
        side,
        kind: kindFor,
        strike: 6_900_000n,
        limit: kindFor === 2 ? 4_000_000n : kindFor === 3 ? 9_000_000n : 0n,
        collateral: 10_000_000n,
        premium: 70_000n,
        expiry: BigInt(expiryFor(30, NOW)),
        deadline: BigInt(NOW + 60),
        deskPkHex: bytesToHex(deskPk),
        oraclePkHex: bytesToHex(oraclePk),
      };
      const client = bindContracts(termsFrom(quote, binding));
      // The desk's view, from the request's user_pubkey and user_pk_script.
      const userPubkey = bytesToHex("signerKey" in binding && binding.signerKey ? binding.signerKey : binding.payoutKey);
      const userScript = bytesToHex(decoded.pkScript);
      const stored = {
        side,
        kind: quote.kind,
        strike: String(quote.strike),
        limit: String(quote.limit),
        collateral: String(quote.collateral),
        premium: String(quote.premium),
        expiry: Number(quote.expiry),
        deadline: Number(quote.deadline),
        exit: Number(EXIT),
        voidAfter: 86_400,
        fallbackDelay: 22_016,
        finalExitDelay: 108_032,
        writerPubkey: side === 0 ? userPubkey : bytesToHex(deskPk),
        writerPkScript: side === 0 ? userScript : deskScript,
        holderPubkey: side === 0 ? bytesToHex(deskPk) : userPubkey,
        holderPkScript: side === 0 ? deskScript : userScript,
        oraclePubkey: bytesToHex(oraclePk),
        backupPubkey: bytesToHex(emulatorKey.subarray(1)),
      };
      const desk = bindContracts(storedTerms(stored, serverKey, emulatorKey));
      assert.equal(client.intentAddress, desk.intentAddress);
      assert.equal(client.vaultAddress, desk.vaultAddress);
      assert.equal(bytesToHex(client.userPkScript), userScript);
    }
  }
});

test("a quote and an announcement survive the desk's and settler's own parsers and rebuild the client's vault", () => {
  const user = payoutVtxo(userPk, serverKey, EXIT);
  const address = user.address("tark", serverKey.subarray(1)).encode();
  const signer = verifiedSignerKey(address, bytesToHex(userPk), serverKey, EXIT);
  const binding = { signerKey: signer, payoutKey: ArkAddress.decode(address).vtxoTaprootKey.subarray(-32), serverKey, emulatorKey };
  // A longer exit and a separate backup key, as on mainnet.
  const exit = 605_184n;
  const backup = pubX(9);
  for (const [side, kind, limit] of [[0, 0, 0n], [0, 2, 4_000_000n], [1, 1, 0n], [1, 3, 9_000_000n]] as const) {
    const req = {
      side,
      kind,
      strike: 6_900_000n,
      limit,
      collateral: 10_000_000n,
      premium: 70_000n,
      expiry: BigInt(expiryFor(30, NOW)),
      deadline: BigInt(NOW + 60),
      deskPkHex: bytesToHex(deskPk),
      oraclePkHex: bytesToHex(oraclePk),
      backupPkHex: bytesToHex(backup),
      voidAfter: 86_400n,
      fallbackDelay: 605_184n,
      finalExitDelay: 691_200n,
      exit,
    };
    const client = bindContracts(termsFrom(req, binding));
    const userPubkey = bytesToHex(userPk);
    const quote: RfqQuote = {
      v: 1,
      type: "rfq_quote",
      rfq_id: "11".repeat(32),
      pair: PAIR,
      from_amount: side === 0 ? "10000000" : "70000",
      to_amount: side === 0 ? "70000" : "10000000",
      solver_pubkey: bytesToHex(deskPk),
      valid_until: NOW + 60,
      profile: {
        side,
        kind,
        strike: 6_900_000,
        limit: Number(limit),
        expiry: Number(req.expiry),
        writer_pubkey: side === 0 ? userPubkey : bytesToHex(deskPk),
        writer_pk_script: bytesToHex(client.writerPkScript),
        holder_pubkey: side === 0 ? bytesToHex(deskPk) : userPubkey,
        holder_pk_script: bytesToHex(client.holderPkScript),
        oracle_pubkey: bytesToHex(oraclePk),
        backup_pubkey: bytesToHex(backup),
        void_after: 86_400,
        fallback_delay: 605_184,
        final_exit_delay: 691_200,
        deadline: NOW + 60,
        exit: Number(exit),
        intent_address: client.intentAddress,
        vault_address: client.vaultAddress,
      },
    };
    assert.ok(parseWire(JSON.parse(JSON.stringify(quote))), `the desk's parser accepts side ${side} kind ${kind}`);
    const announced = positionFromAnnouncement({
      v: 1,
      type: "option_position",
      program_id: OPTION_VAULT_PROGRAM_ID,
      rfq_id: quote.rfq_id,
      pair: PAIR,
      side,
      kind,
      collateral: "10000000",
      premium: "70000",
      strike: "6900000",
      limit: limit.toString(),
      expiry: Number(req.expiry),
      exit: Number(exit),
      writer_pubkey: quote.profile.writer_pubkey,
      writer_pk_script: quote.profile.writer_pk_script,
      holder_pubkey: quote.profile.holder_pubkey,
      holder_pk_script: quote.profile.holder_pk_script,
      oracle_pubkey: quote.profile.oracle_pubkey,
      backup_pubkey: quote.profile.backup_pubkey,
      void_after: 86_400,
      fallback_delay: 605_184,
      final_exit_delay: 691_200,
      vault_address: client.vaultAddress,
      fill_txid: "22".repeat(32),
    });
    assert.ok(announced);
    const settler = bindContracts(settlerTerms(announced, serverKey, emulatorKey, "tark"));
    assert.equal(settler.vaultAddress, client.vaultAddress, `the settler rebuilds side ${side} kind ${kind}`);
  }
});

const CHECKPOINT_HEX = "03080040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac";

function syntheticPsbt(outputs: { script: Uint8Array; amount: bigint }[]): { id: string; raw: string } {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32), index: 0 });
  for (const out of outputs) tx.addOutput(out);
  return { id: tx.id, raw: base64.encode(tx.toPSBT()) };
}

function mockChain(live: VaultChainCoin[], spent: VaultChainCoin[], txs: Record<string, string>): VaultChain {
  return {
    async getVtxos(opts) {
      return { vtxos: opts.spendableOnly ? live : opts.spentOnly ? spent : [...live, ...spent] };
    },
    async getVirtualTxs(txids) {
      return { txs: txids.flatMap((id) => (txs[id.toLowerCase()] ? [txs[id.toLowerCase()]!] : [])) };
    },
  };
}

test("readVault ignores dust and round forfeits, rejects checkpoint fallbacks and unread spends, and reads real settlements and refunds", async () => {
  const user = payoutVtxo(userPk, serverKey, EXIT);
  const address = user.address("tark", serverKey.subarray(1)).encode();
  const signer = verifiedSignerKey(address, bytesToHex(userPk), serverKey, EXIT);
  const binding = { signerKey: signer, payoutKey: ArkAddress.decode(address).vtxoTaprootKey.subarray(-32), serverKey, emulatorKey };
  const collateral = 10_000_000n;
  const premium = 120_000n;
  const strike = 6_900_000n;
  const expiry = BigInt(expiryFor(30, NOW));
  const terms = termsFrom({
    side: 0,
    kind: 0,
    strike,
    limit: 0n,
    collateral,
    premium,
    expiry,
    deadline: BigInt(NOW + 60),
    deskPkHex: bytesToHex(deskPk),
    oraclePkHex: bytesToHex(oraclePk),
  }, binding);
  const bound = bindContracts(terms);
  const vaultScript = new arkade.ArkadeProgramScript(optionVaultProgram(), bound.vault, {
    serverKey: serverKey.subarray(1),
    emulatorKey,
  });
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(CHECKPOINT_HEX));
  const prev = new Transaction({ version: 3, allowUnknownOutputs: true });
  prev.addInput({ txid: new Uint8Array(32), index: 0 });
  prev.addOutput({ script: bound.vaultPkScript, amount: collateral });
  const vaultCoin = { txid: prev.id, vout: 0, value: collateral, prevTx: prev.toBytes(true, true) };

  // Build real OptionVault settle and refund PSBTs, plus unrelated checkpoint and forfeit PSBTs.
  const fixPrice18 = 75_000n * 10n ** 18n; // $75,000 -> 7_500_000 cents
  const payouts = settlePayouts({
    kind: 0,
    price: 7_500_000n,
    strike,
    limit: 0n,
    collateral,
    locked: collateral,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
  });
  const settleBuilt = buildOptionSettle({
    vault: { script: vaultScript, coin: vaultCoin },
    fixing: {
      price: fixPrice18,
      time: expiry + 5n,
      nonce: 1n,
      intentExpiry: expiry + 3600n,
      sig: new Uint8Array(64).fill(1),
      oracleSig: new Uint8Array(64).fill(2),
    },
    payouts,
    checkpoint,
  });
  const settleId = settleBuilt.arkTx.id;
  const settleRaw = base64.encode(settleBuilt.arkTx.toPSBT());

  const refundBuilt = buildOptionRefund({
    vault: { script: vaultScript, coin: vaultCoin },
    premium,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
    checkpoint,
  });
  const refundId = refundBuilt.arkTx.id;
  const refundRaw = base64.encode(refundBuilt.arkTx.toPSBT());

  const unrelatedScript = hexToBytes(`5120${"99".repeat(32)}`);
  const checkpointPsbt = syntheticPsbt([{ script: unrelatedScript, amount: collateral }]);
  const forfeitPsbt = syntheticPsbt([{ script: unrelatedScript, amount: collateral }]);

  const opts = {
    premium,
    holderPkScript: bytesToHex(bound.holderPkScript),
    writerPkScript: bytesToHex(bound.writerPkScript),
  };
  const userScriptHex = bytesToHex(bound.userPkScript);

  // Dust live coin (< collateral) does not count as an active vault.
  const dust = await readVault(bound.vaultAddress, userScriptHex, collateral, {
    ...opts,
    chain: mockChain([{ txid: "aa".repeat(32), value: 1_000 }], [], {}),
  });
  assert.equal(dust.vault, "none");

  // Checkpoint fallback (no arkTxId, spentBy is a checkpoint PSBT) must not become "refunded".
  await assert.rejects(
    readVault(bound.vaultAddress, userScriptHex, collateral, {
      ...opts,
      chain: mockChain([], [{ txid: prev.id, value: collateral, isSpent: true, spentBy: checkpointPsbt.id }], {
        [checkpointPsbt.id]: checkpointPsbt.raw,
      }),
    }),
    VaultUnresolved,
  );

  // Mid-round renewal (old coin spent in round, new VTXO not indexed yet) must stay unresolved.
  await assert.rejects(
    readVault(bound.vaultAddress, userScriptHex, collateral, {
      ...opts,
      chain: mockChain(
        [],
        [{ txid: "11".repeat(32), value: collateral, isSpent: true, settledBy: "22".repeat(32), spentBy: forfeitPsbt.id }],
        { [forfeitPsbt.id]: forfeitPsbt.raw },
      ),
    }),
    VaultUnresolved,
  );

  // Renewed vault (forfeit tx) followed by an unreadable settlement stays unresolved.
  await assert.rejects(
    readVault(bound.vaultAddress, userScriptHex, collateral, {
      ...opts,
      chain: mockChain(
        [],
        [
          { txid: "11".repeat(32), value: collateral, isSpent: true, settledBy: "22".repeat(32), spentBy: forfeitPsbt.id },
          { txid: prev.id, value: collateral, isSpent: true, arkTxId: settleId },
        ],
        { [forfeitPsbt.id]: forfeitPsbt.raw },
      ),
    }),
    VaultUnresolved,
  );

  // Renewed vault followed by a readable settlement resolves to the settlement fixing and payout.
  const settled = await readVault(bound.vaultAddress, userScriptHex, collateral, {
    ...opts,
    chain: mockChain(
      [],
      [
        { txid: "11".repeat(32), value: collateral, isSpent: true, settledBy: "22".repeat(32), spentBy: forfeitPsbt.id },
        { txid: prev.id, value: collateral, isSpent: true, arkTxId: settleId },
      ],
      { [forfeitPsbt.id]: forfeitPsbt.raw, [settleId]: settleRaw },
    ),
  });
  assert.equal(settled.vault, "spent");
  assert.equal(settled.settleTxid, settleId);
  assert.equal(settled.fixCents, "7500000");
  assert.equal(settled.received, String((collateral * strike) / 7_500_000n));

  // Renewed vault followed by a real OptionVault.refund resolves cleanly to refunded.
  const refunded = await readVault(bound.vaultAddress, userScriptHex, collateral, {
    ...opts,
    chain: mockChain(
      [],
      [
        { txid: "11".repeat(32), value: collateral, isSpent: true, settledBy: "22".repeat(32), spentBy: forfeitPsbt.id },
        { txid: prev.id, value: collateral, isSpent: true, arkTxId: refundId },
      ],
      { [forfeitPsbt.id]: forfeitPsbt.raw, [refundId]: refundRaw },
    ),
  });
  assert.equal(refunded.vault, "spent");
  assert.equal(refunded.settleTxid, refundId);
  assert.equal(refunded.fixCents, "");
  assert.equal(refunded.received, String(collateral - premium));

  // A refund candidate must not override another unread non-round spend.
  await assert.rejects(
    readVault(bound.vaultAddress, userScriptHex, collateral, {
      ...opts,
      chain: mockChain(
        [],
        [
          { txid: prev.id, value: collateral, isSpent: true, arkTxId: refundId },
          { txid: "33".repeat(32), value: collateral, isSpent: true, arkTxId: settleId },
        ],
        { [refundId]: refundRaw },
      ),
    }),
    VaultUnresolved,
  );
});

test("forget guard allows deleting returned positions while keeping live, filled, or newly arrived deposits", () => {
  const tx = "aa".repeat(32);
  assert.equal(shouldKeepBeforeForget("returned", { phase: "refunded", refundable: false, fundingTxid: tx }), false);
  assert.equal(shouldKeepBeforeForget("returned", { phase: "refunded", refundable: true, fundingTxid: tx }), true);
  assert.equal(shouldKeepBeforeForget("returned", { phase: "filled", refundable: false, fundingTxid: tx }), true);
  assert.equal(shouldKeepBeforeForget("lapsed", { phase: "expired", refundable: false, fundingTxid: "" }), false);
  assert.equal(shouldKeepBeforeForget("lapsed", { phase: "expired", refundable: true, fundingTxid: tx }), true);
  assert.equal(shouldKeepBeforeForget("lapsed", { phase: "funded", refundable: false, fundingTxid: tx }), true);
  assert.equal(shouldKeepBeforeForget("lapsed", { phase: "refunded", refundable: false, fundingTxid: tx }), true);
});

test("walletTxid grace window lapses after 24 hours, and clock formats multi-hour countdowns", () => {
  const deadline = NOW + 60;
  const expiry = expiryFor(30, NOW);
  const open = { phase: "expired" as const, refundable: false, fundingTxid: "", vault: "none" as const, fixCents: "" };
  const sent = { deadline, expiry, walletTxid: "bb".repeat(32) };
  assert.equal(nextStatus(sent, open, deadline + FILL_GRACE_S + 10), "sending");
  assert.equal(nextStatus(sent, open, deadline + LAPSE_WATCH_S - 1), "sending");
  assert.equal(nextStatus(sent, open, deadline + LAPSE_WATCH_S), "lapsed");

  assert.equal(clock(-5), "0:00");
  assert.equal(clock(42), "0:42");
  assert.equal(clock(60), "1:00");
  assert.equal(clock(3_661), "1:01:01");
  assert.equal(clock(86_400), "24:00:00");
});

test("appConfig rejects empty desk pubkeys and missing or reused mainnet backup keys", async () => {
  const buildUrl = new URL("../../scripts/app-build.mjs", import.meta.url).href;
  const { appConfig } = (await import(buildUrl)) as { appConfig: (env: Record<string, string | undefined>) => { desks: { name: string; pubkey: string }[] } };
  const k1 = "11".repeat(32);
  const k2 = "22".repeat(32);
  const k3 = "33".repeat(32);
  assert.throws(() => appConfig({ SOVEREIGN_DESKS: "Sovereign:" }), /64-hex/);
  assert.throws(() => appConfig({ SOVEREIGN_DESKS: "Sovereign:nothex" }), /64-hex/);
  assert.throws(() => appConfig({ NETWORK: "bitcoin", SOVEREIGN_DESKS: k1, SOVEREIGN_ORACLE_PUBKEY: k2 }), /SOVEREIGN_BACKUP_PUBKEY/);
  assert.throws(
    () => appConfig({ NETWORK: "bitcoin", SOVEREIGN_DESKS: k1, SOVEREIGN_ORACLE_PUBKEY: k2, SOVEREIGN_BACKUP_PUBKEY: k1 }),
    /differ/,
  );
  const ok = appConfig({ NETWORK: "bitcoin", SOVEREIGN_DESKS: `Sovereign:${k1}`, SOVEREIGN_ORACLE_PUBKEY: k2, SOVEREIGN_BACKUP_PUBKEY: k3 });
  assert.deepEqual(ok.desks, [{ name: "Sovereign", pubkey: k1 }]);
});

test("route mapping resolves Earn modes, Hashprice modes, and Upside, and the nav has five items", () => {
  const cap = parseRoute("#/");
  const carry = parseRoute("#/underwrite");
  const hpProtect = parseRoute("#/hashprice");
  const hpExposure = parseRoute("#/hashprice/exposure");
  const upside = parseRoute("#/upside");
  const protect = parseRoute("#/protect");
  assert.deepEqual(cap, { name: "earn", mode: "cap" });
  assert.deepEqual(carry, { name: "earn", mode: "carry" });
  assert.deepEqual(hpProtect, { name: "hashprice", hpMode: "protect" });
  assert.deepEqual(hpExposure, { name: "hashprice", hpMode: "exposure" });
  assert.deepEqual(upside, { name: "upside" });
  assert.deepEqual(protect, { name: "protect" });

  const capNav = navItems(cap, 0);
  const carryNav = navItems(carry, 0);
  const hpNav = navItems(hpExposure, 0);
  assert.equal(capNav.length, 5);
  assert.deepEqual(capNav.map((item) => item.label), ["Earn", "Protect", "Hashprice", "Positions", "How it works"]);
  assert.equal(capNav[0]!.active, true);
  assert.equal(capNav.filter((item) => item.active).length, 1);
  assert.equal(carryNav[0]!.active, true);
  assert.equal(carryNav.filter((item) => item.active).length, 1);
  assert.equal(hpNav[2]!.active, true);
  assert.equal(hpNav.filter((item) => item.active).length, 1);

  const capHtml = navHtml(cap, 0);
  const carryHtml = navHtml(carry, 0);
  assert.ok(capHtml.includes('href="#/" aria-current="page"'));
  assert.ok(carryHtml.includes('href="#/" aria-current="page"'));
  assert.ok(capHtml.includes('href="#/hashprice"'));
  assert.equal(capHtml.includes("#/underwrite"), false);
  assert.equal(capHtml.includes("#/upside"), false);
});

test("indicativePoolCatalog builds 30d and 90d BTC-denominated HashpricePosition pools and bundle payouts conserve collateral", () => {
  const cat = indicativePoolCatalog(null, 6_000_000);
  assert.equal(cat.pools.length, 2);
  for (const pool of cat.pools) {
    const col = BigInt(pool.collateralSats);
    const strike = BigInt(pool.strikeSats);
    for (const hp of [0n, strike / 2n, strike, (strike + col) / 2n, col, col + 500_000n]) {
      const longPay = bundlePayoutAt(pool, "long", 5, hp);
      const shortPay = bundlePayoutAt(pool, "short", 5, hp);
      assert.equal(longPay + shortPay, 5n * col);
    }
    assert.equal(verifyPoolContract(pool, { serverKey, emulatorKey }).ok, false, "un-deployed preview pool is not verified live");
  }
});

test("positions list renders a side-1 kind-3 Upside position with its icon and cost", () => {
  const upsidePosition: Position = {
    rfqId: "44".repeat(32),
    desk: "Sovereign",
    deskPubkey: bytesToHex(deskPk),
    validUntil: NOW + 60,
    side: 1,
    kind: 3,
    strike: "6300000",
    limit: "8200000",
    collateral: "2317074",
    premium: "150000",
    expiry: expiryFor(30, NOW),
    deadline: NOW + 60,
    exit: Number(EXIT),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    writerPubkey: bytesToHex(deskPk),
    writerPkScript: `5120${"11".repeat(32)}`,
    holderPubkey: bytesToHex(userPk),
    holderPkScript: `5120${"22".repeat(32)}`,
    oraclePubkey: bytesToHex(oraclePk),
    backupPubkey: bytesToHex(emulatorKey.subarray(1)),
    intentAddress: "tark1intent",
    vaultAddress: "tark1vault",
    userAddress: "tark1user",
    userPubkey: bytesToHex(userPk),
    userPkScript: `5120${"22".repeat(32)}`,
    sendSats: "150000",
    status: "active",
    refundable: false,
    createdAt: NOW,
    spotCents: "6000000",
    fundingTxid: "55".repeat(32),
    fillTxid: "66".repeat(32),
    settleTxid: "",
    walletTxid: "",
    received: "",
    fixCents: "",
    unrolled: false,
    uri: "",
    notional: "10000000",
  };
  const html = positionsListHtml([upsidePosition], "tark1user");
  assert.ok(html.includes(`href="#/positions/${upsidePosition.rfqId}"`));
  assert.ok(html.includes("Upside · ₿0.1 from $63,000 to $82,000"));
  assert.ok(html.includes(NAV_ICON["#/upside"]!));
  assert.ok(html.includes("Active"));
  assert.ok(html.includes("Cost ₿0.0015"));
});
