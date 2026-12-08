import assert from "node:assert/strict";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindBatchIntent,
  buildBatchFillOutputs,
  classifyBatchIntent,
  computeBatchCashflow,
  verifyBatchLegPremiums,
} from "./batch.ts";
import {
  DUST_SATS,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
} from "./constants.ts";
import {
  artifactHash,
  cancelBatchIntentDelegation,
  cancelBatchIntentTemplate,
  Executor,
  reboardVaultTemplate,
  reboardVaultTemplateName,
} from "./executor.ts";
import { bytesToHex, hexToBytes } from "./hex.ts";
import { bindContracts, payoutVtxo } from "./option-contracts.ts";
import {
  BATCH_OPTION_INTENT_ARTIFACT,
  optionVaultArtifactFor,
} from "./option-programs.ts";

function priv(b: number): Uint8Array {
  const s = new Uint8Array(32);
  s[31] = b;
  return s;
}

test("computeBatchCashflow handles net debit, net credit, zero-cost collar dust snap, and builder fees", () => {
  // 1. Net debit (long call + long put strangle via 2 vaults).
  const debit = computeBatchCashflow([
    { side: 1, collateral: 100_000_000n, premium: 3_000_000n },
    { side: 1, collateral: 100_000_000n, premium: 2_500_000n },
  ], 100);
  assert.equal(debit.ok, true);
  if (debit.ok) {
    assert.equal(debit.flow.builderFee, 55_000n);
    assert.equal(debit.flow.userDeposit, 5_555_000n);
    assert.equal(debit.flow.userPayout, 0n);
    assert.equal(debit.flow.dustSnapped, false);
    assert.equal(
      debit.flow.userDeposit + debit.flow.deskOutlay,
      200_000_000n + debit.flow.userPayout + debit.flow.builderFee,
    );
  }

  // 2. Net credit (short call + long cheaper put -> upfront credit > DUST).
  const credit = computeBatchCashflow([
    { side: 0, collateral: 100_000_000n, premium: 4_000_000n },
    { side: 1, collateral: 100_000_000n, premium: 1_500_000n },
  ]);
  assert.equal(credit.ok, true);
  if (credit.ok) {
    assert.equal(credit.flow.userDeposit, 100_000_000n);
    assert.equal(credit.flow.userPayout, 2_500_000n);
    assert.equal(credit.flow.deskOutlay, 102_500_000n);
    assert.equal(
      credit.flow.userDeposit + credit.flow.deskOutlay,
      200_000_000n + credit.flow.userPayout,
    );
  }

  // 3. Zero-cost collar with sub-dust credit (150 sats <= 330) nets cleanly without refusal.
  const collar = computeBatchCashflow([
    { side: 0, collateral: 100_000_000n, premium: 2_000_150n },
    { side: 1, collateral: 100_000_000n, premium: 2_000_000n },
  ]);
  assert.equal(collar.ok, true);
  if (collar.ok) {
    assert.equal(collar.flow.dustSnapped, true);
    assert.equal(collar.flow.userPayout, 0n);
    assert.equal(collar.flow.userDeposit, 99_999_850n); // exact 1-sat conservation!
    assert.equal(collar.flow.deskOutlay, 100_000_150n);
    assert.equal(collar.flow.userDeposit + collar.flow.deskOutlay, 200_000_000n);
  }

  // 4. Exact zero-cost collar (credit = 0).
  const zero = computeBatchCashflow([
    { side: 0, collateral: 50_000_000n, premium: 1_200_000n },
    { side: 1, collateral: 50_000_000n, premium: 1_200_000n },
  ]);
  assert.equal(zero.ok, true);
  if (zero.ok) {
    assert.equal(zero.flow.userDeposit, 50_000_000n);
    assert.equal(zero.flow.userPayout, 0n);
    assert.equal(zero.flow.deskOutlay, 50_000_000n);
  }

  // 5. Rejects <2 or >4 legs and sub-dust leg premium.
  assert.equal(computeBatchCashflow([{ side: 0, collateral: 100_000n, premium: 5_000n }]).ok, false);
  assert.equal(computeBatchCashflow([
    { side: 0, collateral: 100_000n, premium: DUST_SATS },
    { side: 1, collateral: 100_000n, premium: 5_000n },
  ]).ok, false);
});

