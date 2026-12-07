import assert from "node:assert/strict";
import test from "node:test";

import { ArkAddress, CSVMultisigTapscript, DelegateVtxo, ExecutorContractHandler, Transaction, arkade } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { EXIT, OPTION_VAULT_PROGRAM_ID, OPTION_VAULT_V1_PROGRAM_ID, PAIR } from "../../protocol/constants.ts";
import { buildOptionRefund, buildOptionSettle } from "../../protocol/cospend.ts";
import { bindContracts, parseXOnlyPubkey, payoutVtxo } from "../../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../../protocol/hex.ts";
import { parseWire, type RfqQuote } from "../../protocol/messages.ts";
import { settlePayouts } from "../../protocol/payoff.ts";
import { exitSequence, optionVaultProgram } from "../../protocol/programs.ts";
import { positionFromAnnouncement, termsFor as settlerTerms } from "../../settle/positions.ts";
import { valueChart } from "./chart.ts";
import { aprText, clock, parseBtc, termPct } from "./format.ts";
import { resolveSignerBinding, storedTerms, termsFrom, verifiedSignerKey } from "./fund.ts";
import { FLOW_STEPS, NAV_ICON, flowHref, flowOf, navHtml, navItems, notionalOf, parseRoute, positionsListHtml } from "./routes.ts";
import { bundlePayoutAt, indicativePoolCatalog, verifyPoolContract } from "./hashprice.ts";
import { FILL_GRACE_S, LAPSE_WATCH_S, fromAnnouncement, nextStatus, shouldKeepBeforeForget, type Position } from "./store.ts";
import { pageCallback, popupHandoffMessage, readWalletHandoff, readWalletHandoffMessage, stripWalletParams } from "./wallet-link.ts";
import type { SurfacePoint } from "../../protocol/deribit.ts";
import {
  drawerSentenceHtml,
  simpleDrawerHtml,
  simplePopoverHtml,
  simpleView,
  viewModeToggleHtml,
  type SimpleChip,
} from "./simple.ts";
import {
  dealView,
  flowTerms,
  protectCostRange,
  saidHtml,
  startView,
  stepView,
  yieldRange,
  type Ctx,
  type Deal,
  type Picks,
} from "./staged.ts";
import { apr, apy, chanceBeyond, clientAt, clientBitcoinAt, derivedNotional, earnTerms, expiryFor, indicativePremium, premiumRate, protectTerms, underwriteTerms, upsideTerms, valueAt } from "./terms.ts";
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

test("Protect and Earn Downside risk are opposite sides of the same capped inverse put (quant acceptance test)", () => {
  const oneBtc = 100_000_000n;
  const spotCents = 5_350_000; // $53,500 strike at 0% below spot
  const settleCents = 5_000_000; // $50,000 settlement

  // Protect: 1 BTC hedged at $53,500 strike across all three lower limits ($43,000, $37,500, $26,750).
  const p20 = protectTerms({ notional: oneBtc, days: 30, strikePct: 0, limitPct: 20, spotCents, now: NOW });
  const p30 = protectTerms({ notional: oneBtc, days: 30, strikePct: 0, limitPct: 30, spotCents, now: NOW });
  const p50 = protectTerms({ notional: oneBtc, days: 30, strikePct: 0, limitPct: 50, spotCents, now: NOW });
  assert.equal(p20.kind, 4);
  assert.equal(p30.kind, 4);
  assert.equal(p50.kind, 1);
  assert.equal(p20.strike, 5_350_000);
  assert.equal(p20.floor, 4_300_000);
  assert.equal(p30.floor, 3_750_000);
  assert.equal(p50.floor, 2_675_000);
  assert.equal(p20.collateral, 24_418_605n); // ~0.2442 BTC
  assert.equal(p30.collateral, 42_666_667n);
  assert.equal(p50.collateral, oneBtc);

  // At $50,000 settlement, Protect pays exact 0.07 BTC ($3,500) across all three limits.
  for (const t of [p20, p30, p50]) {
    assert.equal(clientAt(t, settleCents), 7_000_000n);
    const v = valueAt(t, 0n, settleCents);
    assert.ok(Math.abs(v.with - 53_500) < 0.01, `flat pre-cost floor broken: ${v.with}`);
    // At or below lower limit -> full BTC collateral; at or above strike -> 0.
    assert.equal(clientAt(t, t.floor), t.collateral);
    assert.equal(clientAt(t, 1_000_000), t.collateral);
    assert.equal(clientAt(t, t.strike), 0n);
  }

  // Matching Earn position locking Q = 0.24418605 BTC at $43,000 gives up the exact same 0.07 BTC.
  const eMatch = underwriteTerms({ collateral: p20.collateral, days: 30, strikePct: 0, limitPct: 20, spotCents, now: NOW });
  assert.equal(eMatch.kind, 4);
  assert.equal(eMatch.collateral, p20.collateral);
  assert.equal(eMatch.collateral - clientAt(eMatch, settleCents), 7_000_000n);

  // Earn locking 1 BTC still locks 1 BTC at every lower limit, and at $43,000 gives up ~0.2867 BTC (28,666,666 sats).
  for (const limPct of [20, 30, 50]) {
    const e1 = underwriteTerms({ collateral: oneBtc, days: 30, strikePct: 0, limitPct: limPct, spotCents, now: NOW });
    assert.equal(e1.collateral, oneBtc);
  }
  const e20 = underwriteTerms({ collateral: oneBtc, days: 30, strikePct: 0, limitPct: 20, spotCents, now: NOW });
  assert.equal(derivedNotional(e20), 409_523_809n);
  assert.equal(e20.collateral - clientAt(e20, settleCents), 28_666_666n);
  assert.equal(clientAt(e20, e20.floor), 0n);
  assert.equal(clientAt(e20, e20.strike), oneBtc);

  // Identical contracts share the exact same fair value (buy > fair > sell, symmetric desk spread).
  const surface = flatSurface(NOW, 0.5);
  const buy = indicativePremium(p20, spotCents, surface, NOW)!;
  const sell = indicativePremium(eMatch, spotCents, surface, NOW)!;
  assert.ok(buy.premium > sell.premium);
  assert.equal(buy.vol, sell.vol);

  // Recovered kind-4 Protect announcement reconstructs the user's 1 BTC hedged.
  assert.equal(
    notionalOf({
      side: 1,
      kind: 4,
      strike: String(p20.strike),
      limit: String(p20.limit),
      collateral: p20.collateral.toString(),
    } as Position),
    oneBtc,
  );
});

test("Protect at half the strike is the limited put: the exact dollar fall per Bitcoin", () => {
  const t = protectTerms({ notional: 10_000_000n, days: 30, strikePct: 0, limitPct: 50, spotCents: 6_000_000, now: NOW });
  assert.equal(t.kind, 1);
  assert.equal(t.limit, 0);
  assert.equal(t.collateral, t.notional);
  const v = valueAt(t, 0n, 4_000_000);
  assert.ok(Math.abs(v.with - 6_000) < 0.01, `held at ${v.with}`);
});

