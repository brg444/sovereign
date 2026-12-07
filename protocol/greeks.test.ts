import assert from "node:assert/strict";
import test from "node:test";

import type { OptionKind } from "./constants.ts";
import { aggregateGreeks, optionGreeks } from "./greeks.ts";
import { holderPayoff } from "./payoff.ts";
import { optionFairFraction, strangleFairFractionBtc, usdFlatCallSpreadFairFractionBtc } from "./pricing.ts";

/** 4,000-step log-normal numerical quadrature under Q_USD for V_BTC = E[S_T * f(S_T)] / S_0. */
function quadratureFairFraction(
  kind: OptionKind,
  spotCents: number,
  strikeCents: number,
  limitCents: number,
  years: number,
  vol: number,
): number {
  const s = vol * Math.sqrt(years);
  const steps = 4_000;
  const zMin = -8;
  const zMax = 8;
  const dz = (zMax - zMin) / steps;
  const Q = 100_000_000n;
  let sum = 0;
  for (let i = 0; i < steps; i += 1) {
    const z = zMin + (i + 0.5) * dz;
    const st = spotCents * Math.exp(-0.5 * s * s + s * z);
    const stInt = BigInt(Math.max(1, Math.min(1_000_000_000, Math.round(st))));
    const ph = Number(holderPayoff({
      kind,
      price: stInt,
      strike: BigInt(strikeCents),
      limit: BigInt(limitCents),
      collateral: Q,
    })) / 1e8;
    const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    sum += (st * ph) * pdf * dz;
  }
  return sum / spotCents;
}

test("H4: kind 5 USD-flat vertical call spread matches quadrature and stays flat in USD above limit", () => {
  const spot = 10_000_000; // $100k
  const strike = 10_000_000;
  const limit = 12_000_000; // $120k
  const years = 30 / 365;
  const vol = 0.6;
  const analytic = usdFlatCallSpreadFairFractionBtc(spot, strike, limit, years, vol);
  const numeric = quadratureFairFraction(5, spot, strike, limit, years, vol);
  assert.ok(Math.abs(analytic - numeric) < 1e-4, `analytic=${analytic} numeric=${numeric}`);

  // Exact integer payoff USD-flatness above limit: 1 BTC at K=$100k, L=$120k -> $120k flat USD cap!
  const Q = 100_000_000n;
  const at120 = holderPayoff({ kind: 5, price: 12_000_000n, strike: 10_000_000n, limit: 12_000_000n, collateral: Q });
  const at240 = holderPayoff({ kind: 5, price: 24_000_000n, strike: 10_000_000n, limit: 12_000_000n, collateral: Q });
  assert.equal(at120, 100_000_000n); // 1.0 BTC * $120k = $120k
  assert.equal(at240, 50_000_000n);  // 0.5 BTC * $240k = $120k (NOT 1.0 BTC = $240k!)
});

test("kind 6 single-vault straddle & strangle match quadrature and share 1x collateral", () => {
  const spot = 10_000_000;
  const years = 30 / 365;
  const vol = 0.55;
  for (const [kp, kc] of [[10_000_000, 10_000_000], [8_500_000, 11_500_000]] as const) {
    const analytic = strangleFairFractionBtc(spot, kp, kc, years, vol);
    const numeric = quadratureFairFraction(6, spot, kp, kc, years, vol);
    assert.ok(Math.abs(analytic - numeric) < 1e-4, `kp=${kp} kc=${kc} analytic=${analytic} numeric=${numeric}`);
  }
  const Q = 100_000_000n;
  // Dead zone pays 0; put wing caps at Q; call wing pays inverse call.
  assert.equal(holderPayoff({ kind: 6, price: 10_000_000n, strike: 9_000_000n, limit: 11_000_000n, collateral: Q }), 0n);
  assert.equal(holderPayoff({ kind: 6, price: 4_000_000n, strike: 9_000_000n, limit: 11_000_000n, collateral: Q }), Q);
  assert.equal(
    holderPayoff({ kind: 6, price: 22_000_000n, strike: 9_000_000n, limit: 11_000_000n, collateral: Q }),
    50_000_000n,
  );
});

