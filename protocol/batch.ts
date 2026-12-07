import { arkade, ArkAddress } from "@arkade-os/sdk";

import { DUST_SATS, type OptionKind, type OptionSide } from "./constants.ts";
import { bytesToHex, xOnly } from "./hex.ts";
import type { IntentPhase, TxOutput } from "./intent-state.ts";

export type BatchIntentCoin = { value: bigint; spent: boolean; spentBy?: string; txid: string };
import { p2trOutputKey } from "./option-contracts.ts";
import { batchIntentProgram, exitSequence } from "./option-programs.ts";
import { optionFairFraction } from "./pricing.ts";

const ZERO_32 = new Uint8Array(32);

export type BatchLegSpec = {
  side: OptionSide;
  collateral: bigint;
  premium: bigint;
};

export type BatchCashflow = {
  /** Sum of collateral across user-written (`side 0`) legs. */
  userCollateral: bigint;
  /** Sum of collateral across desk-written (`side 1`) legs. */
  deskCollateral: bigint;
  /** Sum of premiums across user-bought (`side 1`) legs. */
  userPremiums: bigint;
  /** Sum of premiums across user-written (`side 0`) legs. */
  deskPremiums: bigint;
  /** Sum of all leg premiums (builder fee basis). */
  grossPremiums: bigint;
  /** Optional builder fee in sats (`0n` when disabled). */
  builderFee: bigint;
  /** Signed net user cashflow in premium terms (`userPremiums + builderFee - deskPremiums`). */
  netPremiumSigned: bigint;
  /** Exact satoshi deposit the user must send to `BatchOptionIntent`. */
  userDeposit: bigint;
  /** Exact satoshi payout returned to `userScript` at fill time (`0n` or `> DUST_SATS`). */
  userPayout: bigint;
  /** True when a sub-dust net credit (`0 < credit <= DUST_SATS`, e.g. zero-cost collar) was netted into `userDeposit` / snapped (`M2`). */
  dustSnapped: boolean;
  /** Exact satoshi net amount the solver contributes from float (`totalOutputs - userDeposit > 0`). */
  deskOutlay: bigint;
};

/**
 * Compute atomic multi-leg netted cashflows for `SovereignBatchOptionIntentV1` (`M2`).
 *
 * - Validates `2 <= legs.length <= 4`, `collateral > DUST_SATS`, `DUST_SATS < premium < collateral`.
 * - When `net = P_u + F - P_d < 0` gives a sub-dust credit (`0 < credit <= DUST_SATS`, common in
 *   zero-cost collars), nets `credit` directly against `userDeposit = C_u - credit` when
 *   `C_u - credit > DUST_SATS` (preserving exact 1-sat conservation with `userPayout = 0n`),
 *   or snaps `userPayout = 0n` if `C_u - credit <= DUST_SATS`. Never refuses a zero-cost collar for dust.
 * - Guarantees `userDeposit > DUST_SATS`, `userPayout === 0n || userPayout > DUST_SATS`, and `deskOutlay > 0n`.
 */
export function computeBatchCashflow(
  legs: readonly BatchLegSpec[],
  builderFeeBps = 0,
): { ok: true; flow: BatchCashflow } | { ok: false; reason: string } {
  if (legs.length < 2 || legs.length > 4) return { ok: false, reason: "leg count" };
  let userCollateral = 0n;
  let deskCollateral = 0n;
  let userPremiums = 0n;
  let deskPremiums = 0n;

  for (const leg of legs) {
    if (leg.collateral <= DUST_SATS) return { ok: false, reason: "collateral" };
    if (leg.premium <= DUST_SATS || leg.premium >= leg.collateral) return { ok: false, reason: "premium" };
    if (leg.side === 0) {
      userCollateral += leg.collateral;
      deskPremiums += leg.premium;
    } else {
      deskCollateral += leg.collateral;
      userPremiums += leg.premium;
    }
  }

  const grossPremiums = userPremiums + deskPremiums;
  let builderFee = 0n;
  if (builderFeeBps > 0) {
    if (!Number.isInteger(builderFeeBps) || builderFeeBps > 1_000) {
      return { ok: false, reason: "builder fee" };
    }
    builderFee = (grossPremiums * BigInt(builderFeeBps)) / 10_000n;
    if (builderFee <= DUST_SATS) return { ok: false, reason: "builder fee" };
  }

  const netPremiumSigned = userPremiums + builderFee - deskPremiums;
  let userDeposit: bigint;
  let userPayout: bigint;
  let dustSnapped = false;

  if (netPremiumSigned >= 0n) {
    userDeposit = userCollateral + netPremiumSigned;
    userPayout = 0n;
  } else {
    const credit = -netPremiumSigned;
    if (credit > DUST_SATS) {
      userDeposit = userCollateral;
      userPayout = credit;
    } else if (userCollateral - credit > DUST_SATS) {
      // Zero-cost collar sub-dust credit netted cleanly into userDeposit (zero lost sats).
      userDeposit = userCollateral - credit;
      userPayout = 0n;
      dustSnapped = true;
    } else {
      userDeposit = userCollateral;
      userPayout = 0n;
      dustSnapped = true;
    }
  }

  if (userDeposit <= DUST_SATS) return { ok: false, reason: "deposit dust" };
  if (userPayout > 0n && userPayout <= DUST_SATS) return { ok: false, reason: "payout dust" };

  const totalOutputs = userCollateral + deskCollateral + userPayout + builderFee;
  const deskOutlay = totalOutputs - userDeposit;
  if (deskOutlay <= 0n) return { ok: false, reason: "desk outlay" };

  return {
    ok: true,
    flow: {
      userCollateral,
      deskCollateral,
      userPremiums,
      deskPremiums,
      grossPremiums,
      builderFee,
      netPremiumSigned,
      userDeposit,
      userPayout,
      dustSnapped,
      deskOutlay,
    },
  };
}

