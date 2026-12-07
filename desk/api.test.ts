import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { getPublicKey } from "nostr-tools/pure";

import {
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  PAIR,
} from "../protocol/constants.ts";
import { directPayoutKey, payoutVtxo, type Terms } from "../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { createDeskApiHandler, type VaultCoinView } from "./api.ts";
import { Book, type QuoteRow } from "./book.ts";
import { AsyncMutex, RfqLimiter } from "./rate-limit.ts";
import { processRfqRequest, type RfqHandlerContext } from "./rfq-handler.ts";

function pkHex(seed: number): string {
  const sk = new Uint8Array(32).fill(seed);
  return getPublicKey(sk);
}

async function makeHarness() {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-api-"));
  const book = await Book.open(dir);
  const serverKeyHex = pkHex(1);
  const emulatorKeyHex = pkHex(2);
  const deskPkHex = pkHex(3);
  const oraclePkHex = pkHex(4);
  const backupPkHex = pkHex(5);
  const userPkHex = pkHex(6);
  const builderPkHex = pkHex(7);

  const serverKey = hexToBytes(serverKeyHex);
  const emulatorKey = hexToBytes("02" + emulatorKeyHex);
  const exit = 2048n;
  const deskScriptHex = bytesToHex(payoutVtxo(hexToBytes(deskPkHex), serverKey, exit).pkScript);
  const userScriptHex = bytesToHex(payoutVtxo(hexToBytes(userPkHex), serverKey, exit).pkScript);
  const builderScriptHex = bytesToHex(payoutVtxo(hexToBytes(builderPkHex), serverKey, exit).pkScript);

  let nowMs = 1_800_000_000_000;
  let chainCalls = 0;
  let reboardCalls = 0;
  let settleCalls = 0;
  let refundCalls = 0;
  let mockVaultCoin: VaultCoinView | null = null;

  const holdMutex = new AsyncMutex();
  const nostrLimiter = new RfqLimiter({ maxPerClient: 100, maxGlobal: 100 });
  const httpLimiter = new RfqLimiter({ maxPerClient: 100, maxGlobal: 100 });

  const termsFor = (row: QuoteRow): Terms => {
    const premium = BigInt(row.premium);
    const fee = row.builderFee ? BigInt(row.builderFee) : 0n;
    const intentPremium = fee > 0n ? (row.side === 0 ? premium - fee : premium + fee) : undefined;
    return {
      side: row.side,
      kind: row.kind,
      strike: BigInt(row.strike),
      limit: BigInt(row.limit),
      collateral: BigInt(row.collateral),
      premium,
      ...(intentPremium !== undefined ? { intentPremium } : {}),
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
    };
  };

  const rfqCtx = (): RfqHandlerContext => ({
    now: () => Math.floor(nowMs / 1000),
    book,
    holdMutex,
    caps: { perStrike: 500_000_000n, total: 1_000_000_000n },
    quoteLimits: {
      qMax: 2_000_000_000n,
      collateralMin: 50_000n,
      collateralMax: 500_000_000n,
      minTenorS: 300,
      maxTenorS: 180 * 86_400,
      allowedKinds: [0, 1, 2, 3, 4],
      allowedSides: [0, 1],
      maxBuilderFeeBps: 500,
    },
    qMax: 2_000_000_000n,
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
    deskVaultPrograms: [OPTION_VAULT_V2_PROGRAM_ID],
    deskIntentPrograms: [OPTION_INTENT_V1_PROGRAM_ID],
    isDraining: () => false,
    limiterFor: (t) => (t === "http" ? httpLimiter : nostrLimiter),
    getOracle: () => ({
      pubkey: oraclePkHex,
      keyMismatch: false,
      spot: { cents: 10_000_000n, time: Math.floor(nowMs / 1000) - 5 },
    }),
    refreshOracleStatus: async () => {},
    fetchSpot: async () => ({ cents: 10_000_000n, sources: ["mock"] }),
    fetchSurface: async () => [],
    eligibleFloat: () => 500_000_000n,
    refreshFloat: async () => {},
    termsFor,
    track: async () => {},
  });

  const handle = createDeskApiHandler({
    nowMs: () => nowMs,
    renewalWindowS: 86_400,
    getInfo: () => ({
      network: "mutinynet",
      hrp: "tark",
      deskPubkey: deskPkHex,
      oraclePubkey: oraclePkHex,
      backupPubkey: backupPkHex,
      serverKey: serverKeyHex,
      emulatorKey: emulatorKeyHex,
      executorUrl: "https://executor.example",
      arkUrl: "https://ark.example",
      relays: ["wss://nostr.arkade.sh"],
      allowedKinds: [0, 1, 2, 3, 4],
      allowedSides: [0, 1],
      limits: {
        collateralMin: "50000",
        collateralMax: "500000000",
        qMax: "2000000000",
        minTenorS: 300,
        maxTenorS: 180 * 86_400,
      },
      spreadBps: 500,
      closeSpreadBps: 500,
      maxBuilderFeeBps: 500,
      supportedPrograms: {
        vault: [OPTION_VAULT_V2_PROGRAM_ID],
        intent: [OPTION_INTENT_V1_PROGRAM_ID],
      },
      renewalWindowS: 86_400,
      draining: false,
      oracleStale: false,
      spotCents: "10000000",
    }),
    getChainInputs: async () => {
      chainCalls += 1;
      return {
        ok: true,
        spotCents: 10_000_000,
        points: [],
        spreadBps: 500,
        volOverride: 0.65,
        minTenorS: 300,
        maxTenorS: 180 * 86_400,
      };
    },
    fetchOraclePrices: async (q) => ({ status: 200, body: { query: q.toString(), prices: [] } }),
    fetchOracleFixing: async (expiry) => ({ status: 200, body: { expiry: Number(expiry), cents: "10000000" } }),
    rfqCtx,
    getVaultCoin: async () => mockVaultCoin,
    reboardPosition: async () => {
      reboardCalls += 1;
      return { status: 200, body: { result: "reboarded", commitmentTxid: "cc".repeat(32), intentId: "id-1" } };
    },
    settlePosition: async () => {
      settleCalls += 1;
      return { status: 200, body: { result: "settled", txid: "dd".repeat(32) } };
    },
    refundPosition: async () => {
      refundCalls += 1;
      return { status: 200, body: { result: "refunded", txid: "ee".repeat(32), holder: "1000", writer: "99000" } };
    },
  });

  const call = (
    method: string,
    rawPath: string,
    opts: { body?: unknown; callerKey?: string; isAdmin?: boolean } = {},
  ) => {
    const u = new URL(rawPath, "http://127.0.0.1");
    return handle({
      method,
      pathname: u.pathname,
      searchParams: u.searchParams,
      callerKey: opts.callerKey ?? "ip:203.0.113.10",
      isAdmin: opts.isAdmin,
      readBody: async () => opts.body,
    });
  };

  return {
    book,
    call,
    rfqCtx,
    userPkHex,
    userScriptHex,
    builderScriptHex,
    advanceMs: (delta: number) => { nowMs += delta; },
    getNowS: () => Math.floor(nowMs / 1000),
    getCounts: () => ({ chainCalls, reboardCalls, settleCalls, refundCalls }),
    setVaultCoin: (c: VaultCoinView | null) => { mockVaultCoin = c; },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function rfqPayload(rfqId: string, userPkHex: string, userScriptHex: string, expiry: number, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    type: "rfq_request",
    rfq_id: rfqId,
    pair: PAIR,
    amount_side: "from",
    amount: "100000000",
    profile: {
      side: 0,
      kind: 0,
      strike: 11_000_000,
      limit: 0,
      expiry,
      user_pubkey: userPkHex,
      user_pk_script: userScriptHex,
    },
    ...extra,
  };
}

test("GET /v1/info omits balance and advertises supported programs", async () => {
  const h = await makeHarness();
  try {
    const res = await h.call("GET", "/v1/info");
    assert.equal(res?.status, 200);
    const body = res?.body as Record<string, unknown>;
    assert.equal("balance" in body, false);
    assert.equal(body.maxBuilderFeeBps, 500);
    assert.deepEqual(body.supportedPrograms, {
      vault: [OPTION_VAULT_V2_PROGRAM_ID],
      intent: [OPTION_INTENT_V1_PROGRAM_ID],
    });
  } finally {
    await h.cleanup();
  }
});

test("GET /v1/chain caches 5s and rejects collateral/spread query parameters", async () => {
  const h = await makeHarness();
  try {
    const bad1 = await h.call("GET", "/v1/chain?collateral=50000000");
    assert.equal(bad1?.status, 400);
    const bad2 = await h.call("GET", "/v1/chain?spread=250");
    assert.equal(bad2?.status, 400);

    const first = await h.call("GET", "/v1/chain");
    assert.equal(first?.status, 200);
    assert.equal(first?.headers?.["cache-control"], "public, max-age=5");
    const second = await h.call("GET", "/v1/chain");
    assert.equal(second?.status, 200);
    assert.equal(h.getCounts().chainCalls, 1);

    // Arbitrary `?expiry=` values slice the single cached snapshot and never trigger extra chain rebuilds.
    const listedExpiry = (first?.body as { expiries: Array<{ expiry: number }> }).expiries[0]?.expiry;
    assert.ok(listedExpiry);
    const sliced = await h.call("GET", `/v1/chain?expiry=${listedExpiry}`);
    assert.equal(sliced?.status, 200);
    assert.equal((sliced?.body as { expiries: unknown[] }).expiries.length, 1);
    for (let i = 1; i <= 5; i += 1) {
      const unknown = await h.call("GET", `/v1/chain?expiry=${listedExpiry + i * 300}`);
      assert.equal(unknown?.status, 400);
    }
    assert.equal(h.getCounts().chainCalls, 1);

    h.advanceMs(5_001);
    const third = await h.call("GET", "/v1/chain");
    assert.equal(third?.status, 200);
    assert.equal(h.getCounts().chainCalls, 2);
  } finally {
    await h.cleanup();
  }
});

test("POST /v1/rfq quotes, applies builder fee, replays for same caller, rejects reuse, and keeps Nostr unblocked (B1)", async () => {
  const h = await makeHarness();
  try {
    const expiry = Math.ceil((h.getNowS() + 14 * 86_400) / 3600) * 3600;
    const id1 = "a1".repeat(32);
    const body = rfqPayload(id1, h.userPkHex, h.userScriptHex, expiry, {
      builder: { fee_bps: 100, pk_script: h.builderScriptHex },
    });

    const q1 = await h.call("POST", "/v1/rfq", { body, callerKey: "ip:198.51.100.1" });
    assert.equal(q1?.status, 200);
    const quote = q1?.body as {
      type: string;
      to_amount: string;
      vault_premium?: string;
      builder?: { fee_bps: number; fee_sats: string; pk_script: string };
    };
    assert.equal(quote.type, "rfq_quote");
    assert.ok(quote.vault_premium);
    assert.ok(quote.builder);
    assert.equal(quote.builder.fee_bps, 100);
    assert.equal(BigInt(quote.to_amount) + BigInt(quote.builder.fee_sats), BigInt(quote.vault_premium));

    // Idempotent replay for same caller.
    const replay = await h.call("POST", "/v1/rfq", { body, callerKey: "ip:198.51.100.1" });
    assert.equal(replay?.status, 200);

    // Different caller reusing rfq_id gets 409.
    const hijack = await h.call("POST", "/v1/rfq", { body, callerKey: "ip:198.51.100.2" });
    assert.equal(hijack?.status, 409);

    // GET /v1/rfq/:rfqId reports open status + builder fee.
    const st = await h.call("GET", `/v1/rfq/${id1}`);
    assert.equal(st?.status, 200);
    assert.equal((st?.body as { status: string }).status, "open");

    // B1: 15 unfunded max-size HTTP quotes across distinct callers do NOT exhaust caps or block Nostr.
    for (let i = 0; i < 15; i += 1) {
      const hex = i.toString(16).padStart(2, "0");
      const rid = `${hex}${"b2".repeat(31)}`;
      const burstUser = pkHex(20 + i);
      const res = await h.call("POST", "/v1/rfq", {
        callerKey: `ip:10.0.0.${i + 1}`,
        body: {
          ...rfqPayload(rid, burstUser, "5120" + burstUser, expiry),
          amount: "500000000",
        },
      });
      assert.equal(res?.status, 200);
    }
    const nostrRes = await processRfqRequest(
      h.rfqCtx(),
      rfqPayload("ff".repeat(32), h.userPkHex, h.userScriptHex, expiry) as never,
      h.userPkHex,
      "nostr",
    );
    assert.equal(nostrRes.ok, true);
  } finally {
    await h.cleanup();
  }
});

test("GET /v1/positions requires filter unless admin, and reboard enforces renewal window (M4) + cooldowns", async () => {
  const h = await makeHarness();
  try {
    const expiry = Math.ceil((h.getNowS() + 14 * 86_400) / 3600) * 3600;
    const id = "c3".repeat(32);
    const q = await h.call("POST", "/v1/rfq", {
      body: rfqPayload(id, h.userPkHex, h.userScriptHex, expiry),
    });
    assert.equal(q?.status, 200);
    h.book.mark(id, "filled", "12".repeat(32));

    const unfiltered = await h.call("GET", "/v1/positions");
    assert.equal(unfiltered?.status, 400);

    const adminList = await h.call("GET", "/v1/positions", { isAdmin: true });
    assert.equal(adminList?.status, 200);
    assert.equal((adminList?.body as { positions: unknown[] }).positions.length, 1);

    // Outside renewal window (5 days left > 24h window) -> 409 M4 guard.
    h.setVaultCoin({
      txid: "12".repeat(32),
      vout: 0,
      value: "100000000",
      expiresAt: h.getNowS() + 5 * 86_400,
      inRenewalWindow: false,
    });
    const earlyReboard = await h.call("POST", `/v1/positions/${id}/reboard`);
    assert.equal(earlyReboard?.status, 409);
    assert.equal((earlyReboard?.body as { error: string }).error, "outside_renewal_window");
    assert.equal(h.getCounts().reboardCalls, 0);

    // Filtered by user pubkey returns live vault coin.
    const byPk = await h.call("GET", `/v1/positions?pubkey=${h.userPkHex}`);
    assert.equal(byPk?.status, 200);
    const positions = (byPk?.body as { positions: Array<{ rfq_id: string; vault_coin: VaultCoinView | null }> }).positions;
    assert.equal(positions.length, 1);
    assert.equal(positions[0]?.rfq_id, id);
    assert.equal(positions[0]?.vault_coin?.inRenewalWindow, false);

    // Inside renewal window (12h left <= 24h) -> 200, second call -> 429 cooldown.
    h.setVaultCoin({
      txid: "12".repeat(32),
      vout: 0,
      value: "100000000",
      expiresAt: h.getNowS() + 12 * 3600,
      inRenewalWindow: true,
    });
    const okReboard = await h.call("POST", `/v1/positions/${id}/reboard`);
    assert.equal(okReboard?.status, 200);
    assert.equal(h.getCounts().reboardCalls, 1);
    const dupReboard = await h.call("POST", `/v1/positions/${id}/reboard`);
    assert.equal(dupReboard?.status, 429);

    // Settle and refund cooldowns (15s).
    assert.equal((await h.call("POST", `/v1/positions/${id}/settle`))?.status, 200);
    assert.equal((await h.call("POST", `/v1/positions/${id}/settle`))?.status, 429);
    assert.equal((await h.call("POST", `/v1/positions/${id}/refund`))?.status, 200);
    assert.equal((await h.call("POST", `/v1/positions/${id}/refund`))?.status, 429);
  } finally {
    await h.cleanup();
  }
});

test("oracle pass-through validates query params", async () => {
  const h = await makeHarness();
  try {
    assert.equal((await h.call("GET", "/v1/oracle/fixing"))?.status, 400);
    assert.equal((await h.call("GET", "/v1/oracle/fixing?expiry=abc"))?.status, 400);
    assert.equal((await h.call("GET", "/v1/oracle/fixing?expiry=1800003600"))?.status, 200);
    assert.equal((await h.call("GET", "/v1/oracle/prices?limit=bad"))?.status, 400);
    assert.equal((await h.call("GET", "/v1/oracle/prices?limit=50"))?.status, 200);
    // Reject absurd far-future /v1/chain expiry filter before hitting cache.
    assert.equal((await h.call("GET", "/v1/chain?expiry=999999999999"))?.status, 400);
  } finally {
    await h.cleanup();
  }
});
