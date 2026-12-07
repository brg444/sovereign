import { arkade, type CSVMultisigTapscript } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import {
  calcArkadeCloseSighash,
  closeRequestAuthDigest,
  unwrapTapLeafScript,
} from "../protocol/arkade-sighash.ts";
import { CLOSE_QUOTE_TTL_S, DUST_SATS, OPTION_VAULT_V3_PROGRAM_ID } from "../protocol/constants.ts";
import { buildOptionClose, closeOutputs } from "../protocol/cospend.ts";
import { bytesToHex } from "../protocol/hex.ts";
import type { CloseQuote, CloseRefusal, CloseSettled, CloseSubmit } from "../protocol/messages.ts";
import { bindContracts } from "../protocol/option-contracts.ts";
import { optionVaultProgram } from "../protocol/option-programs.ts";
import { storedTerms } from "./session.ts";
import type { CloseTxSignContext, CloseTxSigner, StoredTerms } from "./types.ts";

export type LiveVaultCoinInput = {
  txid: string;
  vout: number;
  value: bigint;
  prevTx: Uint8Array;
};

export type ExecuteCloseOutcome =
  | { ok: true; settled: CloseSettled }
  | { ok: false; reason: string; revoked: boolean; revocationTxid?: string };

/** Build and verify a `CloseTxSignContext` locally from pinned terms and a desk `CloseQuote` (`H2`/`H3`). */
export function prepareCloseTransaction(input: {
  closeQuote: CloseQuote;
  position: StoredTerms & { rfqId: string };
  liveVault: LiveVaultCoinInput;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
  hrp: string;
  /** Mandatory minimum user payout floor in sats so hostile/rewritten close quotes cannot be signed (`H-B`). */
  minUserPayout: bigint;
  /** Optional wall-clock override (unix seconds) for deadline bound checks; defaults to `Date.now() / 1000`. */
  now?: number;
}): CloseTxSignContext {
  const { closeQuote: q, position: p, liveVault } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (q.rfq_id !== p.rfqId) throw new Error("close quote rfq_id mismatch");
  if (q.vault_txid !== liveVault.txid || q.vault_vout !== liveVault.vout) {
    throw new Error("close quote outpoint does not match live vault");
  }
  if (q.valid_until <= now || q.valid_until > now + 2 * CLOSE_QUOTE_TTL_S) {
    throw new Error("close quote valid_until out of bounds");
  }
  const locked = BigInt(q.locked);
  if (locked !== liveVault.value) throw new Error("close quote locked value mismatch");
  const holderAmount = BigInt(q.holder_amount);
  const writerAmount = BigInt(q.writer_amount);
  const userPayout = BigInt(q.user_payout);
  if (holderAmount + writerAmount !== locked) throw new Error("close quote amounts do not conserve vault");
  const expectedUserPayout = p.side === 0 ? writerAmount : holderAmount;
  if (userPayout !== expectedUserPayout) throw new Error("close quote user_payout mismatch");
  if (userPayout <= DUST_SATS) throw new Error("close quote user payout is dust");
  if (input.minUserPayout <= DUST_SATS) throw new Error("minUserPayout must exceed dust");
  if (userPayout < input.minUserPayout) {
    throw new Error("close quote below minUserPayout");
  }
  const isV3 = p.programId === OPTION_VAULT_V3_PROGRAM_ID;
  if (isV3) {
    if (q.close_deadline === undefined) {
      throw new Error("V3 close quote missing packet(33) close_deadline");
    }
    if (q.close_deadline <= now || q.close_deadline > q.valid_until) {
      throw new Error("V3 close quote close_deadline out of bounds");
    }
  } else if (q.close_deadline !== undefined) {
    throw new Error("non-V3 close quote must not carry packet(33) close_deadline");
  }

  const terms = storedTerms(p, input.serverKey, input.emulatorKey, input.hrp);
  const bound = bindContracts(terms);
  const vaultScript = new arkade.ArkadeProgramScript(
    optionVaultProgram(terms.programId),
    bound.vault,
    { serverKey: input.serverKey, emulatorKey: input.emulatorKey },
  );
  const fn = vaultScript.functionByName("close");
  if (!fn) throw new Error("vault artifact missing close function");
  const { script: closeTapLeaf } = unwrapTapLeafScript(fn.tapLeafScript);
  const outputs = closeOutputs(locked, holderAmount, bound.holderPkScript, bound.writerPkScript);

  const built = buildOptionClose({
    vault: {
      script: vaultScript,
      coin: {
        txid: liveVault.txid,
        vout: liveVault.vout,
        value: liveVault.value,
        prevTx: liveVault.prevTx,
      },
    },
    outputs,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    ...(q.close_deadline !== undefined ? { closeDeadline: q.close_deadline } : {}),
    checkpoint: input.checkpoint,
  });

  const arkTx = built.arkTx;
  const checkpointTx = built.checkpoints[0]!;
  return {
    closeId: q.close_id,
    rfqId: q.rfq_id,
    side: p.side,
    vaultTxid: liveVault.txid,
    vaultVout: liveVault.vout,
    locked,
    holderAmount,
    writerAmount,
    userPayout,
    ...(q.close_deadline !== undefined ? { closeDeadline: q.close_deadline } : {}),
    arkTxPsbtBase64: base64.encode(arkTx.toPSBT()),
    checkpointTxPsbtBase64: base64.encode(checkpointTx.toPSBT()),
    closeTapLeaf,
    outputs,
    computeDigest: () => calcArkadeCloseSighash({ arkTx, checkpointTx, closeTapLeaf }),
  };
}

