import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Book, openOutlay, type QuoteRow } from "./book.ts";
import { AsyncMutex, openQuoteCapRefusal, reserveQuote, RfqLimiter } from "./rate-limit.ts";

function makeRow(id: number, patch: Partial<QuoteRow> = {}): QuoteRow {
  return {
    rfqId: id.toString(16).padStart(64, "0"),
    side: 0,
    kind: 0,
    collateral: "100000000",
    premium: "1500000",
    strike: "11500000",
    limit: "0",
    expiry: 2_000,
    deadline: 1_500,
    validUntil: 1_060,
    exit: 2048,
    writerPubkey: "11".repeat(32),
    writerPkScript: "5120" + "22".repeat(32),
    holderPubkey: "33".repeat(32),
    holderPkScript: "5120" + "44".repeat(32),
    oraclePubkey: "55".repeat(32),
    backupPubkey: "66".repeat(32),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    intentAddress: "tark1intent",
    vaultAddress: "tark1vault",
    status: "open",
    createdAt: 1_000,
    clientPubkey: "99".repeat(32),
    ...patch,
  };
}

test("RfqLimiter enforces per-client and global sliding windows and bounds tracked keys", () => {
  const limiter = new RfqLimiter({ windowMs: 1_000, maxPerClient: 2, maxGlobal: 3, maxTrackedKeys: 2 });
  assert.equal(limiter.allow("alice", 100), true);
  assert.equal(limiter.allow("alice", 200), true);
  assert.equal(limiter.allow("alice", 300), false);
  assert.equal(limiter.allow("bob", 350), true);
  assert.equal(limiter.allow("carol", 400), false);
  assert.equal(limiter.allow("carol", 1_150), true);
  assert.equal(limiter.allow("alice", 2_500), true);
});

test("openQuoteCapRefusal caps live unpaid quotes per client and globally", () => {
  const now = 1_700_000_000;
  const rows = [
    { status: "open" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now - 1, clientPubkey: "alice" },
    { status: "filled" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now + 30, clientPubkey: "bob" },
  ];
  assert.equal(openQuoteCapRefusal(rows, "alice", now, { perClient: 3, global: 4 }), "");
  assert.equal(openQuoteCapRefusal(rows, "alice", now, { perClient: 2, global: 4 }), "too many open quotes");
  assert.equal(openQuoteCapRefusal(rows, "carol", now, { perClient: 3, global: 3 }), "desk busy");
  assert.equal(openQuoteCapRefusal(rows, "carol", now, { perClient: 3, global: 4 }), "");
});

test("reserveQuote serializes concurrent bursts and reserves exact outlay (premium on side 0)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-mutex-"));
  try {
    const book = await Book.open(dir);
    const mutex = new AsyncMutex();
    const caps = { perStrike: 5_000_000_000n, total: 5_000_000_000n };
    let floatBalance = 3_500_000n; // enough for exactly 2 side-0 Covered Calls at 1.5M premium each

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => reserveQuote({
        mutex,
        book,
        row: makeRow(i + 1, {
          clientPubkey: `client-${i}`,
          writerPkScript: "5120" + (i + 1).toString(16).padStart(64, "0"),
          side: 0,
          collateral: "100000000",
          premium: "1500000",
        }),
        from: `client-${i}`,
        now: () => 1_200,
        caps,
        draining: () => false,
        eligibleFloat: () => floatBalance,
        refreshFloat: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        },
      })),
    );
    const accepted = results.filter((res) => res.ok);
    const short = results.filter((res) => !res.ok && res.reason === "float short");
    assert.equal(accepted.length, 2);
    assert.equal(short.length, 8);
    assert.equal(openOutlay(book.list(), 1_200), 3_000_000n);
    assert.ok(openOutlay(book.list(), 1_200) <= floatBalance);

    floatBalance = 100_000_000n;
    const sameClient = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reserveQuote({
        mutex,
        book,
        row: makeRow(100 + i, {
          clientPubkey: "alice",
          writerPkScript: "5120" + "aa".repeat(32),
          side: 0,
          collateral: "100000000",
          premium: "1500000",
        }),
        from: "alice",
        now: () => 1_200,
        caps,
        draining: () => false,
        eligibleFloat: () => floatBalance,
        refreshFloat: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        },
        limits: { perClient: 3, global: 50 },
      })),
    );
    assert.equal(sameClient.filter((res) => res.ok).length, 3);
    assert.equal(sameClient.filter((res) => !res.ok && res.reason === "too many open quotes").length, 3);

    // L1: third-party reuse of a live or expired rfq_id returns uniform "rfq_id used" (never "exposure").
    const reusedLive = await reserveQuote({
      mutex,
      book,
      row: makeRow(100, { clientPubkey: "mallory", side: 0, writerPkScript: "5120" + "77".repeat(32) }),
      from: "mallory",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
    });
    assert.deepEqual(reusedLive, { ok: false, reason: "rfq_id used" });

    book.mark(makeRow(100).rfqId, "expired");
    const reusedExpired = await reserveQuote({
      mutex,
      book,
      row: makeRow(100, { clientPubkey: "mallory", side: 0, writerPkScript: "5120" + "77".repeat(32) }),
      from: "mallory",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
    });
    assert.deepEqual(reusedExpired, { ok: false, reason: "rfq_id used" });

    // M2: rotating fresh Nostr keys targeting the same payout script cannot bypass per-client open cap.
    const sharedScript = "5120" + "88".repeat(32);
    const sybilRows = [
      { status: "open" as const, deadline: 1_500, clientPubkey: "k1", side: 1 as const, holderPkScript: sharedScript },
      { status: "open" as const, deadline: 1_500, clientPubkey: "k2", side: 1 as const, holderPkScript: sharedScript },
      { status: "open" as const, deadline: 1_500, clientPubkey: "k3", side: 1 as const, holderPkScript: sharedScript },
    ];
    assert.equal(openQuoteCapRefusal(sybilRows, "k4", 1_200, { userPkScript: sharedScript }), "too many open quotes");
    assert.equal(openQuoteCapRefusal(sybilRows, "k4", 1_200, { userPkScript: "5120" + "99".repeat(32) }), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