test("Earn and Protect charts value the upfront BTC premium once at open spot across all settlement prices", () => {
  // Christian's exact Protect example: 1 BTC from $59,500 down to $29,750, $3,262 upfront at $59,500.
  const openSpot = 5_950_000;
  const oneBtc = 100_000_000n;
  const premSats = BigInt(Math.round((3_262 / 59_500) * 1e8)); // 5,482,353 sats ($3,262.00 at $59,500)
  const prot = protectTerms({ notional: oneBtc, days: 30, strikePct: 0, limitPct: 50, spotCents: openSpot, now: NOW });
  assert.equal(prot.strike, 5_950_000);
  assert.equal(prot.floor, 2_975_000);
  for (const settle of [5_950_000, 5_000_000, 4_000_000, 2_975_000]) {
    const v = valueAt(prot, premSats, settle, openSpot);
    assert.ok(Math.abs(v.with - 56_238) < 0.02, `expected flat $56,238 at ${settle}, got ${v.with}`);
  }
  // Below floor ($20k): 2 BTC * $20k - $3,262 = $36,738. Above strike ($70k): $70k - $3,262 = $66,738.
  assert.ok(Math.abs(valueAt(prot, premSats, 2_000_000, openSpot).with - 36_738) < 0.02);
  assert.ok(Math.abs(valueAt(prot, premSats, 7_000_000, openSpot).with - 66_738) < 0.02);

  // Kind 4 Protect ($59,500 -> $47,500) is also flat across its band after fixed upfront cost.
  const prot4 = protectTerms({ notional: oneBtc, days: 30, strikePct: 0, limitPct: 20, spotCents: openSpot, now: NOW });
  assert.equal(prot4.kind, 4);
  for (const settle of [5_950_000, 5_400_000, 4_750_000]) {
    const v = valueAt(prot4, premSats, settle, openSpot);
    assert.ok(Math.abs(v.with - 56_238) < 0.02, `kind 4 flat floor at ${settle}: ${v.with}`);
  }

  // Earn Capped upside: flat at cap_USD + upfront_USD above the cap.
  const earn = earnTerms({ collateral: oneBtc, days: 30, capPct: 15, spotCents: 6_000_000, now: NOW });
  const earnPrem = 1_206_630n; // $723.98 at $60,000
  const earnPremUsd = (Number(earnPrem) / 1e8) * 60_000;
  for (const settle of [6_900_000, 8_000_000, 10_000_000]) {
    const v = valueAt(earn, earnPrem, settle, 6_000_000);
    assert.ok(Math.abs(v.with - (69_000 + earnPremUsd)) < 0.02, `earn cap flat at ${settle}: ${v.with}`);
  }

  // Earn Downside risk: flat at +upfront_USD at and below the lower limit.
  const carry = underwriteTerms({ collateral: oneBtc, days: 30, strikePct: 10, limitPct: 20, spotCents: 6_000_000, now: NOW });
  const carryPrem = 6_950_000n; // $4,170 at $60,000
  for (const settle of [carry.floor, 2_000_000, 1_000_000]) {
    const v = valueAt(carry, carryPrem, settle, 6_000_000);
    assert.ok(Math.abs(v.with - 4_170) < 0.02, `downside floor flat at ${settle}: ${v.with}`);
  }

  // valueChart uses premiumSpotCents independently of live spotCents and renders a horizontal segment on [floor, strike].
  const svg = valueChart(prot, premSats, { width: 420, height: 240, spotCents: 5_000_000, premiumSpotCents: openSpot });
  const dMatch = svg.match(/<path class="prot" d="([^"]+)"/);
  assert.ok(dMatch, "prot path rendered");
  const pts = dMatch[1]!.split(" ").map((seg) => seg.replace(/^[ML]/, "")).reduce<Array<[number, number]>>((acc, tok, idx, arr) => {
    if (idx % 2 === 0) acc.push([Number(tok), Number(arr[idx + 1])]);
    return acc;
  }, []);
  const data = (name: string) => Number(svg.match(new RegExp(`data-${name}="([^"]+)"`))![1]);
  const [x0, x1, left, right] = [data("x0"), data("x1"), data("left"), data("right")];
  const X = (c: number) => left + ((c - x0) / (x1 - x0)) * (420 - left - right);
  const inBand = pts.filter(([x]) => x >= X(prot.floor) - 0.2 && x <= X(prot.strike) + 0.2);
  assert.ok(inBand.length >= 10);
  const ys = inBand.map(([, y]) => y);
  assert.ok(Math.max(...ys) - Math.min(...ys) <= 0.2, `expected flat line in [floor, strike], got y spread ${Math.max(...ys) - Math.min(...ys)}`);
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

test("Underwrite keeps everything at the strike, loses all at the limit, and offsets the dollar fall in between", () => {
  const t = underwriteTerms({ collateral: 10_000_000n, days: 30, strikePct: 10, limitPct: 50, spotCents: 6_000_000, now: NOW });
  assert.equal(t.side, 0);
  assert.equal(t.kind, 1);
  assert.equal(t.strike, 5_400_000);
  assert.equal(clientAt(t, 5_400_000), 10_000_000n);
  assert.equal(clientAt(t, 2_700_000), 0n);
  // $43,200: holding loses $1,080 on ₿0.1 from the strike; underwriting loses twice that.
  const v = valueAt(t, 0n, 4_320_000);
  assert.ok(Math.abs(v.with - (5_400 - 2 * 1_080)) < 0.01, `kept ${v.with}`);
  const capped = underwriteTerms({ collateral: 10_000_000n, days: 30, strikePct: 10, limitPct: 20, spotCents: 6_000_000, now: NOW });
  assert.equal(capped.kind, 4);
  assert.equal(capped.limit, 4_300_000);
  assert.equal(clientAt(capped, 4_300_000), 0n);
  assert.equal(clientAt(capped, 5_400_000), 10_000_000n);
  // At $48,500 midway, writer gives up floor(derivedN * 5500 / 48500) = 4,432,989 sats.
  assert.equal(capped.collateral - clientAt(capped, 4_850_000), 4_432_989n);
});

test("the client and the desk derive the same contracts from a quote, for every product: all five kinds, written and bought", () => {
  const user = payoutVtxo(userPk, serverKey, EXIT);
  const address = user.address("tark", serverKey.subarray(1)).encode();
  const decoded = ArkAddress.decode(address);
  const signer = verifiedSignerKey(address, bytesToHex(userPk), serverKey, EXIT);
  assert.ok(signer);
  const pasted = { payoutKey: decoded.vtxoTaprootKey.subarray(-32), serverKey, emulatorKey };
  const deskScript = bytesToHex(payoutVtxo(deskPk, serverKey, EXIT).pkScript);
  for (const [side, kindFor] of [[0, 0], [0, 1], [0, 2], [0, 4], [1, 1], [1, 2], [1, 3], [1, 4]] as const) {
    for (const binding of [{ signerKey: signer, payoutKey: pasted.payoutKey, serverKey, emulatorKey }, pasted]) {
      const quote = {
        side,
        kind: kindFor,
        strike: 6_900_000n,
        limit: kindFor === 2 || kindFor === 4 ? 4_000_000n : kindFor === 3 ? 9_000_000n : 0n,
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
        programId: OPTION_VAULT_PROGRAM_ID,
      };
      const desk = bindContracts(storedTerms(stored, serverKey, emulatorKey));
      assert.equal(client.intentAddress, desk.intentAddress);
      assert.equal(client.vaultAddress, desk.vaultAddress);
      assert.equal(bytesToHex(client.userPkScript), userScript);
    }
  }
  // Legacy stored position without programId defaults to SovereignOptionVaultV1.
  const legacyStored = storedTerms({
    side: 1,
    kind: 2,
    strike: "6900000",
    limit: "4000000",
    collateral: "10000000",
    premium: "70000",
    expiry: expiryFor(30, NOW),
    deadline: NOW + 60,
    exit: Number(EXIT),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    writerPubkey: bytesToHex(deskPk),
    writerPkScript: deskScript,
    holderPubkey: bytesToHex(userPk),
    holderPkScript: bytesToHex(decoded.pkScript),
    oraclePubkey: bytesToHex(oraclePk),
    backupPubkey: bytesToHex(emulatorKey.subarray(1)),
  }, serverKey, emulatorKey);
  assert.equal(legacyStored.programId, OPTION_VAULT_V1_PROGRAM_ID);
});

test("a quote and an announcement survive the desk's and settler's own parsers and rebuild the client's vault", () => {
  const user = payoutVtxo(userPk, serverKey, EXIT);
  const address = user.address("tark", serverKey.subarray(1)).encode();
  const signer = verifiedSignerKey(address, bytesToHex(userPk), serverKey, EXIT);
  const binding = { signerKey: signer, payoutKey: ArkAddress.decode(address).vtxoTaprootKey.subarray(-32), serverKey, emulatorKey };
  // A longer exit and a separate backup key, as on mainnet.
  const exit = 605_184n;
  const backup = pubX(9);
  for (const [side, kind, limit] of [[0, 0, 0n], [0, 2, 4_000_000n], [0, 4, 4_000_000n], [1, 1, 0n], [1, 3, 9_000_000n], [1, 4, 4_000_000n]] as const) {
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

test("route mapping resolves Earn's start, each flow's steps, the full term sheets, Hashprice modes and Upside, and the nav has four items", () => {
  assert.deepEqual(parseRoute("#/"), { name: "earn" });
  assert.deepEqual(parseRoute("#/earn/capped"), { name: "earn", mode: "cap", step: "amount" });
  assert.deepEqual(parseRoute("#/earn/capped/cap"), { name: "earn", mode: "cap", step: "cap" });
  assert.deepEqual(parseRoute("#/earn/capped/stop"), { name: "earn", mode: "cap", step: "amount" });
  assert.deepEqual(parseRoute("#/earn/downside/stop"), { name: "earn", mode: "carry", step: "stop" });
  assert.deepEqual(parseRoute("#/earn/downside/terms"), { name: "earn", mode: "carry", step: "terms" });
  assert.deepEqual(parseRoute("#/underwrite"), { name: "earn", mode: "carry", step: "terms" });
  assert.deepEqual(parseRoute("#/protect"), { name: "protect", step: "amount" });
  assert.deepEqual(parseRoute("#/protect/deal"), { name: "protect", step: "deal" });
  assert.deepEqual(parseRoute("#/hashprice"), { name: "hashprice" });
  assert.deepEqual(parseRoute("#/hashprice/exposure"), { name: "hashprice", hpMode: "exposure", step: "hashrate" });
  assert.deepEqual(parseRoute("#/hashprice/protect/range"), { name: "hashprice", hpMode: "protect", step: "range" });
  assert.deepEqual(parseRoute("#/hashprice/exposure/terms"), { name: "hashprice", hpMode: "exposure", step: "terms" });
  assert.deepEqual(parseRoute("#/upside"), { name: "upside" });
  assert.deepEqual(parseRoute("#/upside/deal"), { name: "upside", step: "deal" });

  for (const flow of ["cap", "carry", "protect"] as const) {
    assert.equal(FLOW_STEPS[flow][0], "amount");
    assert.equal(FLOW_STEPS[flow][FLOW_STEPS[flow].length - 1], "deal");
    for (const step of [...FLOW_STEPS[flow], "terms" as const]) {
      const r = parseRoute(flowHref(flow, step));
      assert.equal(flowOf(r), flow);
      assert.equal(r.step, step);
    }
  }
  assert.equal(flowOf(parseRoute("#/")), null);

  const start = parseRoute("#/");
  const carry = parseRoute("#/earn/downside/date");
  const startNav = navItems(start, 0);
  const carryNav = navItems(carry, 0);
  const hpNav = navItems(parseRoute("#/hashprice/exposure"), 0);
  assert.deepEqual(startNav.map((item) => item.label), ["Earn", "Protect", "Positions", "How it works"]);
  assert.equal(startNav[0]!.active, true);
  assert.equal(startNav.filter((item) => item.active).length, 1);
  assert.equal(carryNav[0]!.active, true);
  assert.equal(carryNav.filter((item) => item.active).length, 1);
  assert.equal(navItems(parseRoute("#/protect/stop"), 0)[1]!.active, true);
  // Hashprice is for miners: reachable, but not one of the consumer tabs.
  assert.equal(hpNav.filter((item) => item.active).length, 0);

  const startHtml = navHtml(start, 0);
  assert.ok(startHtml.includes('href="#/" aria-current="page"'));
  assert.equal(startHtml.includes("#/hashprice"), false);
  assert.equal(startHtml.includes("#/underwrite"), false);
  assert.equal(startHtml.includes("#/upside"), false);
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
    refundTxid: "",
    vaultTxid: "66".repeat(32),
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

/** A flat 50% volatility surface on Deribit's Fridays, enough to price every step. */
function flatSurface(now: number, iv = 0.5): SurfacePoint[] {
  const points: SurfacePoint[] = [];
  for (let week = 0; week < 30; week++) {
    const expiry = expiryFor(7 * (week + 1), now);
    for (let strike = 20_000; strike <= 300_000; strike += 2_500) {
      for (const call of [true, false]) points.push({ expiry, strike, call, mark: 0.01, iv });
    }
  }
  return points;
}

function stagedCtx(now: number): Ctx {
  return { spot: 95_000_00, points: flatSurface(now), now, balance: 42_170_000n, min: 1_000_000n, max: 100_000_000n, feedNote: "", spotHtml: "" };
}

test("APR annualizes the term's rate without compounding, and amounts typed in Bitcoin parse to sats", () => {
  assert.ok(Math.abs(apr(1.258, 30) - 15.3) < 0.1);
  assert.ok(Math.abs(apr(5.206, 93) - 20.4) < 0.1);
  assert.ok(Math.abs(apy(1.258, 30) - 16.4) < 0.1);
  assert.ok(apy(1, 30) > apr(1, 30), "compounding beats simple interest");
  assert.equal(aprText(15.34), "15.3%");
  assert.equal(aprText(121.7), "122%");
  assert.equal(termPct(0.044), "0.04%");
  assert.equal(termPct(1.26), "1.3%");
  assert.equal(termPct(2.0), "2%");
  assert.equal(termPct(18.4), "18%");
  const now = Math.floor(Date.UTC(2026, 11, 2, 10) / 1000);
  const terms = earnTerms({ collateral: 10_000_000n, days: 30, capPct: 15, spotCents: 95_000_00, now });
  const rate = premiumRate(terms, 125_800n, now);
  assert.equal(rate.apr, rate.year);
  assert.ok(rate.apy > rate.apr);

  assert.equal(parseBtc("0.1"), 10_000_000n);
  assert.equal(parseBtc("1"), 100_000_000n);
  assert.equal(parseBtc(".5"), 50_000_000n);
  assert.equal(parseBtc("0,05"), 5_000_000n);
  assert.equal(parseBtc("0.00000001"), 1n);
  assert.equal(parseBtc("0.123456789"), null);
  assert.equal(parseBtc("abc"), null);
  assert.equal(parseBtc(""), null);
});

test("the market-implied chance falls as a cap moves away, and a level far below is unlikely", () => {
  const now = Math.floor(Date.UTC(2026, 11, 2, 10) / 1000);
  const points = flatSurface(now);
  const expiry = expiryFor(30, now);
  const above = (levelCents: number) => chanceBeyond({ levelCents, above: true, spotCents: 95_000_00, points, expiry, now })!;
  const below = (levelCents: number) => chanceBeyond({ levelCents, above: false, spotCents: 95_000_00, points, expiry, now })!;
  assert.ok(above(106_500_00) > above(109_500_00) && above(109_500_00) > above(114_000_00));
  assert.ok(above(109_500_00) > 0.05 && above(109_500_00) < 0.3);
  assert.ok(below(90_500_00) > below(63_500_00));
  assert.ok(below(63_500_00) < 0.05);
  assert.ok(Math.abs(above(95_000_00) + below(95_000_00) - 1) < 1e-9);
  assert.equal(chanceBeyond({ levelCents: 109_500_00, above: true, spotCents: 95_000_00, points: [], expiry, now }), null);
});

test("each staged step asks one question, prices every choice, and holds the person when the terms cannot be quoted", () => {
  const now = Math.floor(Date.UTC(2026, 11, 2, 10) / 1000);
  const ctx = stagedCtx(now);
  const capped: Picks = { amount: 10_000_000n, days: 30, near: 15, far: 0 };
  const downside: Picks = { amount: 10_000_000n, days: 30, near: 10, far: 50 };
  const protect: Picks = { amount: 10_000_000n, days: 30, near: 5, far: 30 };

  const start = startView(ctx, capped, downside);
  assert.ok(start.includes("Choose your strategy"));
  assert.ok(start.includes("Sell your upside") && start.includes("Sell downside protection"));
  assert.ok(start.includes('href="#/earn/capped/amount"') && start.includes('href="#/earn/downside/amount"'));
  assert.match(start, /\d+(\.\d+)? to \d+(\.\d+)?% <small class="st-period">for 30 days<\/small>/);
  assert.equal(/\b(APR|APY)\b/.test(start), false);
  const range = yieldRange("cap", capped, ctx)!;
  assert.ok(range.hi > range.lo && range.lo > 0);

  // The sentence fills in up to the step the person is on.
  assert.ok(saidHtml("cap", "amount", capped, ctx, true).includes("a date"));
  assert.ok(saidHtml("cap", "date", capped, ctx, true).includes("a price"));
  const full = saidHtml("cap", "cap", capped, ctx, true);
  assert.equal(full.includes("st-blank"), false);
  assert.ok(full.includes(`href="${"#/earn/capped/amount"}"`));
  assert.equal(saidHtml("cap", "cap", capped, ctx, false).includes("href="), false);

  const amount = stepView("cap", "amount", capped, ctx, "");
  assert.ok(amount.includes("How much Bitcoin do you want to lock?"));
  assert.ok(amount.includes("BTC locked") && amount.includes('aria-label="BTC locked"'));
  assert.ok(amount.includes('data-input="amount"') && amount.includes('value="0.1"'));
  assert.ok(amount.includes(">Max<"), "a connected wallet offers its balance");
  assert.ok(amount.includes('href="#/earn/capped/date"'));
  assert.equal(stepView("cap", "amount", capped, { ...ctx, balance: null }, "").includes(">Max<"), false);

  const protectAmount = stepView("protect", "amount", protect, ctx, "");
  assert.ok(protectAmount.includes("BTC hedged") && protectAmount.includes('aria-label="BTC hedged"'));
  const carryAmount = stepView("carry", "amount", downside, ctx, "");
  assert.ok(carryAmount.includes("BTC locked") && carryAmount.includes('aria-label="BTC locked"'));

  const cap = stepView("cap", "cap", capped, ctx, "");
  assert.ok(cap.includes("Where should your gains stop?"));
  assert.equal((cap.match(/class="st-opt"/g) ?? []).length, 3);
  assert.equal((cap.match(/\$\d[\d,.]* today<\/b>/g) ?? []).length >= 3, true);
  assert.ok(cap.includes("% chance"));
  assert.ok(cap.includes("paid today"));
  assert.equal(/\b(APR|APY)\b/.test(cap), false);
  assert.ok(cap.includes('href="#/earn/capped/deal"') && cap.includes("See your deal"));
  assert.ok(cap.includes('data-chart="earn"'), "the last question shows the chart beside it");
  assert.equal(stepView("cap", "date", capped, ctx, "").includes("data-chart"), false);

  // Terms that cannot be quoted hold the person on the first step and on the last question.
  const held = stepView("cap", "cap", capped, ctx, "Too small to quote.");
  assert.ok(held.includes("Too small to quote.") && held.includes("disabled"));
  assert.equal(held.includes('href="#/earn/capped/deal"'), false);
  assert.ok(stepView("cap", "date", capped, ctx, "Too small to quote.").includes('href="#/earn/capped/cap"'));

  const protectDate = stepView("protect", "date", protect, ctx, "");
  assert.equal((protectDate.match(/from \$/g) ?? []).length, 3, "Protect date step shows minimum cost bounds");
  assert.equal(protectDate.includes("about $"), false, "Protect date step does not show premature single estimates");
  const protectStart = stepView("protect", "start", protect, ctx, "");
  assert.equal((protectStart.match(/from \$/g) ?? []).length, 3, "Protect start step shows minimum cost bounds");
  const pRangeAll = protectCostRange(protect, ctx)!;
  const pRangeStart = protectCostRange(protect, ctx, 5)!;
  assert.ok(pRangeAll.loSats <= pRangeStart.loSats && pRangeStart.loSats < pRangeStart.hiSats);

  const carryStart = stepView("carry", "start", downside, ctx, "");
  assert.equal((carryStart.match(/up to \$\d[\d,.]*/g) ?? []).length, 3, "Downside start step shows upfront payout upper bounds");
  assert.equal((carryStart.match(/up to \d+(\.\d+)?%/g) ?? []).length, 3, "Downside start step shows term return upper bounds");
  assert.equal(/\b(APR|APY)\b/.test(carryStart), false);
  const cRangeAll = yieldRange("carry", downside, ctx)!;
  const cRangeStart = yieldRange("carry", downside, ctx, 10)!;
  assert.ok(cRangeAll.hi >= cRangeStart.hi && cRangeStart.hi > cRangeStart.lo);

  const stop = stepView("protect", "stop", protect, ctx, "");
  assert.ok(stop.includes("How far down should the payout grow?") && stop.includes("caps at"));
  assert.ok(stop.includes("full Bitcoin payout"));
  assert.ok(stop.includes("once, today"));
  assert.ok(stepView("protect", "amount", protect, ctx, "").includes("Protect the dollar value of your Bitcoin"));
  assert.ok(stepView("carry", "stop", downside, ctx, "").includes("At what price is all of it lost?"));

  // The copy rules: the price falls, not Bitcoin; no venue or product names that the site keeps out.
  const all = [start, amount, cap, stop, protectStart, carryStart, protectDate, stepView("cap", "date", capped, ctx, "")].join("\n");
  for (const banned of ["Arkade", "Switzerland", "Discount Certificate", "bitcoin", "\u2014"]) assert.equal(all.includes(banned), false, banned);
  assert.equal(/Bitcoin (falls|has fallen|ends)/.test(all), false);
});

test("the deal states both outcomes and the risk before the acknowledgment, and a firm price replaces it with what to send", () => {
  const now = Math.floor(Date.UTC(2026, 11, 2, 10) / 1000);
  const ctx = stagedCtx(now);
  const base = { spotCents: 95_000_00, now, agreed: false, quoting: false, note: "", canQuote: true, connected: true, firm: null, lapsed: false };
  const deals: Deal[] = (["cap", "carry", "protect"] as const).map((flow) => {
    const picks: Picks = flow === "cap" ? { amount: 10_000_000n, days: 30, near: 15, far: 0 } : { amount: 10_000_000n, days: 30, near: flow === "carry" ? 10 : 5, far: flow === "carry" ? 50 : 30 };
    const terms = flowTerms(flow, picks, 95_000_00, now);
    const indicative = indicativePremium(terms, 95_000_00, ctx.points!, now)!.premium;
    return { ...base, product: flow === "cap" ? "earn" : flow === "carry" ? "underwrite" : "protect", terms, indicative };
  });
  const upsideT = upsideTerms({ notional: 10_000_000n, days: 30, strikePct: 5, capPct: 30, spotCents: 95_000_00, now });
  deals.push({ ...base, product: "upside", terms: upsideT, indicative: indicativePremium(upsideT, 95_000_00, ctx.points!, now)!.premium });

  for (const d of deals) {
    const html = dealView(d);
    assert.ok(html.indexOf("What you take on") < html.indexOf('data-act="agree"'), `${d.product}: the risk comes before the box`);
    assert.ok(html.includes("If Bitcoin’s price ends"));
    assert.ok(html.includes("disabled>Get a firm price"), "nothing is asked until the box is ticked");
    assert.equal(html.includes('data-act="ask"'), false);
    assert.ok(dealView({ ...d, agreed: true }).includes('data-act="ask"'));
    assert.ok(dealView({ ...d, connected: false }).includes('data-act="connect"'));
    assert.ok(dealView({ ...d, canQuote: false }).includes("Firm prices unavailable"));
    const firm = dealView({ ...d, agreed: true, firm: { desk: "Sovereign", premium: d.indicative!, sendSats: 10_000_000n, until: now + 52, keyMismatch: false } });
    assert.ok(firm.includes('data-act="place"') && firm.includes(`data-until="${now + 52}"`));
    assert.ok(firm.includes("the same as the estimate you saw"));
    assert.equal(firm.includes('data-act="agree"'), false);
    for (const banned of ["Arkade", "Switzerland", "Discount Certificate", "bitcoin", "\u2014"]) assert.equal((html + firm).includes(banned), false, banned);
  }
  assert.ok(dealView(deals[0]!).includes('href="#/earn/capped/terms"'));
  assert.ok(dealView(deals[0]!).includes("Upfront return"));
  assert.equal(/\b(APR|APY)\b/.test(dealView(deals[0]!)), false);
  assert.ok(dealView(deals[2]!).includes("is the most you can lose"));
  const worse = dealView({ ...deals[0]!, agreed: true, firm: { desk: "Sovereign", premium: (deals[0]!.indicative! * 7n) / 10n, sendSats: 10_000_000n, until: now + 30, keyMismatch: true } });
  assert.ok(worse.includes("30% below the estimate") && worse.includes("signing key"));
});

test("hashprice is staged like Earn and Protect: two positions, two questions, a deal, and the same copy rules", async () => {
  const { hpStartView, hpStepView, hpDealView } = await import("./hashstaged.ts");
  const cat = indicativePoolCatalog(null, 9_500_000);
  const ctx = { pools: cat.pools, ph: 10, days: 30, satsPerPhDay: 44_000, spotHtml: "", feedNote: "" };
  const pages = [
    hpStartView(ctx),
    ...(["protect", "exposure"] as const).flatMap((mode) => [
      hpStepView(mode, "hashrate", ctx),
      hpStepView(mode, "range", ctx),
      hpDealView(mode, { ...ctx, ready: true, live: false }),
    ]),
  ];
  assert.ok(pages[0]!.includes("#/hashprice/protect/hashrate") && pages[0]!.includes("#/hashprice/exposure/hashrate"));
  assert.equal((pages[1]!.match(/role="radio"/g) ?? []).length, 4, "four hashrate choices");
  assert.equal((pages[2]!.match(/role="radio"/g) ?? []).length, cat.pools.length, "one choice per block range");
  assert.ok(pages[3]!.includes('data-act="hpReview"'), "the deal opens the review");
  for (const html of pages) {
    const text = html.replace(/<[^>]+>/g, " ");
    assert.equal(/Arkade|Switzerland|Discount Certificate|—/.test(text), false);
    assert.equal(/\bbitcoin\b/.test(text), false, "Bitcoin is capitalized");
  }
});

test("M3/M4/L3: bought calls label as Upside call, pasted addresses warn on dealView, and shortAddress shows 8 suffix chars", async () => {
  const { positionTitle } = await import("./routes.ts");
  const { shortAddress } = await import("./format.ts");
  const { isBoughtCall } = await import("./terms.ts");

  const boughtCall = {
    rfqId: "aa".repeat(32),
    side: 1 as const,
    kind: 0 as const,
    collateral: "15000",
    premium: "613",
    strike: "4900000",
    limit: "0",
    expiry: NOW + 86_400,
    status: "settled" as const,
    userAddress: "tark1user",
  } as Position;
  const title = positionTitle(boughtCall);
  assert.ok(title.startsWith("Upside call ·") && title.includes("above $49,000"), title);
  assert.equal(title.includes("Protection"), false);

  const terms = { side: 1 as const, kind: 0 as const, strike: 4_900_000, limit: 0, floor: 0, collateral: 15_000n, notional: 15_000n, expiry: NOW + 86_400 };
  assert.equal(isBoughtCall(terms), true);
  assert.equal(clientBitcoinAt(terms, 613n, 4_800_000), -613n);
  assert.equal(valueAt(terms, 613n, 5_085_981).without, 0);

  // L3: 8 trailing chars distinguish addresses sharing a 57-char prefix.
  const prefix = "tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf8";
  assert.equal(shortAddress(`${prefix}1234rjkv`), "tark1qqc…1234rjkv");
  assert.notEqual(shortAddress(`${prefix}1234rjkv`), shortAddress(`${prefix}5678rjkv`));

  // M3: pasted address notice appears on both deal and firm screens.
  const earn = earnTerms({ collateral: 10_000_000n, days: 30, capPct: 15, spotCents: 6_000_000, now: NOW });
  const baseDeal: Deal = {
    product: "earn",
    terms: earn,
    indicative: 100_000n,
    spotCents: 6_000_000,
    now: NOW,
    agreed: true,
    quoting: false,
    note: "",
    canQuote: true,
    connected: true,
    pastedAddress: true,
    firm: null,
    lapsed: false,
  };
  assert.ok(dealView(baseDeal).includes("Pasted address"));
  assert.ok(
    dealView({
      ...baseDeal,
      firm: { desk: "Sovereign", premium: 100_000n, sendSats: 10_000_000n, until: NOW + 60, keyMismatch: false },
    }).includes("Pasted address"),
  );
});

test("wallet signer binding supports DefaultVtxo, DelegateVtxo, Executor renewal, HD rotation, pasted addresses, and nonce-bound handoffs", () => {
  const srvX = serverKey.subarray(1);
  const rootPk = pubX(11);
  const childPk = pubX(12);
  const cosignerKey = secp256k1.getPublicKey(priv(13), true);
  const delegateKey = pubX(14);
  const backupPk = pubX(15);
  const rootCompressed = bytesToHex(secp256k1.getPublicKey(priv(11), true));

  // 1. Static DefaultVtxo (both 64-hex x-only and 66-hex compressed).
  const defaultAddr = payoutVtxo(rootPk, serverKey, EXIT).address("tark", srvX).encode();
  const bDefault = resolveSignerBinding({ address: defaultAddr, pubkey: bytesToHex(rootPk), serverKey, emulatorKey, exit: EXIT });
  assert.equal(bDefault.kind, "default");
  assert.equal(bytesToHex(bDefault.signerKey!), bytesToHex(rootPk));
  const bCompressed = resolveSignerBinding({ address: defaultAddr, pubkey: rootCompressed, serverKey, emulatorKey, exit: EXIT });
  assert.equal(bCompressed.kind, "default");
  assert.equal(bytesToHex(bCompressed.signerKey!), bytesToHex(rootPk));

  // Alternate CSV exit delay matched when probed.
  const longExitAddr = payoutVtxo(rootPk, serverKey, 4096n).address("tark", srvX).encode();
  assert.equal(
    resolveSignerBinding({ address: longExitAddr, pubkey: bytesToHex(rootPk), serverKey, emulatorKey, exit: EXIT, exitDelays: [4096n] }).kind,
    "default",
  );
  assert.equal(
    resolveSignerBinding({ address: longExitAddr, pubkey: bytesToHex(rootPk), serverKey, emulatorKey, exit: EXIT }).kind,
    "wallet",
  );

  // 2. Legacy DelegateVtxo (exact match with delegateKeys; falls cleanly to "wallet" without).
  const delegateAddr = new DelegateVtxo.Script({
    pubKey: rootPk,
    serverPubKey: srvX,
    delegatePubKey: delegateKey,
    csvTimelock: { type: "seconds", value: EXIT },
  }).address("tark", srvX).encode();
  const bDelExact = resolveSignerBinding({
    address: delegateAddr,
    pubkey: bytesToHex(rootPk),
    serverKey,
    emulatorKey,
    exit: EXIT,
    delegateKeys: [delegateKey],
  });
  assert.equal(bDelExact.kind, "delegate");
  assert.equal(bytesToHex(bDelExact.signerKey!), bytesToHex(rootPk));
  assert.ok(verifiedSignerKey(delegateAddr, bytesToHex(rootPk), serverKey, EXIT, { delegateKeys: [delegateKey] }));
  const bDelGeneric = resolveSignerBinding({ address: delegateAddr, pubkey: bytesToHex(rootPk), serverKey, emulatorKey, exit: EXIT });
  assert.equal(bDelGeneric.kind, "wallet");
  assert.equal(bytesToHex(bDelGeneric.signerKey!), bytesToHex(rootPk));

  // 3. Executor auto-renewal contract (exact match with template; falls cleanly to "wallet" without wallet-chosen params).
  const ownerEven = new Uint8Array(33);
  ownerEven[0] = 2;
  ownerEven.set(rootPk, 1);
  const execTpl = {
    exitDelay: Number(exitSequence(EXIT)),
    renewalWindow: 86_400,
    maxFee: 0,
    cosignerPubKey: cosignerKey,
    serverPubKey: serverKey,
    emulatorPubKey: emulatorKey,
  };
  const execScript = ExecutorContractHandler.createScript(
    ExecutorContractHandler.serializeParams({ template: "renewal", owner: ownerEven, ...execTpl }),
  );
  const execAddr = execScript.address("tark", srvX).encode();
  const bExecExact = resolveSignerBinding({
    address: execAddr,
    pubkey: bytesToHex(rootPk),
    serverKey,
    emulatorKey,
    exit: EXIT,
    executorTemplates: [execTpl],
  });
  assert.equal(bExecExact.kind, "executor");
  assert.equal(bytesToHex(bExecExact.signerKey!), bytesToHex(rootPk));
  const bExecGeneric = resolveSignerBinding({ address: execAddr, pubkey: bytesToHex(rootPk), serverKey, emulatorKey, exit: EXIT });
  assert.equal(bExecGeneric.kind, "wallet");
  assert.equal(bytesToHex(bExecGeneric.signerKey!), bytesToHex(rootPk));

  // 4. HD wallet: root wallet.pubkey paired with child receive address (client, desk, settler all derive identical contracts).
  const hdChildScript = payoutVtxo(childPk, serverKey, EXIT);
  const hdChildAddr = hdChildScript.address("tark", srvX).encode();
  const hdDecoded = ArkAddress.decode(hdChildAddr);
  const bHd = resolveSignerBinding({
    address: hdChildAddr,
    pubkey: bytesToHex(rootPk),
    serverKey,
    emulatorKey,
    exit: EXIT,
    disallowedKeys: [bytesToHex(oraclePk), bytesToHex(backupPk), bytesToHex(deskPk)],
  });
  assert.equal(bHd.kind, "wallet");
  assert.equal(bytesToHex(bHd.signerKey!), bytesToHex(rootPk));
  assert.equal(bytesToHex(bHd.payoutKey), bytesToHex(hdDecoded.vtxoTaprootKey.subarray(-32)));

  const deskScript = bytesToHex(payoutVtxo(deskPk, serverKey, EXIT).pkScript);
  for (const [side, kind, limit] of [[0, 0, 0n], [1, 4, 4_000_000n]] as const) {
    for (const [addr, binding] of [[execAddr, bExecGeneric], [delegateAddr, bDelGeneric], [hdChildAddr, bHd]] as const) {
      const expectedScript = bytesToHex(ArkAddress.decode(addr).pkScript);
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
        backupPkHex: bytesToHex(backupPk),
      };
      const client = bindContracts(termsFrom(req, { signerKey: binding.signerKey, payoutKey: binding.payoutKey, serverKey, emulatorKey }));
      assert.equal(bytesToHex(client.userPkScript), expectedScript);
      assert.equal(bytesToHex(client.intent.userPk as Uint8Array), bytesToHex(rootPk));
      assert.equal(bytesToHex((side === 0 ? client.vault.writerPk : client.vault.holderPk) as Uint8Array), bytesToHex(rootPk));

      const stored = {
        side,
        kind,
        strike: String(req.strike),
        limit: String(limit),
        collateral: "10000000",
        premium: "70000",
        expiry: Number(req.expiry),
        deadline: Number(req.deadline),
        exit: Number(EXIT),
        voidAfter: 86_400,
        fallbackDelay: 22_016,
        finalExitDelay: 108_032,
        writerPubkey: side === 0 ? bytesToHex(rootPk) : bytesToHex(deskPk),
        writerPkScript: side === 0 ? expectedScript : deskScript,
        holderPubkey: side === 0 ? bytesToHex(deskPk) : bytesToHex(rootPk),
        holderPkScript: side === 0 ? deskScript : expectedScript,
        oraclePubkey: bytesToHex(oraclePk),
        backupPubkey: bytesToHex(backupPk),
        programId: OPTION_VAULT_PROGRAM_ID,
      };
      const desk = bindContracts(storedTerms(stored, serverKey, emulatorKey));
      assert.equal(desk.intentAddress, client.intentAddress);
      assert.equal(desk.vaultAddress, client.vaultAddress);

      const ann = positionFromAnnouncement({
        v: 1,
        type: "option_position",
        program_id: OPTION_VAULT_PROGRAM_ID,
        rfq_id: "aa".repeat(32),
        pair: PAIR,
        side,
        kind,
        collateral: "10000000",
        premium: "70000",
        strike: "6900000",
        limit: String(limit),
        expiry: Number(req.expiry),
        exit: Number(EXIT),
        writer_pubkey: stored.writerPubkey,
        writer_pk_script: stored.writerPkScript,
        holder_pubkey: stored.holderPubkey,
        holder_pk_script: stored.holderPkScript,
        oracle_pubkey: stored.oraclePubkey,
        backup_pubkey: stored.backupPubkey,
        void_after: 86_400,
        fallback_delay: 22_016,
        final_exit_delay: 108_032,
        vault_address: client.vaultAddress,
        fill_txid: "bb".repeat(32),
      });
      assert.ok(ann);
      const settler = bindContracts(settlerTerms(ann, serverKey, emulatorKey, "tark"));
      assert.equal(settler.vaultAddress, client.vaultAddress);
    }
  }

  // HD recovery preserves the announcement's original payout script even when connected to a rotated address.
  const rotatedAddr = payoutVtxo(pubX(16), serverKey, EXIT).address("tark", srvX).encode();
  const recovered = fromAnnouncement(
    {
      v: 1,
      type: "option_position",
      program_id: OPTION_VAULT_PROGRAM_ID,
      rfq_id: "cc".repeat(32),
      pair: PAIR,
      side: 1,
      kind: 4,
      collateral: "10000000",
      premium: "70000",
      strike: "6900000",
      limit: "4000000",
      expiry: expiryFor(30, NOW),
      exit: Number(EXIT),
      writer_pubkey: bytesToHex(deskPk),
      writer_pk_script: deskScript,
      holder_pubkey: bytesToHex(rootPk),
      holder_pk_script: bytesToHex(hdDecoded.pkScript),
      oracle_pubkey: bytesToHex(oraclePk),
      backup_pubkey: bytesToHex(backupPk),
      void_after: 86_400,
      fallback_delay: 22_016,
      final_exit_delay: 108_032,
      vault_address: "tark1vault0001",
      fill_txid: "dd".repeat(32),
    },
    { address: rotatedAddr, pubkey: bytesToHex(rootPk), pkScript: bytesToHex(ArkAddress.decode(rotatedAddr).pkScript) },
  );
  assert.equal(recovered.userPkScript, bytesToHex(hdDecoded.pkScript));
  assert.equal(recovered.userPubkey, bytesToHex(rootPk));

  // 5. Pasted address stays "pasted" with no signerKey.
  const bPasted = resolveSignerBinding({ address: defaultAddr, pubkey: "", serverKey, emulatorKey, exit: EXIT });
  assert.equal(bPasted.kind, "pasted");
  assert.equal(bPasted.signerKey, undefined);

  // 6. Malformed, off-curve, tweaked-output-key, and protocol-key collisions are flagged "invalid".
  const badKeys = [
    "00".repeat(32),
    "ff".repeat(32),
    "not-hex",
    bytesToHex(ArkAddress.decode(defaultAddr).vtxoTaprootKey.subarray(-32)),
    bytesToHex(srvX),
    bytesToHex(emulatorKey.subarray(1)),
    bytesToHex(oraclePk),
    bytesToHex(backupPk),
    bytesToHex(deskPk),
  ];
  for (const bad of badKeys) {
    const res = resolveSignerBinding({
      address: defaultAddr,
      pubkey: bad,
      serverKey,
      emulatorKey,
      exit: EXIT,
      disallowedKeys: [bytesToHex(oraclePk), bytesToHex(backupPk), bytesToHex(deskPk)],
    });
    assert.equal(res.kind, "invalid", `expected invalid for ${bad.slice(0, 12)}`);
    assert.equal(res.signerKey, undefined);
  }
  assert.equal(parseXOnlyPubkey("ff".repeat(32)), undefined);
  assert.equal(parseXOnlyPubkey("00".repeat(32)), undefined);
  assert.ok(parseXOnlyPubkey(rootCompressed));

  // 7. Wire parser rejects non-5120 witness-v1 scripts.
  assert.equal(
    parseWire({
      v: 1,
      type: "rfq_request",
      rfq_id: "11".repeat(32),
      pair: PAIR,
      amount_side: "from",
      amount: "10000000",
      profile: {
        side: 0,
        kind: 0,
        strike: 6_900_000,
        limit: 0,
        expiry: expiryFor(30, NOW),
        user_pubkey: bytesToHex(rootPk),
        user_pk_script: `5121${bytesToHex(rootPk)}`,
      },
    }),
    null,
  );

  // 8. Wallet handoff preserves callback nonce, normalizes compressed pubkeys, and strips nonce on return.
  const nonce = "0123456789abcdef0123456789abcdef";
  const cb = pageCallback("https://sovereign.example/#/protect/deal", { flow: "connect", popup: "1", nonce });
  const returnedUrl = new URL(cb);
  returnedUrl.searchParams.set("address", execAddr);
  returnedUrl.searchParams.set("pubkey", rootCompressed);
  const returned = returnedUrl.toString();
  const search = returnedUrl.search;
  const direct = readWalletHandoff(search);
  assert.deepEqual(direct, { kind: "connect", address: execAddr, pubkey: bytesToHex(rootPk), nonce });
  const msg = popupHandoffMessage(search, true);
  assert.ok(msg);
  assert.deepEqual(readWalletHandoffMessage(msg), { kind: "connect", address: execAddr, pubkey: bytesToHex(rootPk), nonce });
  assert.equal(stripWalletParams(returned), "/#/protect/deal");
});

test("Simple mode renders inline chip sentences, anchored popovers, live readout, slide-over drawer, and keeps Sovereign copy rules", () => {
  const now = Math.floor(Date.UTC(2026, 11, 2, 10) / 1000);
  const ctx = stagedCtx(now);
  const picks: Record<"cap" | "carry" | "protect", Picks> = {
    cap: { amount: 10_000_000n, days: 30, near: 15, far: 0 },
    carry: { amount: 10_000_000n, days: 30, near: 10, far: 50 },
    protect: { amount: 10_000_000n, days: 30, near: 5, far: 30 },
  };

  // Mode toggle reflects the active mode.
  const togSimple = viewModeToggleHtml("simple");
  assert.ok(togSimple.includes('aria-checked="true" data-act="viewMode" data-v="simple"'));
  assert.ok(togSimple.includes('aria-checked="false" data-act="viewMode" data-v="expanded"'));
  const togExp = viewModeToggleHtml("expanded");
  assert.ok(togExp.includes('aria-checked="true" data-act="viewMode" data-v="expanded"'));

  const chunks: string[] = [];
  for (const flow of ["cap", "carry", "protect"] as const) {
    const html = simpleView(flow, picks[flow], ctx, { chip: null, why: "", amountError: "" });
    chunks.push(html);
    assert.ok(html.includes('data-act="viewMode" data-v="expanded"'), `${flow}: exposes Expanded switch`);
    assert.ok(html.includes(`data-act="simpleReview" data-v="${flow}"`), `${flow}: shows drawer CTA on first paint`);
    assert.equal(html.includes("disabled>See your deal"), false, `${flow}: CTA enabled when quotable`);
    if (flow === "protect") {
      assert.equal(html.includes('data-act="earnMode"'), false, "Protect omits Earn strategy toggle");
      assert.ok(html.includes("once, today") && html.includes("Protection Limit"));
    } else {
      assert.ok(html.includes("Sell your upside") && html.includes("Sell downside protection"));
      assert.ok(html.includes("paid today"));
    }

    const held = simpleView(flow, picks[flow], ctx, { chip: null, why: "Too small to quote.", amountError: "" });
    assert.ok(held.includes("Too small to quote.") && held.includes("disabled>See your deal"));

    const pasted = simpleView(flow, picks[flow], ctx, { chip: null, why: "", amountError: "", pastedAddress: true });
    assert.ok(pasted.includes("Pasted address"));

    const chips: SimpleChip[] = flow === "protect" ? ["amount", "date", "near", "far"] : ["amount", "date", "near"];
    if (flow === "carry") {
      assert.equal(html.includes('data-act="chip" data-v="far"'), false, "Sell downside fixes floor at half without a far chip");
      assert.ok(html.includes('class="sm-fixed"') && html.includes("$42,750"), "Sell downside shows fixed half-price inline");
      assert.ok(html.includes("cover any drop in price"), "Sell downside uses plain 'cover any drop in price' copy");
      assert.equal(html.includes("carry any fall"), false);
      // Even if a legacy far value (e.g. 20 or 30) is passed, Simple carry normalizes to half (kind 1).
      const normalized = simpleView("carry", { ...picks.carry, far: 20 }, ctx, { chip: "far", why: "", amountError: "" });
      assert.ok(normalized.includes("$42,750"));
      assert.equal(normalized.includes('id="sm-pop"'), false, "far chip popover cannot open on Sell downside");
    }
    for (const chip of chips) {
      const pop = simplePopoverHtml(flow, chip, picks[flow], ctx, "");
      chunks.push(pop);
      if (chip === "amount") {
        assert.ok(pop.includes('data-input="amount"') && pop.includes('value="0.1"'));
        assert.ok(pop.includes(flow === "protect" ? 'aria-label="BTC hedged"' : 'aria-label="BTC locked"'));
        assert.ok(pop.includes(">Max<"));
        assert.equal(simplePopoverHtml(flow, "amount", picks[flow], { ...ctx, balance: null }, "").includes(">Max<"), false);
      }
      if (flow === "carry" && chip === "near") {
        assert.ok(pop.includes("zero at $42,750"), "Sell downside strike options display their derived half floor");
        assert.equal(pop.includes('data-act="uwLimit"'), false);
      }
      if (chip === "near" || chip === "far") {
        assert.ok(pop.includes("not a forecast"), `${flow}/${chip}: includes non-forecast caption`);
      }
      // Missing spot/surface avoids em-dashes and still renders cleanly.
      chunks.push(simplePopoverHtml(flow, chip, picks[flow], { ...ctx, spot: null, points: null }, ""));
    }
    chunks.push(simpleView(flow, picks[flow], { ...ctx, spot: null, points: null }, { chip: null, why: "Waiting for Bitcoin’s price.", amountError: "" }));

    // Slide-over checkout drawer (indicative + firm states).
    const terms = flowTerms(flow, picks[flow], ctx.spot!, now);
    const indicative = indicativePremium(terms, ctx.spot!, ctx.points!, now)!.premium;
    const base: Deal = {
      product: flow === "cap" ? "earn" : flow === "carry" ? "underwrite" : "protect",
      terms,
      indicative,
      spotCents: ctx.spot!,
      now,
      agreed: false,
      quoting: false,
      note: "",
      canQuote: true,
      connected: true,
      firm: null,
      lapsed: false,
    };
    const drawer = simpleDrawerHtml(base);
    chunks.push(drawer);
    assert.ok(drawerSentenceHtml(base).startsWith(flow === "protect" ? "You’re protecting" : "You’re locking"));
    assert.ok(drawer.includes('data-chart="review"'), `${flow}: drawer includes interactive chart host`);
    assert.ok(drawer.includes('data-act="openTerms"'), `${flow}: drawer links to full term sheet`);
    assert.ok(drawer.includes("If Bitcoin’s price ends"));
    assert.ok(drawer.indexOf("What you take on") < drawer.indexOf('data-act="agree"'), `${flow}: risk precedes checkbox`);
    assert.ok(drawer.includes("disabled>Get a firm price"));
    assert.ok(simpleDrawerHtml({ ...base, agreed: true }).includes('data-act="ask"'));
    assert.ok(simpleDrawerHtml({ ...base, connected: false }).includes('data-act="connect"'));
    assert.ok(simpleDrawerHtml({ ...base, canQuote: false }).includes("Firm prices unavailable"));
    assert.ok(simpleDrawerHtml({ ...base, pastedAddress: true }).includes("Pasted address"));

    const firm = simpleDrawerHtml({
      ...base,
      agreed: true,
      firm: { desk: "Sovereign", premium: indicative, sendSats: 10_000_000n, until: now + 55, keyMismatch: false },
    });
    chunks.push(firm);
    assert.ok(firm.includes('data-act="place"') && firm.includes('data-act="unfirm"') && firm.includes(`data-until="${now + 55}"`));
    assert.ok(firm.includes("the same as the estimate you saw"));
    assert.equal(firm.includes('data-act="agree"'), false);

    const worse = simpleDrawerHtml({
      ...base,
      agreed: true,
      pastedAddress: true,
      firm: { desk: "Sovereign", premium: flow === "protect" ? (indicative * 13n) / 10n : (indicative * 7n) / 10n, sendSats: 10_000_000n, until: now + 30, keyMismatch: true },
    });
    assert.ok(worse.includes("30%") && worse.includes("signing key"));

    // Custom backHref on Expanded dealView returns to the term sheet instead of a wizard step.
    const expDeal = dealView({ ...base, backHref: flowHref(flow, "terms") });
    assert.ok(expDeal.includes(`href="${flowHref(flow, "terms")}"`));
  }

  const all = chunks.join("\n");
  for (const banned of ["Arkade", "Switzerland", "Discount Certificate", "bitcoin", "\u2014"]) {
    assert.equal(all.includes(banned), false, `banned substring: ${banned}`);
  }
  assert.equal(/\b(APR|APY)\b/.test(all), false, "no APR/APY on Simple composer or drawer");
  assert.equal(/Bitcoin (falls|has fallen|ends)/.test(all), false, "price falls/ends, not Bitcoin");
});