/** Build the authenticated `CloseRequest` digest helper (`M4`). */
export function buildCloseAuthDigest(input: { closeId: string; rfqId: string; timestamp: number }): Uint8Array {
  return closeRequestAuthDigest(input);
}

/**
 * Execute a cooperative early-close RFQ using a **transaction-signer** (`signCloseTx`) rather than
 * a blind raw-digest oracle (`H2`).
 *
 * For V1/V2 vaults lacking packet(33) on-script expiry, if `submitClose` times out without returning
 * `close_settled`, invokes `revokeViaReboard()` (when supplied) to move the vault outpoint via
 * permissionless `OptionVault.reboard()` and revoke the pending `user_sig` (`H2`).
 */
export async function executeCooperativeClose(input: {
  closeQuote: CloseQuote;
  position: StoredTerms & { rfqId: string };
  liveVault: LiveVaultCoinInput;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
  hrp: string;
  /** Mandatory minimum user payout floor in sats (`H-B`). */
  minUserPayout: bigint;
  /** Optional wall-clock override (unix seconds) for deadline bound checks; defaults to `Date.now() / 1000`. */
  now?: number;
  signCloseTx: CloseTxSigner;
  submitClose: (payload: CloseSubmit) => Promise<CloseSettled | CloseRefusal>;
  /** Recommended on V1/V2 vaults: permissionless `reboard()` fallback if desk fails to answer (`H2`). */
  revokeViaReboard?: () => Promise<{ result: "reboarded"; commitmentTxid: string } | { result: "missing" }>;
  /** Milliseconds to wait for `close_settled` before considering timeout & revoking (default 30_000, > 25 s proxy timeout). */
  timeoutMs?: number;
}): Promise<ExecuteCloseOutcome> {
  const ctx = prepareCloseTransaction(input);
  const needsReboardRevocation = input.position.programId !== OPTION_VAULT_V3_PROGRAM_ID;
  const sig = await input.signCloseTx(ctx);
  if (sig.length !== 64) throw new Error("close signer must return a 64-byte Schnorr signature");

  const payload: CloseSubmit = {
    v: 1,
    type: "close_submit",
    close_id: input.closeQuote.close_id,
    rfq_id: input.closeQuote.rfq_id,
    user_sig: bytesToHex(sig),
  };

  const timeoutMs = input.timeoutMs ?? 30_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let response: CloseSettled | CloseRefusal | null = null;
  try {
    response = await Promise.race([
      input.submitClose(payload),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    // Network error / desk silence after user_sig was sent: revoke via reboard on non-V3 vaults (`H-B`).
    const msg = err instanceof Error ? err.message : String(err);
    if (needsReboardRevocation && input.revokeViaReboard) {
      const rev = await input.revokeViaReboard().catch(() => ({ result: "missing" as const }));
      return {
        ok: false,
        reason: msg || "network",
        revoked: rev.result === "reboarded",
        ...(rev.result === "reboarded" ? { revocationTxid: rev.commitmentTxid } : {}),
      };
    }
    return { ok: false, reason: msg || "network", revoked: false };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (timedOut || !response) {
    if (needsReboardRevocation && input.revokeViaReboard) {
      const rev = await input.revokeViaReboard().catch(() => ({ result: "missing" as const }));
      return {
        ok: false,
        reason: "no_answer",
        revoked: rev.result === "reboarded",
        ...(rev.result === "reboarded" ? { revocationTxid: rev.commitmentTxid } : {}),
      };
    }
    return { ok: false, reason: "no_answer", revoked: false };
  }

  if (response.type === "close_settled") {
    return { ok: true, settled: response };
  }
  return { ok: false, reason: response.reason, revoked: false };
}