export type BatchIntentParams = {
  userPk: Uint8Array;
  userPkScript: Uint8Array;
  userDeposit: bigint;
  userPayout: bigint;
  legs: ReadonlyArray<{ vaultPkScript: Uint8Array; collateral: bigint }>;
  deadline: bigint;
  exit: bigint;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  hrp: string;
};

export type BoundBatchIntent = {
  intent: Record<string, bigint | Uint8Array>;
  intentScript: InstanceType<typeof arkade.ArkadeProgramScript>;
  intentPkScript: Uint8Array;
  intentAddress: string;
  userPkScript: Uint8Array;
  legCount: number;
};

function requireP2trProgram(script: Uint8Array, label: string): Uint8Array {
  const key = p2trOutputKey(bytesToHex(script));
  if (!key) throw new Error(`${label} must be canonical P2TR script`);
  return key;
}

/** Deterministically derive constructor arguments and Arkade address for `SovereignBatchOptionIntentV1`. */
export function bindBatchIntent(params: BatchIntentParams): BoundBatchIntent {
  if (params.emulatorKey.length !== 33) throw new Error("emulator key must be 33 bytes");
  if (params.legs.length < 2 || params.legs.length > 4) throw new Error("batch requires 2..4 legs");
  if (params.userDeposit <= DUST_SATS) throw new Error("userDeposit must exceed dust");
  if (params.userPayout !== 0n && params.userPayout <= DUST_SATS) throw new Error("userPayout cannot be dust");

  const userKey = xOnly(params.userPk);
  const userProg = requireP2trProgram(params.userPkScript, "userPkScript");
  const legProg = (i: number) =>
    i < params.legs.length ? requireP2trProgram(params.legs[i]!.vaultPkScript, `leg[${i}].vaultPkScript`) : ZERO_32;
  const legCol = (i: number) => (i < params.legs.length ? params.legs[i]!.collateral : 0n);

  const intent: Record<string, bigint | Uint8Array> = {
    userPk: userKey,
    "userScript.program": userProg,
    "userScript.version": 1n,
    userDeposit: params.userDeposit,
    userPayout: params.userPayout,
    legCount: BigInt(params.legs.length),
    "opt0.program": legProg(0),
    "opt0.version": 1n,
    col0: legCol(0),
    "opt1.program": legProg(1),
    "opt1.version": 1n,
    col1: legCol(1),
    "opt2.program": legProg(2),
    "opt2.version": 1n,
    col2: legCol(2),
    "opt3.program": legProg(3),
    "opt3.version": 1n,
    col3: legCol(3),
    deadline: params.deadline,
    exit: exitSequence(params.exit),
    server: xOnly(params.serverKey),
  };

  const program = batchIntentProgram();
  const intentScript = new arkade.ArkadeProgramScript(program, intent, {
    serverKey: xOnly(params.serverKey),
    emulatorKey: params.emulatorKey,
  });
  const intentPkScript = intentScript.pkScript;
  const intentAddress = new ArkAddress(xOnly(params.serverKey), intentScript.tweakedPublicKey, params.hrp).encode();

  return {
    intent,
    intentScript,
    intentPkScript,
    intentAddress,
    userPkScript: params.userPkScript,
    legCount: params.legs.length,
  };
}

