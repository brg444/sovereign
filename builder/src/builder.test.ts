import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { computePayoffCurve } from "./payoff-chart.ts";
import { availablePresets } from "./templates.ts";
import { parseBuilderQuery } from "./ticket.ts";

const srcDir = path.dirname(fileURLToPath(import.meta.url));

test("availablePresets hides kind 6 straddle/strangle unless desk advertises kind 6", () => {
  const defaultPresets = availablePresets([0, 1, 2, 3, 4, 5]);
  assert.equal(defaultPresets.some((p) => p.id === "call_spread_v3"), true);
  assert.equal(defaultPresets.some((p) => p.id === "straddle_v3"), false);
  assert.equal(defaultPresets.some((p) => p.id === "strangle_v3"), false);

  const withK6 = availablePresets([0, 1, 2, 3, 4, 5, 6]);
  assert.equal(withK6.some((p) => p.id === "straddle_v3"), true);
  assert.equal(withK6.some((p) => p.id === "strangle_v3"), true);
});

test("H4: payoff curve for kind 5 call spread caps strictly flat in USD above limit", () => {
  const nowS = 1_800_000_000;
  const expiry = nowS + 30 * 86_400;
  const curve = computePayoffCurve({
    spotUsd: 100_000,
    nowS,
    unit: "usd",
    steps: 120,
    legs: [
      {
        id: "cs",
        side: 1,
        kind: 5,
        strikeUsd: 100_000,
        limitUsd: 120_000,
        expiry,
        collateralBtc: 1,
        iv: 0.6,
        premiumSats: 10_000_000n, // $10,000 upfront premium at $100k spot
      },
    ],
  });
  // Max USD payout of 1 BTC collateral kind 5 with L=$120k is flat $120,000 minus $10,000 premium = $110,000!
  const highPts = curve.points.filter((p) => p.spotUsd >= 125_000);
  assert.ok(highPts.length > 5);
  for (const pt of highPts) {
    assert.ok(Math.abs(pt.expiryPnl - 110_000) < 2, `expected flat $110,000 at $${pt.spotUsd}, got ${pt.expiryPnl}`);
  }
});

test("parseBuilderQuery validates feeBps:5120<64-hex> and rejects malformed inputs", () => {
  const script = "5120" + "ab".repeat(32);
  assert.deepEqual(parseBuilderQuery(`?builder=50:${script}`), { feeBps: 50, pkScript: script });
  assert.equal(parseBuilderQuery("?builder=0:" + script), null);
  assert.equal(parseBuilderQuery("?builder=1001:" + script), null);
  assert.equal(parseBuilderQuery("?builder=50:5120abcd"), null);
  assert.equal(parseBuilderQuery(""), null);
});

test("builder isolation: zero imports from app/, protocol/, desk/, or settle/", () => {
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  for (const file of files) {
    const text = readFileSync(path.join(srcDir, file), "utf8");
    const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    for (const spec of imports) {
      assert.ok(
        spec.startsWith("./") || spec === "../../client/index.ts",
        `${file} must import only relative sibling modules or ../../client/index.ts; found "${spec}"`,
      );
    }
  }
});
