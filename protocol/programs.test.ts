import assert from "node:assert/strict";
import test from "node:test";

import { exitSequence, intentProgram, optionVaultProgram, tokenizedPoolProgram } from "./programs.ts";

test("exitSequence encodes BIP68 512-second timelocks and rejects non-multiples", () => {
  assert.equal(exitSequence(512n), (1n << 22n) | 1n);
  assert.equal(exitSequence(2048n), (1n << 22n) | 4n);
  assert.equal(exitSequence(605_184n), (1n << 22n) | 1182n);
  assert.throws(() => exitSequence(0n));
  assert.throws(() => exitSequence(1000n));
  assert.throws(() => exitSequence(0x10000n * 512n));
});

test("all three Sovereign contract programs load from compiled artifacts", () => {
  assert.equal(optionVaultProgram().name, "OptionVault");
  assert.equal(intentProgram().name, "OptionIntent");
  assert.equal(tokenizedPoolProgram().name, "TokenizedPool");
});