/**
 * Construct canonical `BatchOptionIntent.finalize()` outputs branching strictly on live `locked` (`M2`):
 * - `outputs[0..legCount-1]`: leg OptionVault outputs (`vaultPkScript`, `collateral`)
 * - `outputs[legCount]`: `userScript` (`userPayout + (locked - userDeposit)`) iff `userPayout > 0 || change > DUST_SATS`
 * - trailing optional `builderPkScript` (`builderFee`) when `builderFee > DUST_SATS`
 * - trailing optional `deskPkScript` (`solverChange`) when `solverChange > 0n` (must be `0n` or `> DUST_SATS`)
 *
 * If `0 < change <= DUST_SATS` AND `userPayout === 0n`, those `<= 330` residual sats fold into `solverChange`
 * (or into leg 0 / builder only if desk has no change output — matching `OptionIntent` `side 1` convention).
 */
export function buildBatchFillOutputs(input: {
  legs: ReadonlyArray<{ vaultPkScript: Uint8Array; collateral: bigint }>;
  userPkScript: Uint8Array;
  userDeposit: bigint;
  userPayout: bigint;
  locked: bigint;
  deskInputSum: bigint;
  deskPkScript: Uint8Array;
  builderPkScript?: Uint8Array;
  builderFee?: bigint;
}): { script: Uint8Array; amount: bigint }[] {
  if (input.legs.length < 2 || input.legs.length > 4) throw new Error("leg count");
  if (input.locked < input.userDeposit) throw new Error("short deposit");
  const builderFee = input.builderFee ?? 0n;
  if (builderFee > 0n && (!input.builderPkScript || builderFee <= DUST_SATS)) {
    throw new Error("invalid builder fee output");
  }

  const change = input.locked - input.userDeposit;
  const emitUserOut = input.userPayout > 0n || change > DUST_SATS;
  const userOutAmt = emitUserOut ? input.userPayout + change : 0n;

  const outputs: { script: Uint8Array; amount: bigint }[] = input.legs.map((leg) => ({
    script: leg.vaultPkScript,
    amount: leg.collateral,
  }));
  if (emitUserOut) {
    outputs.push({ script: input.userPkScript, amount: userOutAmt });
  }
  if (builderFee > 0n && input.builderPkScript) {
    outputs.push({ script: input.builderPkScript, amount: builderFee });
  }

  const totalIn = input.locked + input.deskInputSum;
  const totalOut = outputs.reduce((acc, o) => acc + o.amount, 0n);
  if (totalIn < totalOut) throw new Error("insufficient desk float for batch fill");
  const solverChange = totalIn - totalOut;
  if (solverChange > DUST_SATS) {
    outputs.push({ script: input.deskPkScript, amount: solverChange });
  } else if (solverChange > 0n) {
    // Sub-dust leftover: attach to user output if present, else error so coin selector avoids dust.
    if (emitUserOut) {
      outputs[input.legs.length]!.amount += solverChange;
    } else {
      throw new Error("sub-dust solver change");
    }
  }
  return outputs;
}

/**
 * Classify live & spent coins on a `BatchOptionIntent` address, branching on live `locked` (`M2`).
 */
