import assert from "node:assert/strict";
import test from "node:test";

import { buildOptionChain, formatInstrumentName } from "./chain.ts";
import type { SurfacePoint } from "./deribit.ts";

test("buildOptionChain emits normalized 1-BTC grid with strict bid < fair < ask ordering", () => {
  const now = Math.floor(Date.UTC(2026, 11, 7, 12, 0, 0) / 1000);
  const fri1 = Math.floor(Date.UTC(2026, 11, 18, 8, 0, 0) / 1000);
  const fri2 = Math.floor(Date.UTC(2027, 0, 15, 8, 0, 0) / 1000);
  const points: SurfacePoint[] = [
    { expiry: fri1, strike: 85_000, call: true, mark: 0.14, iv: 0.56 },
    { expiry: fri1, strike: 95_000, call: true, mark: 0.05, iv: 0.52 },
    { expiry: fri1, strike: 105_000, call: true, mark: 0.015, iv: 0.54 },
    { expiry: fri1, strike: 85_000, call: false, mark: 0.018, iv: 0.60 },
    { expiry: fri1, strike: 95_000, call: false, mark: 0.052, iv: 0.55 },
    { expiry: fri2, strike: 95_000, call: true, mark: 0.09, iv: 0.54 },
    { expiry: fri2, strike: 95_000, call: false, mark: 0.092, iv: 0.58 },
  ];

  const snap = buildOptionChain({ spotCents: 9_500_000, points, now, spreadBps: 500 });
  assert.equal(snap.referenceCollateralSats, "100000000");
  assert.equal(snap.expiries.length, 2);
  assert.equal(formatInstrumentName(fri1, 9_500_000, true), "BTC-18DEC26-95000-C");
  assert.equal(formatInstrumentName(fri1, 8_500_000, false), "BTC-18DEC26-85000-P");

  const atm = snap.expiries[0]!.rows.find((r) => r.strikeCents === 9_500_000);
  assert.ok(atm?.call && atm?.put);
  assert.ok(BigInt(atm.call.bidSats!) < BigInt(atm.call.fairSats));
  assert.ok(BigInt(atm.call.askSats!) > BigInt(atm.call.fairSats));
  assert.ok(atm.call.greeks.delta > 0.4 && atm.call.greeks.delta < 0.7);
  assert.ok(atm.put.greeks.delta < -0.25 && atm.put.greeks.delta > -0.65);

  const filtered = buildOptionChain({ spotCents: 9_500_000, points, now, expiryFilter: fri2 });
  assert.equal(filtered.expiries.length, 1);
  assert.equal(filtered.expiries[0]!.expiry, fri2);
});