test("closed-form analytical Greeks match central finite differences across all kinds 0..6", () => {
  const spotCents = 9_500_000; // $95,000
  const S = spotCents / 100;
  const years = 45 / 365;
  const vol = 0.58;
  const Q = 100_000_000n;

  const cases: Array<{ kind: OptionKind; strike: number; limit: number }> = [
    { kind: 0, strike: 10_500_000, limit: 0 },
    { kind: 1, strike: 8_500_000, limit: 0 },
    { kind: 2, strike: 9_000_000, limit: 7_000_000 },
    { kind: 3, strike: 10_000_000, limit: 12_000_000 },
    { kind: 4, strike: 9_000_000, limit: 7_200_000 },
    { kind: 5, strike: 10_000_000, limit: 12_000_000 },
    { kind: 6, strike: 8_500_000, limit: 10_500_000 },
    { kind: 6, strike: 9_500_000, limit: 9_500_000 }, // ATM straddle
  ];

  const vBtc = (kind: OptionKind, sUsd: number, strike: number, limit: number, t: number, v: number) =>
    optionFairFraction({ kind, spotCents: sUsd * 100, strikeCents: strike, limitCents: limit, years: t, vol: v });
  const vUsd = (kind: OptionKind, sUsd: number, strike: number, limit: number, t: number, v: number) =>
    sUsd * vBtc(kind, sUsd, strike, limit, t, v);

  for (const c of cases) {
    const g = optionGreeks({
      kind: c.kind,
      side: 1,
      collateral: Q,
      spotCents,
      strikeCents: c.strike,
      limitCents: c.limit,
      years,
      vol,
    });
    const dS = S * 1e-3;
    const dT = 1 / 365_00;
    const dV = 1e-3;

    const fdDelta = (vUsd(c.kind, S + dS, c.strike, c.limit, years, vol) - vUsd(c.kind, S - dS, c.strike, c.limit, years, vol)) / (2 * dS);
    const fdDeltaCoin = (vBtc(c.kind, S + dS, c.strike, c.limit, years, vol) - vBtc(c.kind, S - dS, c.strike, c.limit, years, vol)) / (2 * dS);
    const fdGamma = (
      vUsd(c.kind, S + dS, c.strike, c.limit, years, vol)
      - 2 * vUsd(c.kind, S, c.strike, c.limit, years, vol)
      + vUsd(c.kind, S - dS, c.strike, c.limit, years, vol)
    ) / (dS * dS);
    const fdTheta = -(
      vUsd(c.kind, S, c.strike, c.limit, years + dT, vol)
      - vUsd(c.kind, S, c.strike, c.limit, years - dT, vol)
    ) / (2 * dT * 365);
    const fdVega = (
      vUsd(c.kind, S, c.strike, c.limit, years, vol + dV)
      - vUsd(c.kind, S, c.strike, c.limit, years, vol - dV)
    ) / (2 * dV) * 0.01;

    assert.ok(Math.abs(g.delta - fdDelta) < 5e-5, `kind ${c.kind} delta ${g.delta} vs ${fdDelta}`);
    assert.ok(Math.abs(g.deltaCoin - fdDeltaCoin) < 1e-8, `kind ${c.kind} deltaCoin ${g.deltaCoin} vs ${fdDeltaCoin}`);
    assert.ok(Math.abs(g.gamma - fdGamma) < 1e-7, `kind ${c.kind} gamma ${g.gamma} vs ${fdGamma}`);
    assert.ok(Math.abs(g.thetaUsdPerDay - fdTheta) < 1e-2, `kind ${c.kind} theta ${g.thetaUsdPerDay} vs ${fdTheta}`);
    assert.ok(Math.abs(g.vegaUsdPerIvPt - fdVega) < 1e-2, `kind ${c.kind} vega ${g.vegaUsdPerIvPt} vs ${fdVega}`);

    // Short side negates cleanly.
    const shortG = optionGreeks({
      kind: c.kind,
      side: 0,
      collateral: Q,
      spotCents,
      strikeCents: c.strike,
      limitCents: c.limit,
      years,
      vol,
    });
    assert.ok(Math.abs(g.delta + shortG.delta) < 1e-12);
    assert.ok(Math.abs(g.gamma + shortG.gamma) < 1e-12);
  }

  // aggregateGreeks cancels opposite identical legs cleanly.
  const longCall = optionGreeks({ kind: 0, side: 1, collateral: Q, spotCents, strikeCents: 10_500_000, limitCents: 0, years, vol });
  const shortCall = optionGreeks({ kind: 0, side: 0, collateral: Q, spotCents, strikeCents: 10_500_000, limitCents: 0, years, vol });
  const net = aggregateGreeks([{ side: 1, greeks: longCall }, { side: 0, greeks: shortCall }], 1);
  assert.ok(Math.abs(net.delta - 1) < 1e-12);
  assert.ok(Math.abs(net.gamma) < 1e-12);
  assert.ok(Math.abs(net.netFairBtc) < 1e-12);
});