export function classifyBatchIntent(input: {
  coins: BatchIntentCoin[];
  spends: Record<string, TxOutput[]>;
  legs: ReadonlyArray<{ vaultScript: string; collateral: bigint }>;
  userScript: string;
  userDeposit: bigint;
  userPayout: bigint;
  now: number;
  deadline: number;
}): { phase: IntentPhase; refundable: boolean; fundingTxid: string; closeTxid: string } {
  const userSc = input.userScript.toLowerCase();
  const isFill = (coin: BatchIntentCoin, outs: TxOutput[]): boolean => {
    if (outs.length < input.legs.length) return false;
    for (let i = 0; i < input.legs.length; i += 1) {
      const leg = input.legs[i]!;
      const out = outs[i]!;
      if (out.script.toLowerCase() !== leg.vaultScript.toLowerCase() || out.amount < leg.collateral) {
        return false;
      }
    }
    const change = coin.value > input.userDeposit ? coin.value - input.userDeposit : 0n;
    if (input.userPayout > 0n || change > DUST_SATS) {
      const uOut = outs[input.legs.length];
      if (!uOut || uOut.script.toLowerCase() !== userSc || uOut.amount < input.userPayout + change) {
        return false;
      }
    }
    return true;
  };

  const isRefund = (coin: BatchIntentCoin, outs: TxOutput[]): boolean =>
    outs.length >= 1 && outs[0]!.script.toLowerCase() === userSc && outs[0]!.amount >= coin.value;

  const live = input.coins.filter((c) => !c.spent);
  const refundable = live.length > 0 && input.now >= input.deadline;

  for (const coin of input.coins) {
    if (!coin.spent || !coin.spentBy) continue;
    const outs = input.spends[coin.spentBy];
    if (!outs) continue;
    if (isFill(coin, outs)) {
      return { phase: "filled", refundable, fundingTxid: coin.txid, closeTxid: coin.spentBy };
    }
  }

  for (const coin of live) {
    if (coin.value >= input.userDeposit) {
      return {
        phase: input.now < input.deadline ? "funded" : "expired",
        refundable,
        fundingTxid: coin.txid,
        closeTxid: "",
      };
    }
  }

  for (const coin of input.coins) {
    if (!coin.spent || !coin.spentBy) continue;
    const outs = input.spends[coin.spentBy];
    if (!outs) continue;
    if (isRefund(coin, outs)) {
      return { phase: "refunded", refundable, fundingTxid: coin.txid, closeTxid: coin.spentBy };
    }
  }

  const anyLive = live[0]?.txid ?? "";
  return {
    phase: input.now < input.deadline ? "open" : "expired",
    refundable,
    fundingTxid: anyLive,
    closeTxid: "",
  };
}

export const MAX_BATCH_REFERENCE_SPREAD_BPS = 2_500;
export const DEFAULT_BATCH_BASIS_BPS = 50;

/**
 * Client-side per-leg `premium_i` sanity check (`M3` / `H-C`).
 * Prevents a desk from shifting `premium_i` across netted legs inside a batch (which leaves
 * net entry cost unchanged while distorting each individual vault's post-void `refund()` split).
 *
 * Compares each leg against the desk's side-aware expected quote band over
 * `spotCents ± basisBps`:
 * - `side 0` (user writes / desk bids): `fair(s) * (1 - spread)`
 * - `side 1` (user buys  / desk asks):  `fair(s) * (1 + spread)`
 * allowing `±maxDeviation` around that band for small spot/IV tick differences.
 */
