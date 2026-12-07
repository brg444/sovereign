import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compileContract } from "./compile.mjs";

import {
  bindContracts as bindContractsFromProtocol,
  bindHashpricePosition as bindHashpricePositionFromProtocol,
  bindTokenizedPool as bindTokenizedPoolFromProtocol,
} from "../protocol/contracts.ts";
import {
  buildHashpriceSettle as buildHashpriceSettleFromProtocol,
  buildOptionRefund as buildOptionRefundFromProtocol,
  buildOptionSettle as buildOptionSettleFromProtocol,
  buildPoolSettle as buildPoolSettleFromProtocol,
  hashpriceSettledSats as hashpriceSettledSatsFromProtocol,
  optionSettlePriceCents as optionSettlePriceCentsFromProtocol,
  poolSettledPriceCents as poolSettledPriceCentsFromProtocol,
  submit as submitFromProtocol,
} from "../protocol/cospend.ts";
import { btcUsdFixDigest as btcUsdFixDigestFromProtocol } from "../protocol/fixing.ts";
import { settlePayouts as settlePayoutsFromProtocol } from "../protocol/payoff.ts";
import {
  hashpricePositionProgram as hashpricePositionProgramFromProtocol,
  intentProgram as intentProgramFromProtocol,
  optionVaultProgram as optionVaultProgramFromProtocol,
  tokenizedPoolProgram as tokenizedPoolProgramFromProtocol,
} from "../protocol/programs.ts";
import {
  bindContracts,
  bindHashpricePosition,
  bindTokenizedPool,
  btcUsdFixDigest,
  buildHashpriceSettle,
  buildOptionRefund,
  buildOptionSettle,
  buildPoolSettle,
  hashpricePositionArtifact,
  hashpricePositionProgram,
  hashpriceSettledSats,
  intentProgram,
  optionIntentArtifact,
  optionSettlePriceCents,
  optionVaultArtifact,
  optionVaultProgram,
  poolSettledPriceCents,
  settlePayouts,
  submit,
  tokenizedPoolArtifact,
  tokenizedPoolProgram,
} from "./index.ts";

type Artifact = {
  contractName: string;
  constructorInputs: { name: string }[];
  functions: {
    name: string;
    arkade?: { inputs?: { name: string }[] };
    leaves?: { name: string; witness?: { name: string }[] }[];
  }[];
};

function api(artifact: Artifact) {
  return {
    name: artifact.contractName,
    constructor: artifact.constructorInputs.map((input) => input.name),
    functions: artifact.functions.map((fn) => ({
      name: fn.name,
      inputs:
        fn.arkade?.inputs?.map((input) => input.name) ??
        fn.leaves?.find((leaf) => leaf.name === fn.name)?.witness?.map((item) => item.name) ??
        [],
    })),
  };
}

test("the three artifacts publish OptionVault, OptionIntent, and TokenizedPool functions", () => {
  assert.deepEqual(api(optionVaultArtifact as Artifact), {
    name: "OptionVault",
    constructor: [
      "kind",
      "writerPk",
      "holderPk",
      "writerScript",
      "holderScript",
      "strike",
      "limit",
      "collateral",
      "premium",
      "expiry",
      "oraclePk",
      "backupPk",
      "voidAfter",
      "fallbackDelay",
      "finalExitDelay",
    ],
    functions: [
      { name: "settle", inputs: ["price", "time", "nonce", "intentExpiry", "diaKey", "sig", "oracleSig"] },
      { name: "refund", inputs: [] },
      { name: "reboard", inputs: [] },
      { name: "close", inputs: ["writerSig", "holderSig"] },
      { name: "unilateral", inputs: ["writerSig", "holderSig"] },
    ],
  });
  assert.deepEqual(api(optionIntentArtifact as Artifact), {
    name: "OptionIntent",
    constructor: [
      "userPk",
      "userScript",
      "solverScript",
      "optionScript",
      "side",
      "collateral",
      "premium",
      "deadline",
      "exit",
    ],
    functions: [
      { name: "finalize", inputs: [] },
      { name: "cancel", inputs: [] },
      { name: "cancelAuto", inputs: [] },
      { name: "unilateral", inputs: ["userSig"] },
    ],
  });
  assert.deepEqual(api(tokenizedPoolArtifact as Artifact), {
    name: "TokenizedPool",
    constructor: [
      "kind",
      "strike",
      "limit",
      "collateral",
      "expiry",
      "oraclePk",
      "pulseKey",
      "ctrlId",
      "longId",
      "shortId",
      "operatorExitDelay",
    ],
    functions: [
      { name: "issue", inputs: ["q"] },
      { name: "burn", inputs: ["q"] },
      { name: "settle", inputs: ["price", "time", "nonce", "intentExpiry", "diaKey", "sig", "oracleSig"] },
      { name: "redeem", inputs: ["qLong", "qShort"] },
      { name: "reboard", inputs: [] },
      { name: "exit", inputs: ["pulseSig"] },
    ],
  });
  assert.deepEqual(api(hashpricePositionArtifact as Artifact), {
    name: "HashpricePosition",
    constructor: [
      "startBlock",
      "endBlock",
      "collateral",
      "strike",
      "oraclePk",
      "pulseKey",
      "ctrlId",
      "longCallId",
      "shortCallId",
      "longPutId",
      "shortPutId",
      "operatorExitDelay",
    ],
    functions: [
      { name: "issue", inputs: ["q"] },
      { name: "burn", inputs: ["q"] },
      { name: "settle", inputs: ["hashprice", "oracleSig"] },
      { name: "redeem", inputs: ["qLongCall", "qShortCall", "qLongPut", "qShortPut"] },
      { name: "reboard", inputs: [] },
      { name: "exit", inputs: ["pulseSig"] },
    ],
  });
});