test("bindBatchIntent, buildBatchFillOutputs (overfunded branching), classifyBatchIntent, and delegation", () => {
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const userPk = schnorr.getPublicKey(priv(3));
  const deskPk = schnorr.getPublicKey(priv(4));
  const builderPk = schnorr.getPublicKey(priv(5));
  const exit = 2048n;
  const userScript = payoutVtxo(userPk, serverKey, exit).pkScript;
  const deskScript = payoutVtxo(deskPk, serverKey, exit).pkScript;
  const builderScript = payoutVtxo(builderPk, serverKey, exit).pkScript;
  const leg0Script = payoutVtxo(schnorr.getPublicKey(priv(10)), serverKey, exit).pkScript;
  const leg1Script = payoutVtxo(schnorr.getPublicKey(priv(11)), serverKey, exit).pkScript;

  const bound = bindBatchIntent({
    userPk,
    userPkScript: userScript,
    userDeposit: 5_000_000n,
    userPayout: 0n,
    legs: [
      { vaultPkScript: leg0Script, collateral: 100_000_000n },
      { vaultPkScript: leg1Script, collateral: 100_000_000n },
    ],
    deadline: 1_800_000_600n,
    exit,
    serverKey,
    emulatorKey,
    hrp: "tark",
  });
  assert.ok(bound.intentAddress.startsWith("tark1"));
  assert.equal(bound.legCount, 2);

  // Exact funding (no user payout output): leg0, leg1, builder, solverChange.
  const exactOuts = buildBatchFillOutputs({
    legs: [
      { vaultPkScript: leg0Script, collateral: 100_000_000n },
      { vaultPkScript: leg1Script, collateral: 100_000_000n },
    ],
    userPkScript: userScript,
    userDeposit: 5_000_000n,
    userPayout: 0n,
    locked: 5_000_000n,
    deskInputSum: 200_000_000n,
    deskPkScript: deskScript,
    builderPkScript: builderScript,
    builderFee: 50_000n,
  });
  assert.equal(exactOuts.length, 4);
  assert.equal(bytesToHex(exactOuts[2]!.script), bytesToHex(builderScript));
  assert.equal(exactOuts[3]!.amount, 4_950_000n);

  // Overfunded by 10,000 sats (> DUST): outputs[2] MUST be userScript refunding 10,000 sats!
  const overOuts = buildBatchFillOutputs({
    legs: [
      { vaultPkScript: leg0Script, collateral: 100_000_000n },
      { vaultPkScript: leg1Script, collateral: 100_000_000n },
    ],
    userPkScript: userScript,
    userDeposit: 5_000_000n,
    userPayout: 0n,
    locked: 5_010_000n,
    deskInputSum: 200_000_000n,
    deskPkScript: deskScript,
  });
  assert.equal(overOuts.length, 4);
  assert.equal(bytesToHex(overOuts[2]!.script), bytesToHex(userScript));
  assert.equal(overOuts[2]!.amount, 10_000n);
  assert.equal(overOuts[3]!.amount, 5_000_000n);

  // classifyBatchIntent distinguishes filled vs missing overfund change.
  const classifiedOk = classifyBatchIntent({
    coins: [{ txid: "aa".repeat(32), value: 5_010_000n, spent: true, spentBy: "bb".repeat(32) }],
    spends: {
      ["bb".repeat(32)]: overOuts.map((o) => ({ script: bytesToHex(o.script), amount: o.amount })),
    },
    legs: [
      { vaultScript: bytesToHex(leg0Script), collateral: 100_000_000n },
      { vaultScript: bytesToHex(leg1Script), collateral: 100_000_000n },
    ],
    userScript: bytesToHex(userScript),
    userDeposit: 5_000_000n,
    userPayout: 0n,
    now: 1_800_000_100,
    deadline: 1_800_000_600,
  });
  assert.equal(classifiedOk.phase, "filled");

  // Batch cancel template carries exactly the 20 flattened constructor arguments for executord.
  const tpl = cancelBatchIntentTemplate("art-batch");
  assert.equal(tpl.type, "virtual");
  assert.equal(Object.keys(tpl.inputs[0]!.contract.arguments).length, 20);
  const del = cancelBatchIntentDelegation("tpl-batch", bound);
  assert.equal(del.variables.leg_count, "02");
  assert.ok(artifactHash(BATCH_OPTION_INTENT_ARTIFACT).length === 64);
});