export function verifyBatchLegPremiums(input: {
  legs: ReadonlyArray<{
    kind: OptionKind;
    side: OptionSide;
    strikeCents: number;
    limitCents: number;
    expiry: number;
    collateral: bigint;
    premium: bigint;
    /** Reference annualized vol for this leg (required unless `requireReferences: false`). */
    vol?: number;
  }>;
  spotCents?: number;
  now?: number;
  /** Desk's published quoting spread in bps (e.g. `1000` for 10%; default `0`, capped at `2500`). */
  spreadBps?: number;
  /** Oracle/exchange basis half-width in bps (default `50` = `0.50%`, matching `BASIS_MAX_BPS`). */
  basisBps?: number;
  /** Require spot, now, and per-leg vol references (default `true` to prevent skewed `refund()` splits, `H-C`). */
  requireReferences?: boolean;
  /** Maximum allowed fractional deviation around the spread-and-basis-adjusted quote band (default `0.15` = 15%). */
  maxDeviation?: number;
}): { ok: true } | { ok: false; legIndex: number; reason: string } {
  const maxDev = input.maxDeviation ?? 0.15;
  const spreadBps = input.spreadBps ?? 0;
  const basisBps = input.basisBps ?? DEFAULT_BATCH_BASIS_BPS;
  if (!Number.isFinite(maxDev) || maxDev < 0 || maxDev > 1) {
    return { ok: false, legIndex: 0, reason: "invalid maxDeviation" };
  }
  if (!Number.isFinite(spreadBps) || spreadBps < 0 || spreadBps > MAX_BATCH_REFERENCE_SPREAD_BPS) {
    return { ok: false, legIndex: 0, reason: "reference spreadBps out of bounds" };
  }
  if (!Number.isFinite(basisBps) || basisBps < 0 || basisBps > 500) {
    return { ok: false, legIndex: 0, reason: "reference basisBps out of bounds" };
  }
  const spread = spreadBps / 10_000;
  const basis = basisBps / 10_000;
  const requireRefs = input.requireReferences ?? true;
  const year = 365 * 24 * 60 * 60;
  const hasGlobalRef = typeof input.spotCents === "number" && Number.isFinite(input.spotCents) && input.spotCents > 0
    && typeof input.now === "number" && Number.isFinite(input.now);
  if (requireRefs && !hasGlobalRef) {
    return { ok: false, legIndex: 0, reason: "missing reference spot or timestamp" };
  }
  for (let i = 0; i < input.legs.length; i += 1) {
    const leg = input.legs[i]!;
    if (leg.premium <= DUST_SATS || leg.premium >= leg.collateral) {
      return { ok: false, legIndex: i, reason: "premium out of bounds" };
    }
    const hasVol = typeof leg.vol === "number" && Number.isFinite(leg.vol) && leg.vol > 0;
    if (requireRefs && !hasVol) {
      return { ok: false, legIndex: i, reason: `leg ${i} missing reference vol` };
    }
    if (hasGlobalRef && hasVol) {
      const years = Math.max(leg.expiry - input.now!, 1) / year;
      const spot = input.spotCents!;
      const spotLo = Math.max(1, spot * (1 - basis));
      const spotHi = spot * (1 + basis);
      const spots = basis > 0
        ? [spotLo, (spotLo + spot) / 2, spot, (spot + spotHi) / 2, spotHi]
        : [spot];
      if (leg.strikeCents > spotLo && leg.strikeCents < spotHi) spots.push(leg.strikeCents);
      if (leg.limitCents > spotLo && leg.limitCents < spotHi) spots.push(leg.limitCents);

      let fairMinFrac = Infinity;
      let fairMaxFrac = -Infinity;
      for (const s of spots) {
        const f = optionFairFraction({
          kind: leg.kind,
          spotCents: s,
          strikeCents: leg.strikeCents,
          limitCents: leg.limitCents,
          years,
          vol: leg.vol!,
        });
        if (!Number.isFinite(f)) continue;
        if (f < fairMinFrac) fairMinFrac = f;
        if (f > fairMaxFrac) fairMaxFrac = f;
      }
      if (!Number.isFinite(fairMinFrac) || !Number.isFinite(fairMaxFrac)) {
        return { ok: false, legIndex: i, reason: `leg ${i} unpriceable reference fair value` };
      }
      const colNum = Number(leg.collateral);
      const fairMidFrac = optionFairFraction({
        kind: leg.kind,
        spotCents: spot,
        strikeCents: leg.strikeCents,
        limitCents: leg.limitCents,
        years,
        vol: leg.vol!,
      });
      const fairMinSats = fairMinFrac * colNum;
      const fairMidSats = (Number.isFinite(fairMidFrac) ? fairMidFrac : (fairMinFrac + fairMaxFrac) / 2) * colNum;
      const fairMaxSats = fairMaxFrac * colNum;
      const mult = leg.side === 0 ? Math.max(0, 1 - spread) : 1 + spread;
      // Desk always prices at the adverse spot in [oracle, exchange]:
      // - side 0 (desk buys):  fair_adv <= fair(spot), so [fairMin, fairMid] * (1 - spread)
      // - side 1 (desk sells): fair_adv >= fair(spot), so [fairMid, fairMax] * (1 + spread)
      const expectedLo = (leg.side === 0 ? fairMinSats : fairMidSats) * mult;
      const expectedHi = (leg.side === 0 ? fairMidSats : fairMaxSats) * mult;
      const dustBand = Number(DUST_SATS) * 4;
      const premNum = Number(leg.premium);
      if (fairMaxSats > dustBand) {
        const minAllowed = Math.max(Number(DUST_SATS) + 1, expectedLo * (1 - maxDev) - 1);
        const maxAllowed = expectedHi * (1 + maxDev) + 1;
        if (premNum < minAllowed || premNum > maxAllowed) {
          return {
            ok: false,
            legIndex: i,
            reason: `leg ${i} premium ${leg.premium} outside expected [${Math.round(minAllowed)}, ${Math.round(maxAllowed)}] sats`,
          };
        }
      } else {
        // Bound deep-OTM legs near dust so skewed premiums cannot bypass relative deviation checks.
        const maxAllowed = Math.max(dustBand * 2, expectedHi * (1 + maxDev) + 1);
        if (premNum > maxAllowed) {
          return {
            ok: false,
            legIndex: i,
            reason: `leg ${i} premium exceeds low-fair cap (${Math.round(maxAllowed)} sats)`,
          };
        }
      }
    }
  }
  return { ok: true };
}