test("the import surface exposes OptionVault, OptionIntent, TokenizedPool, and HashpricePosition helpers", () => {
  assert.equal(bindContracts, bindContractsFromProtocol);
  assert.equal(bindTokenizedPool, bindTokenizedPoolFromProtocol);
  assert.equal(bindHashpricePosition, bindHashpricePositionFromProtocol);
  assert.equal(btcUsdFixDigest, btcUsdFixDigestFromProtocol);
  assert.equal(buildOptionSettle, buildOptionSettleFromProtocol);
  assert.equal(buildOptionRefund, buildOptionRefundFromProtocol);
  assert.equal(buildPoolSettle, buildPoolSettleFromProtocol);
  assert.equal(buildHashpriceSettle, buildHashpriceSettleFromProtocol);
  assert.equal(optionSettlePriceCents, optionSettlePriceCentsFromProtocol);
  assert.equal(poolSettledPriceCents, poolSettledPriceCentsFromProtocol);
  assert.equal(hashpriceSettledSats, hashpriceSettledSatsFromProtocol);
  assert.equal(submit, submitFromProtocol);
  assert.equal(intentProgram, intentProgramFromProtocol);
  assert.equal(optionVaultProgram, optionVaultProgramFromProtocol);
  assert.equal(tokenizedPoolProgram, tokenizedPoolProgramFromProtocol);
  assert.equal(hashpricePositionProgram, hashpricePositionProgramFromProtocol);
  assert.equal(settlePayouts, settlePayoutsFromProtocol);
  assert.deepEqual(Object.keys(intentProgram().functions).sort(), ["cancel", "cancelCltv", "finalize", "unilateral"]);
  assert.deepEqual(
    Object.keys(optionVaultProgram().functions).sort(),
    ["close", "reboard", "refund", "refundBackup", "settle", "unilateral"],
  );
  assert.deepEqual(
    Object.keys(tokenizedPoolProgram().functions).sort(),
    ["burn", "exit", "issue", "reboard", "redeem", "settle"],
  );
  assert.deepEqual(
    Object.keys(hashpricePositionProgram().functions).sort(),
    ["burn", "exit", "issue", "reboard", "redeem", "settle"],
  );
});

test("committed contract artifacts match compiled .ark sources", async () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const entries = readdirSync(dir).sort();
  const artifactFiles = entries.filter((name) => name.endsWith(".artifact.json"));
  assert.deepEqual(artifactFiles, [
    "batch_option_intent.artifact.json",
    "hashprice_position.artifact.json",
    "option_intent.artifact.json",
    "option_vault.artifact.json",
    "tokenized_pool.artifact.json",
  ]);
  for (const artifactFile of artifactFiles) {
    const entry = artifactFile.replace(/\.artifact\.json$/, ".ark");
    const committed = JSON.parse(readFileSync(path.join(dir, artifactFile), "utf8")) as Record<string, unknown>;
    const compiled = await compileContract(entry, dir);
    assert.ok(compiled.artifact, `${entry}: ${compiled.diagnostics.map((d) => d.message).join("; ")}`);
    assert.deepEqual(compiled.artifact, committed, `${entry} drifted`);
  }
});
