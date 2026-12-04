import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Book, finishedQuote, hasOracle, openOutlay, outlay, pageQuotes, type QuoteRow } from "./book.ts";

function row(patch: Partial<QuoteRow> = {}): QuoteRow {
  return {
    rfqId: "aa".repeat(32),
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

test("outlay and openOutlay reserve premium on side 0 (Covered Call) and collateral on side 1 (Protect)", () => {
  assert.equal(outlay(row({ side: 0, collateral: "100000000", premium: "1500000" })), 1_500_000n);
  assert.equal(outlay(row({ side: 1, collateral: "50000000", premium: "3000000" })), 50_000_000n);
  assert.equal(openOutlay([
    row({ side: 0, collateral: "100000000", premium: "1500000" }),
    row({ rfqId: "bb".repeat(32), side: 1, collateral: "20000000", premium: "1000000" }),
    row({ rfqId: "cc".repeat(32), side: 0, collateral: "80000000", status: "filled" }),
    row({ rfqId: "dd".repeat(32), side: 1, collateral: "70000000", deadline: 100 }),
  ], 1_200), 21_500_000n);
});

test("pageQuotes returns the newest page and skips finished history", () => {
  const rows = [
    row({ rfqId: "aa".repeat(32), createdAt: 1, status: "expired" }),
    row({ rfqId: "bb".repeat(32), createdAt: 3, premium: "900000" }),
    row({ rfqId: "cc".repeat(32), createdAt: 2, premium: "800000" }),
  ];
  const page = pageQuotes(rows, { filter: "live", now: 1_200, offset: 0, limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.quotes[0]?.rfqId, "bb".repeat(32));
  const next = pageQuotes(rows, { filter: "live", now: 1_200, offset: 1, limit: 1 });
  assert.equal(next.quotes[0]?.rfqId, "cc".repeat(32));
  assert.equal(finishedQuote(rows[0]!, 1_200), true);
});

test("prune drops expired quotes and keeps an open one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-book-"));
  try {
    const book = await Book.open(dir);
    const caps = { perStrike: 500_000_000n, total: 500_000_000n };
    assert.equal(book.hold(row(), caps, 1_200), true);
    assert.equal(book.hold(row({ rfqId: "bb".repeat(32) }), caps, 1_200), true);
    book.mark("aa".repeat(32), "expired");
    const removed = book.prune(1_200);
    assert.equal(removed.length, 1);
    assert.equal(book.list().length, 1);
    assert.equal(book.get("bb".repeat(32))?.status, "open");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exposure counts open quotes and unexpired fills, and caps refuse overflow", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-book-"));
  try {
    const book = await Book.open(dir);
    const caps = { perStrike: 150_000_000n, total: 200_000_000n };
    assert.equal(book.hold(row({ collateral: "100000000" }), caps, 1_200), true);
    assert.equal(book.hold(row({ rfqId: "bb".repeat(32), collateral: "100000000" }), caps, 1_200), false);
    book.mark("aa".repeat(32), "filled", "cc".repeat(32));
    assert.equal(book.exposure(1_200).total, 100_000_000n);
    assert.equal(book.hold(row({ rfqId: "dd".repeat(32), strike: "12000000", collateral: "100000000" }), caps, 1_200), true);
    await book.save();
    const saved = await Book.open(dir);
    assert.equal(saved.list().length, 2);
    assert.equal(saved.get("aa".repeat(32))?.fillTxid, "cc".repeat(32));
    assert.equal(saved.exposure(1_600).total, 100_000_000n);
    assert.equal(saved.exposure(3_000).total, 0n);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hasOracle requires valid side, kind, and 64-hex oracle pubkey", () => {
  assert.equal(hasOracle(row()), true);
  assert.equal(hasOracle(row({ side: 1, kind: 2 })), true);
  assert.equal(hasOracle(row({ oraclePubkey: "" })), false);
  assert.equal(hasOracle(row({ kind: 9 as never })), false);
});

test("parallel saves all land in book.json and one rfqId stays one row", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-book-"));
  try {
    const book = await Book.open(dir);
    const caps = { perStrike: 10_000_000_000n, total: 10_000_000_000n };
    const saves: Promise<void>[] = [];
    for (let i = 0; i < 15; i += 1) {
      assert.equal(book.hold(row({ rfqId: i.toString(16).padStart(64, "0"), collateral: "1000000" }), caps, 1_200), true);
      saves.push(book.save());
    }
    await Promise.all(saves);
    const saved = await Book.open(dir);
    assert.equal(saved.list().length, 15);
    assert.equal(saved.hold(row({ rfqId: "0".repeat(64) }), caps, 1_200), false);
    // C1: an expired, filled, or pruned rfqId must never be accepted again (even across restart).
    saved.mark("0".repeat(64), "expired");
    assert.equal(saved.hold(row({ rfqId: "0".repeat(64), premium: "2000000" }), caps, 1_200), false);
    assert.equal(saved.hasUsed("0".repeat(64)), true);
    const pruned = saved.prune(1_200);
    assert.equal(pruned.length, 1);
    assert.equal(saved.hasUsed("0".repeat(64)), true);
    assert.equal(saved.hold(row({ rfqId: "0".repeat(64), premium: "2000000" }), caps, 1_200), false);
    await saved.save();
    const reopened = await Book.open(dir);
    assert.equal(reopened.hasUsed("0".repeat(64)), true);
    assert.equal(reopened.hold(row({ rfqId: "0".repeat(64), premium: "2000000" }), caps, 1_200), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
