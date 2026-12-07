import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";

import {
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  PAIR,
} from "../protocol/constants.ts";
import { directPayoutKey, payoutVtxo, type Terms } from "../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { batchFillAllowed, processBatchRfqRequest, type BatchHandlerContext } from "./batch-handler.ts";
import { Book, type QuoteRow } from "./book.ts";
import { fillBatchQuote } from "./fill-batch.ts";
import { AsyncMutex, RfqLimiter } from "./rate-limit.ts";

function priv(b: number): Uint8Array {
  const s = new Uint8Array(32);
  s[31] = b;
  return s;
}

async function makeCtx() {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-batch-"));
  const book = await Book.open(dir);
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const deskPkHex = bytesToHex(schnorr.getPublicKey(priv(3)));
  const oraclePkHex = bytesToHex(schnorr.getPublicKey(priv(4)));
  const backupPkHex = bytesToHex(schnorr.getPublicKey(priv(5)));
  const userPkHex = bytesToHex(schnorr.getPublicKey(priv(6)));
  const builderPkHex = bytesToHex(schnorr.getPublicKey(priv(7)));
  const exit = 2048n;
  const deskScriptHex = bytesToHex(payoutVtxo(hexToBytes(deskPkHex), serverKey, exit).pkScript);
  const userScriptHex = bytesToHex(payoutVtxo(hexToBytes(userPkHex), serverKey, exit).pkScript);
  const builderScriptHex = bytesToHex(payoutVtxo(hexToBytes(builderPkHex), serverKey, exit).pkScript);

  const now = 1_800_000_000;
  const expiry = Math.ceil((now + 30 * 86_400) / 3600) * 3600;
  const limiter = new RfqLimiter({ maxPerClient: 20, maxGlobal: 100 });
  const termsFor = (row: QuoteRow): Terms => ({
    side: row.side,
    kind: row.kind,
    strike: BigInt(row.strike),
    limit: BigInt(row.limit),
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
    expiry: BigInt(row.expiry),
    deadline: BigInt(row.deadline),
    exit: BigInt(row.exit),
    writerPk: hexToBytes(row.writerPubkey),
    payoutKey: directPayoutKey(row.writerPubkey, row.writerPkScript),
    holderPk: hexToBytes(row.holderPubkey),
    holderPayoutKey: directPayoutKey(row.holderPubkey, row.holderPkScript),
    oraclePk: hexToBytes(row.oraclePubkey),
    backupPk: hexToBytes(row.backupPubkey),
    voidAfter: BigInt(row.voidAfter),
    fallbackDelay: BigInt(row.fallbackDelay),
    finalExitDelay: BigInt(row.finalExitDelay),
    programId: row.programId ?? OPTION_VAULT_V2_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp: "tark",
  });

  const ctx: BatchHandlerContext = {
    now: () => now,
    book,
    holdMutex: new AsyncMutex(),
    caps: { perStrike: 500_000_000n, total: 1_000_000_000n },
    quoteLimits: {
      qMax: 1_000_000_000n,
      collateralMin: 50_000n,
      collateralMax: 500_000_000n,
      minTenorS: 300,
      maxTenorS: 180 * 86_400,
      allowedKinds: [0, 1, 2, 3, 4, 5],
      allowedSides: [0, 1],
      maxBuilderFeeBps: 500,
    },
    qMax: 1_000_000_000n,
    spreadBps: 500,
    maxBuilderFeeBps: 500,
    volOverride: 0.65,
    deskPkHex,
    deskScriptHex,
    serverKey,
    emulatorKey,
    backupPubkeyHex: backupPkHex,
    exitDelay: Number(exit),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    deskVaultPrograms: [OPTION_VAULT_V2_PROGRAM_ID, OPTION_VAULT_V3_PROGRAM_ID],
    deskIntentPrograms: [OPTION_INTENT_V1_PROGRAM_ID, BATCH_OPTION_INTENT_V1_PROGRAM_ID],
    isDraining: () => false,
    limiterFor: () => limiter,
    getOracle: () => ({ pubkey: oraclePkHex, keyMismatch: false, spot: { cents: 10_000_000n, time: now - 5 } }),
    refreshOracleStatus: async () => {},
    fetchSpot: async () => ({ cents: 10_000_000n, sources: ["mock"] }),
    fetchSurface: async () => [],
    eligibleFloat: () => 500_000_000n,
    refreshFloat: async () => {},
    termsFor,
    track: async () => {},
    hrp: "tark",
    trackBatch: async () => {},
  };

  return {
    book,
    ctx,
    expiry,
    now,
    userPkHex,
    userScriptHex,
    builderScriptHex,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("processBatchRfqRequest quotes 4-leg iron condor with V3 kind 5 negotiation (H1) and builder fee", async () => {
  const h = await makeCtx();
  try {
    const req: import("../protocol/messages.ts").BatchRfqRequest = {
      v: 1,
      type: "batch_rfq_request",
      batch_id: "aa".repeat(32),
      pair: PAIR,
      user_pubkey: h.userPkHex,
      user_pk_script: h.userScriptHex,
      supported_vault_programs: [OPTION_VAULT_V3_PROGRAM_ID, OPTION_VAULT_V2_PROGRAM_ID],
      builder: { fee_bps: 50, pk_script: h.builderScriptHex },
      legs: [
        { rfq_id: "01".repeat(32), side: 0 as const, kind: 0 as const, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
        { rfq_id: "02".repeat(32), side: 1 as const, kind: 5 as const, strike: 11_500_000, limit: 13_500_000, expiry: h.expiry, amount: "20000000" },
        { rfq_id: "03".repeat(32), side: 0 as const, kind: 1 as const, strike: 8_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
        { rfq_id: "04".repeat(32), side: 1 as const, kind: 4 as const, strike: 8_500_000, limit: 7_000_000, expiry: h.expiry, amount: "20000000" },
      ],
    };
    const res = await processBatchRfqRequest(h.ctx, req, "ip:1.2.3.4", "http");
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quote.legs.length, 4);
    assert.equal(res.quote.legs[1]!.vault_program_id, OPTION_VAULT_V3_PROGRAM_ID);
    assert.ok(res.quote.batch_intent_address.startsWith("tark1"));
    assert.ok(res.quote.builder && BigInt(res.quote.builder.fee_sats) > 330n);
    // Unfunded batch MUST NOT consume hard exposure caps (`B1`).
    assert.equal(h.book.exposure(h.now).total, 0n);

    // Replay returns identical quote.
    const rep = await processBatchRfqRequest(h.ctx, req, "ip:1.2.3.4", "http");
    assert.equal(rep.ok, true);
    if (rep.ok) assert.equal(rep.replayed, true);

    // Duplicate identical legs rejected.
    const dup = await processBatchRfqRequest(h.ctx, {
      ...req,
      batch_id: "bb".repeat(32),
      legs: [
        { rfq_id: "11".repeat(32), side: 0 as const, kind: 0 as const, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
        { rfq_id: "12".repeat(32), side: 0 as const, kind: 0 as const, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
      ],
    }, "ip:1.2.3.5", "http");
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.reason, "duplicate leg");

    // Legacy caller omitting V3 cannot request kind 5 (`H1`).
    const legacyFail = await processBatchRfqRequest(h.ctx, {
      v: 1,
      type: "batch_rfq_request",
      batch_id: "cc".repeat(32),
      pair: PAIR,
      user_pubkey: h.userPkHex,
      user_pk_script: h.userScriptHex,
      legs: [
        { rfq_id: "21".repeat(32), side: 0, kind: 0, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "10000000" },
        { rfq_id: "22".repeat(32), side: 1, kind: 5, strike: 11_500_000, limit: 13_500_000, expiry: h.expiry, amount: "10000000" },
      ],
    }, "ip:1.2.3.6", "http");
    assert.equal(legacyFail.ok, false);
    if (!legacyFail.ok) assert.equal(legacyFail.reason, "unsupported program");

    // H-E: tightened batch FILL_WINDOW_S = 120s.
    assert.ok(res.quote.deadline <= h.now + 120);

    // M-NEW-3: oracle pubkey is refused as user_pubkey in batch requests.
    const oracleAsUser = await processBatchRfqRequest(h.ctx, {
      v: 1,
      type: "batch_rfq_request",
      batch_id: "dd".repeat(32),
      pair: PAIR,
      user_pubkey: h.ctx.getOracle().pubkey!,
      user_pk_script: h.userScriptHex,
      legs: [
        { rfq_id: "31".repeat(32), side: 0, kind: 0, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "10000000" },
        { rfq_id: "32".repeat(32), side: 1, kind: 1, strike: 8_500_000, limit: 0, expiry: h.expiry, amount: "10000000" },
      ],
    }, "ip:1.2.3.7", "http");
    assert.equal(oracleAsUser.ok, false);
    if (!oracleAsUser.ok) assert.equal(oracleAsUser.reason, "invalid user key");

    // H-A / H-NEW-4: eligibleFloat checks minCoinExpiry(maxLegExpiry, now) (3600s runway on calendar spread).
    const calUserPk = schnorr.getPublicKey(priv(9));
    const calUserScript = bytesToHex(payoutVtxo(calUserPk, h.ctx.serverKey, BigInt(h.ctx.exitDelay)).pkScript);
    let seenMinExpiry = 0;
    const calCtx: BatchHandlerContext = {
      ...h.ctx,
      eligibleFloat: (minExp) => { seenMinExpiry = minExp; return 500_000_000n; },
    };
    const shortExp = h.now + 600;
    const calRes = await processBatchRfqRequest(calCtx, {
      v: 1,
      type: "batch_rfq_request",
      batch_id: "de".repeat(32),
      pair: PAIR,
      user_pubkey: bytesToHex(calUserPk),
      user_pk_script: calUserScript,
      legs: [
        { rfq_id: "41".repeat(32), side: 0, kind: 0, strike: 10_000_000, limit: 0, expiry: shortExp, amount: "10000000" },
        { rfq_id: "42".repeat(32), side: 1, kind: 0, strike: 10_000_000, limit: 0, expiry: h.expiry, amount: "10000000" },
      ],
    }, "ip:1.2.3.8", "http");
    assert.equal(calRes.ok, true);
    assert.equal(seenMinExpiry, h.now + 3_600);
  } finally {
    await h.cleanup();
  }
});

test("batchFillAllowed enforces net-portfolio positive edge across interior basis grid (M1)", () => {
  const now = 1_800_000_000;
  const expiry = now + 7 * 86_400;
  // Two opposing ATM legs where desk received generous net edge -> allowed.
  const ok = batchFillAllowed({
    now,
    oracleCents: 9_980_000n,
    exchangeCents: 10_020_000n,
    legs: [
      { kind: 0, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 2_500_000n, vol: 0.60 },
      { kind: 1, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 4_000_000n, vol: 0.60 },
    ],
  });
  assert.equal(ok, true);

  // Spot rallies hard into call strike when desk sold call & bought put -> declined.
  const bad = batchFillAllowed({
    now,
    oracleCents: 12_000_000n,
    exchangeCents: 12_050_000n,
    legs: [
      { kind: 0, side: 1, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 3_500_000n, vol: 0.60 },
      { kind: 1, side: 0, strikeCents: 10_000_000, limitCents: 0, expiry, collateral: 100_000_000n, premium: 3_200_000n, vol: 0.60 },
    ],
  });
  assert.equal(bad, false);
});

test("H-A/H-NEW-4: fillBatchQuote declines user funding coin that fails 3600s reboard runway", async () => {
  const h = await makeCtx();
  try {
    const res = await processBatchRfqRequest(h.ctx, {
      v: 1,
      type: "batch_rfq_request",
      batch_id: "ef".repeat(32),
      pair: PAIR,
      user_pubkey: h.userPkHex,
      user_pk_script: h.userScriptHex,
      legs: [
        { rfq_id: "51".repeat(32), side: 0, kind: 0, strike: 11_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
        { rfq_id: "52".repeat(32), side: 1, kind: 1, strike: 8_500_000, limit: 0, expiry: h.expiry, amount: "20000000" },
      ],
    }, "ip:1.2.3.9", "http");
    assert.equal(res.ok, true);
    if (!res.ok) return;

    const mockClient = {
      serverKey: h.ctx.serverKey,
      emulatorKey: h.ctx.emulatorKey,
      emulator: {},
      indexer: {
        getVtxos: async () => ({
          vtxos: [{
            txid: "ab".repeat(32),
            vout: 0,
            value: Number(res.batch.userDeposit),
            isSpent: false,
            expiresAt: h.now + 90, // expires in 90s << 3600s runway
          }],
        }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
    };
    const outcome = await fillBatchQuote({
      client: mockClient as never,
      termsFor: h.ctx.termsFor,
      deskScript: payoutVtxo(hexToBytes(h.ctx.deskPkHex), h.ctx.serverKey, BigInt(h.ctx.exitDelay)),
      batch: res.batch,
      legs: res.legs,
      now: h.now,
      hrp: "tark",
      float: [{ txid: "cd".repeat(32), vout: 0, value: 500_000_000, expiresAt: new Date((h.now + 86_400) * 1000) }],
    });
    assert.deepEqual(outcome, { result: "declined", reason: "coin_expiry" });
  } finally {
    await h.cleanup();
  }
});