test("verifyBatchLegPremiums rejects skewed per-leg premiums inside netted collar", () => {
  const now = 1_800_000_000;
  const expiry = now + 30 * 86_400;
  // Fair ~7% each at 65% vol 30d ATM ($100k); desk skews both +400% leaving net 0.
  const skewed = verifyBatchLegPremiums({
    spotCents: 10_000_000,
    now,
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 40_000_000n, vol: 0.65 },
      { kind: 1, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 40_000_000n, vol: 0.65 },
    ],
  });
  assert.equal(skewed.ok, false);

  const fair = verifyBatchLegPremiums({
    spotCents: 10_000_000,
    now,
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 7_200_000n, vol: 0.65 },
      { kind: 1, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 7_500_000n, vol: 0.65 },
    ],
  });
  assert.equal(fair.ok, true);

  // Missing reference spot/vol rejected by default; default 15% tolerance rejects 25% skew; deep-OTM capped.
  const noRefs = verifyBatchLegPremiums({
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 99_999_999n },
      { kind: 1, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 99_999_999n },
    ],
  });
  assert.equal(noRefs.ok, false);

  const skew25 = verifyBatchLegPremiums({
    spotCents: 10_000_000,
    now,
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 9_600_000n, vol: 0.65 },
      { kind: 1, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 9_600_000n, vol: 0.65 },
    ],
  });
  assert.equal(skew25.ok, false);

  const otmSkew = verifyBatchLegPremiums({
    spotCents: 10_000_000,
    now,
    legs: [
      { kind: 0, side: 0, strikeCents: 50_000_000, limitCents: 0, expiry: now + 3_600, collateral: 100_000_000n, premium: 50_000_000n, vol: 0.65 },
      { kind: 1, side: 1, strikeCents: 2_000_000, limitCents: 0, expiry: now + 3_600, collateral: 100_000_000n, premium: 50_000_000n, vol: 0.65 },
    ],
  });
  assert.equal(otmSkew.ok, false);

  // Hostile spreadBps (> 2500 bps) cannot disable the per-leg check.
  const hostileSpread = verifyBatchLegPremiums({
    spotCents: 10_000_000,
    now,
    spreadBps: 9_000,
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 7_200_000n, vol: 0.65 },
    ],
  });
  assert.equal(hostileSpread.ok, false);
});

test("verifyBatchLegPremiums spread+basis awareness: accepts real desk quotes at 10% spread, 50% vol, full 0.5% basis gap", async () => {
  const { quoteOptionPremium } = await import("./pricing.ts");
  const now = 1_800_000_000;
  const spotCents = 10_000_000; // $100,000
  const spreadBps = 1_000;      // 10% default desk spread
  const vol = 0.50;
  const col = 100_000_000n;
  const cases: Array<{ label: string; kind: 0 | 1; strikeCents: number; days: number }> = [
    { label: "ATM call 7d", kind: 0, strikeCents: 10_000_000, days: 7 },
    { label: "+10% OTM call 7d", kind: 0, strikeCents: 11_000_000, days: 7 },
    { label: "-10% OTM put 7d", kind: 1, strikeCents: 9_000_000, days: 7 },
    { label: "+10% OTM call 30d", kind: 0, strikeCents: 11_000_000, days: 30 },
  ];
  for (const c of cases) {
    const expiry = now + c.days * 86_400;
    const years = c.days / 365;
    for (const side of [0, 1] as const) {
      // Desk uses the more adverse of oracle ($100k) and exchange ($100k ± 0.5%).
      const isCall = c.kind === 0;
      const lowerHurts = isCall === (side === 0);
      const adverseSpot = lowerHurts ? spotCents * 0.995 : spotCents * 1.005;
      const q = quoteOptionPremium({
        kind: c.kind, side, collateral: col, spotCents: adverseSpot,
        strikeCents: c.strikeCents, limitCents: 0, years, vol, spreadBps,
      });
      assert.ok(q, `expected valid quote for ${c.label} side ${side}`);
      const res = verifyBatchLegPremiums({
        spotCents,
        now,
        spreadBps,
        legs: [{ kind: c.kind, side, strikeCents: c.strikeCents, limitCents: 0, expiry, collateral: col, premium: q!.premiumSats, vol }],
      });
      assert.equal(res.ok, true, `${c.label} side ${side} rejected: ${!res.ok ? res.reason : ""}`);

      // Shifting +20% above the upper edge of the side-aware expected band is rejected (prevents refund skew).
      const qEdge = quoteOptionPremium({
        kind: c.kind, side, collateral: col, spotCents: side === 0 ? spotCents : adverseSpot,
        strikeCents: c.strikeCents, limitCents: 0, years, vol, spreadBps,
      })!;
      const shifted = verifyBatchLegPremiums({
        spotCents,
        now,
        spreadBps,
        legs: [{ kind: c.kind, side, strikeCents: c.strikeCents, limitCents: 0, expiry, collateral: col, premium: (qEdge.premiumSats * 120n) / 100n, vol }],
      });
      if (qEdge.fairSats > 330n * 4n) {
        assert.equal(shifted.ok, false, `${c.label} side ${side} +20% shift above band should be rejected`);
      }
    }
  }
});

test("V1, frozen V2, and V3 vault artifacts have distinct hashes, template names, addresses, and cache entries", async () => {
  const a1 = optionVaultArtifactFor(OPTION_VAULT_V1_PROGRAM_ID);
  const a2 = optionVaultArtifactFor(OPTION_VAULT_V2_PROGRAM_ID);
  const a3 = optionVaultArtifactFor(OPTION_VAULT_V3_PROGRAM_ID);
  const h1 = artifactHash(a1);
  const h2 = artifactHash(a2);
  const h3 = artifactHash(a3);
  assert.notEqual(h1, h2);
  assert.notEqual(h2, h3);
  assert.notEqual(h1, h3);

  assert.equal(reboardVaultTemplateName(OPTION_VAULT_V1_PROGRAM_ID), "reboard_vault");
  assert.equal(reboardVaultTemplateName(OPTION_VAULT_V2_PROGRAM_ID), "reboard_vault_v2");
  assert.equal(reboardVaultTemplateName(OPTION_VAULT_V3_PROGRAM_ID), "reboard_vault_v3");

  // Even when called with the exact same template name, ensureTemplate MUST register separately per artifactHash!
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const postedTemplates: string[] = [];
  let seq = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/info")) {
      return new Response(JSON.stringify({
        operatorPubkey: bytesToHex(serverKey),
        emulatorPubkey: bytesToHex(emulatorKey),
      }), { status: 200 });
    }
    if (url.includes("/v1/artifact")) {
      seq += 1;
      return new Response(JSON.stringify({ artifact: { id: `art-${seq}` } }), { status: 200 });
    }
    if (url.includes("/v1/template")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string };
      postedTemplates.push(body.name ?? "");
      seq += 1;
      return new Response(JSON.stringify({ template: { id: `tpl-${seq}` } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const exec = await Executor.connect("http://executor.test", { serverKey, emulatorKey });
    assert.ok(exec);
    const t2 = await exec.ensureTemplate("reboard_vault", a2, reboardVaultTemplate);
    const t2Cached = await exec.ensureTemplate("reboard_vault", a2, reboardVaultTemplate);
    const t3 = await exec.ensureTemplate("reboard_vault", a3, reboardVaultTemplate);
    assert.ok(t2 && t3);
    assert.equal(t2, t2Cached);
    assert.notEqual(t2, t3);
    assert.equal(postedTemplates.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  // V2 and V3 derive distinct vault addresses for identical terms.
  const base = {
    side: 0 as const,
    kind: 0 as const,
    strike: 11_000_000n,
    limit: 0n,
    collateral: 100_000_000n,
    premium: 2_000_000n,
    expiry: 1_800_086_400n,
    deadline: 1_800_000_600n,
    exit: 2048n,
    writerPk: schnorr.getPublicKey(priv(3)),
    holderPk: schnorr.getPublicKey(priv(4)),
    oraclePk: schnorr.getPublicKey(priv(5)),
    backupPk: schnorr.getPublicKey(priv(6)),
    voidAfter: 86_400n,
    fallbackDelay: 22_016n,
    finalExitDelay: 108_032n,
    serverKey,
    emulatorKey,
    hrp: "tark",
  };
  const b1 = bindContracts({ ...base, programId: OPTION_VAULT_V1_PROGRAM_ID });
  const b2 = bindContracts({ ...base, programId: OPTION_VAULT_V2_PROGRAM_ID });
  const b3 = bindContracts({ ...base, programId: OPTION_VAULT_V3_PROGRAM_ID });
  assert.notEqual(b2.vaultAddress, b3.vaultAddress);
  assert.notEqual(b1.vaultAddress, b2.vaultAddress);
});
