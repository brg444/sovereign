import { sha256 } from "@noble/hashes/sha2.js";

import type { arkade } from "@arkade-os/sdk";

import { bytesToHex, xOnly } from "./hex.ts";
import type { BoundBatchIntent } from "./batch.ts";
import type { Bound, BoundHashpricePosition, BoundPool } from "./contracts.ts";

export type Delegation = {
  templateId: string;
  variables: Record<string, string>;
};

export function scriptNumHex(n: bigint): string {
  const out: number[] = [];
  for (let v = n; v > 0n; v >>= 8n) out.push(Number(v & 0xffn));
  if (out.length && (out[out.length - 1]! & 0x80)) out.push(0);
  return out.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function compressedEvenKeyHex(xOnlyKey: Uint8Array): string {
  return `02${bytesToHex(xOnly(xOnlyKey))}`;
}

// executord rejects composite ScriptPubKey and AssetId constructor inputs; flatten them to primitives.
export function executorArtifact(artifact: arkade.ContractArtifact): Record<string, unknown> {
  const raw = artifact as unknown as { constructorInputs?: { name: string; type: string }[] };
  return {
    ...raw,
    constructorInputs: (raw.constructorInputs ?? []).flatMap((input) => {
      if (input.type === "ScriptPubKey") {
        return [{ name: `${input.name}.program`, type: "bytes32" }, { name: `${input.name}.version`, type: "int" }];
      }
      if (input.type === "AssetId") {
        return [{ name: `${input.name}.txid`, type: "bytes32" }, { name: `${input.name}.gidx`, type: "int" }];
      }
      return [input];
    }),
  };
}

export function cancelIntentTemplate(artifactId: string) {
  return {
    format: "template/v1",
    type: "virtual",
    variables: {
      user_pk: "pubkey",
      user_program: "bytes32",
      solver_program: "bytes32",
      option_program: "bytes32",
      side: "int",
      collateral: "int",
      premium: "int",
      deadline: "int",
      exit: "int",
    },
    inputs: [
      {
        name: "intent",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            userPk: "<user_pk>",
            "userScript.program": "<user_program>",
            "userScript.version": "01",
            "solverScript.program": "<solver_program>",
            "solverScript.version": "01",
            "optionScript.program": "<option_program>",
            "optionScript.version": "01",
            side: "<side>",
            collateral: "<collateral>",
            premium: "<premium>",
            deadline: "<deadline>",
            exit: "<exit>",
          },
        },
        spend: { function: "cancelAuto", leaf: "cancelCltv" },
      },
    ],
    outputs: [
      {
        name: "refund",
        index: 0,
        value: { from: "intent" },
        locking: "5120<user_program>",
      },
    ],
    packets: { output_index: 1 },
  };
}

/** Auto-cancel template for slim `SovereignBatchOptionIntentV1` (`cancelAuto` / `cancelCltv`, 20 flattened args). */
export function cancelBatchIntentTemplate(artifactId: string) {
  return {
    format: "template/v1",
    type: "virtual",
    variables: {
      user_pk: "pubkey",
      user_program: "bytes32",
      user_deposit: "int",
      user_payout: "int",
      leg_count: "int",
      opt0_program: "bytes32",
      col0: "int",
      opt1_program: "bytes32",
      col1: "int",
      opt2_program: "bytes32",
      col2: "int",
      opt3_program: "bytes32",
      col3: "int",
      deadline: "int",
      exit: "int",
    },
    inputs: [
      {
        name: "intent",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            userPk: "<user_pk>",
            "userScript.program": "<user_program>",
            "userScript.version": "01",
            userDeposit: "<user_deposit>",
            userPayout: "<user_payout>",
            legCount: "<leg_count>",
            "opt0.program": "<opt0_program>",
            "opt0.version": "01",
            col0: "<col0>",
            "opt1.program": "<opt1_program>",
            "opt1.version": "01",
            col1: "<col1>",
            "opt2.program": "<opt2_program>",
            "opt2.version": "01",
            col2: "<col2>",
            "opt3.program": "<opt3_program>",
            "opt3.version": "01",
            col3: "<col3>",
            deadline: "<deadline>",
            exit: "<exit>",
          },
        },
        spend: { function: "cancelAuto", leaf: "cancelCltv" },
      },
    ],
    outputs: [
      {
        name: "refund",
        index: 0,
        value: { from: "intent" },
        locking: "5120<user_program>",
      },
    ],
    packets: { output_index: 1 },
  };
}

export function reboardVaultTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return {
    format: "template/v1",
    type: "proof",
    variables: {
      kind: "int",
      writer_pk: "pubkey",
      holder_pk: "pubkey",
      writer_program: "bytes32",
      holder_program: "bytes32",
      strike: "int",
      limit: "int",
      collateral: "int",
      premium: "int",
      expiry: "int",
      oracle_pk: "pubkey",
      backup_pk: "pubkey",
      void_after: "int",
      fallback_delay: "int",
      final_exit_delay: "int",
    },
    inputs: [
      {
        name: "vault",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            kind: "<kind>",
            writerPk: "<writer_pk>",
            holderPk: "<holder_pk>",
            "writerScript.program": "<writer_program>",
            "writerScript.version": "01",
            "holderScript.program": "<holder_program>",
            "holderScript.version": "01",
            strike: "<strike>",
            limit: "<limit>",
            collateral: "<collateral>",
            premium: "<premium>",
            expiry: "<expiry>",
            oraclePk: "<oracle_pk>",
            backupPk: "<backup_pk>",
            voidAfter: "<void_after>",
            fallbackDelay: "<fallback_delay>",
            finalExitDelay: "<final_exit_delay>",
          },
        },
        spend: { function: "reboard", leaf: "reboard" },
      },
    ],
    outputs: [
      {
        name: "renewed",
        value: { from: "vault" },
        locking: { from: "vault" },
      },
    ],
    packets: { unmatched: "drop" },
    delegation: {
      schedule: {
        vault: { before_expiry_seconds: Number(renewalWindowSeconds) },
      },
    },
  };
}

const POOL_STATE_PACKET = 32;

function poolRenewalPackets(settled: boolean) {
  return settled
    ? { unmatched: "reject", rules: [{ type: POOL_STATE_PACKET, action: "copy", from: "pool" }] }
    : { unmatched: "reject" };
}

function buildReboardPoolTemplate(artifactId: string, settled: boolean, renewalWindowSeconds = 86_400n) {
  return {
    format: "template/v1",
    type: "proof",
    variables: {
      kind: "int",
      strike: "int",
      limit: "int",
      collateral: "int",
      expiry: "int",
      oracle_pk: "pubkey",
      pulse_key: "pubkey",
      ctrl_txid: "bytes32",
      ctrl_gidx: "int",
      long_txid: "bytes32",
      long_gidx: "int",
      short_txid: "bytes32",
      short_gidx: "int",
      operator_exit_delay: "int",
    },
    inputs: [
      {
        name: "pool",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            kind: "<kind>",
            strike: "<strike>",
            limit: "<limit>",
            collateral: "<collateral>",
            expiry: "<expiry>",
            oraclePk: "<oracle_pk>",
            pulseKey: "<pulse_key>",
            "ctrlId.txid": "<ctrl_txid>",
            "ctrlId.gidx": "<ctrl_gidx>",
            "longId.txid": "<long_txid>",
            "longId.gidx": "<long_gidx>",
            "shortId.txid": "<short_txid>",
            "shortId.gidx": "<short_gidx>",
            operatorExitDelay: "<operator_exit_delay>",
          },
        },
        spend: { function: "reboard", leaf: "reboard" },
      },
    ],
    outputs: [
      {
        name: "renewed",
        value: { from: "pool" },
        locking: { from: "pool" },
        assets: [{ from: "pool" }],
      },
    ],
    packets: poolRenewalPackets(settled),
    delegation: {
      schedule: {
        pool: { before_expiry_seconds: Number(renewalWindowSeconds) },
      },
    },
  };
}

/** Renew an unsettled `TokenizedPool` (no `STATE_PACKET`); rejects once settled so packet 32 is never dropped. */
export function reboardPoolTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return buildReboardPoolTemplate(artifactId, false, renewalWindowSeconds);
}

/** Renew a settled `TokenizedPool`, forwarding `ctrlId` and copying `STATE_PACKET (32)`. */
export function reboardPoolSettledTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return buildReboardPoolTemplate(artifactId, true, renewalWindowSeconds);
}

export function cancelIntentDelegation(templateId: string, bound: Bound): Delegation {
  return {
    templateId,
    variables: {
      user_pk: compressedEvenKeyHex(bound.intent.userPk as Uint8Array),
      user_program: bytesToHex(bound.intent["userScript.program"] as Uint8Array),
      solver_program: bytesToHex(bound.intent["solverScript.program"] as Uint8Array),
      option_program: bytesToHex(bound.intent["optionScript.program"] as Uint8Array),
      side: scriptNumHex(bound.intent.side as bigint),
      collateral: scriptNumHex(bound.intent.collateral as bigint),
      premium: scriptNumHex(bound.intent.premium as bigint),
      deadline: scriptNumHex(bound.intent.deadline as bigint),
      exit: scriptNumHex(bound.intent.exit as bigint),
    },
  };
}

export function cancelBatchIntentDelegation(templateId: string, bound: BoundBatchIntent): Delegation {
  return {
    templateId,
    variables: {
      user_pk: compressedEvenKeyHex(bound.intent.userPk as Uint8Array),
      user_program: bytesToHex(bound.intent["userScript.program"] as Uint8Array),
      user_deposit: scriptNumHex(bound.intent.userDeposit as bigint),
      user_payout: scriptNumHex(bound.intent.userPayout as bigint),
      leg_count: scriptNumHex(bound.intent.legCount as bigint),
      opt0_program: bytesToHex(bound.intent["opt0.program"] as Uint8Array),
      col0: scriptNumHex(bound.intent.col0 as bigint),
      opt1_program: bytesToHex(bound.intent["opt1.program"] as Uint8Array),
      col1: scriptNumHex(bound.intent.col1 as bigint),
      opt2_program: bytesToHex(bound.intent["opt2.program"] as Uint8Array),
      col2: scriptNumHex(bound.intent.col2 as bigint),
      opt3_program: bytesToHex(bound.intent["opt3.program"] as Uint8Array),
      col3: scriptNumHex(bound.intent.col3 as bigint),
      deadline: scriptNumHex(bound.intent.deadline as bigint),
      exit: scriptNumHex(bound.intent.exit as bigint),
    },
  };
}

export function reboardVaultDelegation(templateId: string, bound: Bound): Delegation {
  return {
    templateId,
    variables: {
      kind: scriptNumHex(bound.vault.kind as bigint),
      writer_pk: compressedEvenKeyHex(bound.vault.writerPk as Uint8Array),
      holder_pk: compressedEvenKeyHex(bound.vault.holderPk as Uint8Array),
      writer_program: bytesToHex(bound.vault["writerScript.program"] as Uint8Array),
      holder_program: bytesToHex(bound.vault["holderScript.program"] as Uint8Array),
      strike: scriptNumHex(bound.vault.strike as bigint),
      limit: scriptNumHex(bound.vault.limit as bigint),
      collateral: scriptNumHex(bound.vault.collateral as bigint),
      premium: scriptNumHex(bound.vault.premium as bigint),
      expiry: scriptNumHex(bound.vault.expiry as bigint),
      oracle_pk: compressedEvenKeyHex(bound.vault.oraclePk as Uint8Array),
      backup_pk: compressedEvenKeyHex(bound.vault.backupPk as Uint8Array),
      void_after: scriptNumHex(bound.vault.voidAfter as bigint),
      fallback_delay: scriptNumHex(bound.vault.fallbackDelay as bigint),
      final_exit_delay: scriptNumHex(bound.vault.finalExitDelay as bigint),
    },
  };
}

export function reboardPoolDelegation(templateId: string, bound: BoundPool): Delegation {
  return {
    templateId,
    variables: {
      kind: scriptNumHex(bound.pool.kind as bigint),
      strike: scriptNumHex(bound.pool.strike as bigint),
      limit: scriptNumHex(bound.pool.limit as bigint),
      collateral: scriptNumHex(bound.pool.collateral as bigint),
      expiry: scriptNumHex(bound.pool.expiry as bigint),
      oracle_pk: compressedEvenKeyHex(bound.pool.oraclePk as Uint8Array),
      pulse_key: compressedEvenKeyHex(bound.pool.pulseKey as Uint8Array),
      ctrl_txid: bytesToHex(bound.pool["ctrlId.txid"] as Uint8Array),
      ctrl_gidx: scriptNumHex(bound.pool["ctrlId.gidx"] as bigint),
      long_txid: bytesToHex(bound.pool["longId.txid"] as Uint8Array),
      long_gidx: scriptNumHex(bound.pool["longId.gidx"] as bigint),
      short_txid: bytesToHex(bound.pool["shortId.txid"] as Uint8Array),
      short_gidx: scriptNumHex(bound.pool["shortId.gidx"] as bigint),
      operator_exit_delay: scriptNumHex(bound.pool.operatorExitDelay as bigint),
    },
  };
}

function buildReboardHashpriceTemplate(artifactId: string, settled: boolean, renewalWindowSeconds = 86_400n) {
  return {
    format: "template/v1",
    type: "proof",
    variables: {
      start_block: "int",
      end_block: "int",
      collateral: "int",
      strike: "int",
      oracle_pk: "pubkey",
      pulse_key: "pubkey",
      ctrl_txid: "bytes32",
      ctrl_gidx: "int",
      long_call_txid: "bytes32",
      long_call_gidx: "int",
      short_call_txid: "bytes32",
      short_call_gidx: "int",
      long_put_txid: "bytes32",
      long_put_gidx: "int",
      short_put_txid: "bytes32",
      short_put_gidx: "int",
      operator_exit_delay: "int",
    },
    inputs: [
      {
        name: "pool",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            startBlock: "<start_block>",
            endBlock: "<end_block>",
            collateral: "<collateral>",
            strike: "<strike>",
            oraclePk: "<oracle_pk>",
            pulseKey: "<pulse_key>",
            "ctrlId.txid": "<ctrl_txid>",
            "ctrlId.gidx": "<ctrl_gidx>",
            "longCallId.txid": "<long_call_txid>",
            "longCallId.gidx": "<long_call_gidx>",
            "shortCallId.txid": "<short_call_txid>",
            "shortCallId.gidx": "<short_call_gidx>",
            "longPutId.txid": "<long_put_txid>",
            "longPutId.gidx": "<long_put_gidx>",
            "shortPutId.txid": "<short_put_txid>",
            "shortPutId.gidx": "<short_put_gidx>",
            operatorExitDelay: "<operator_exit_delay>",
          },
        },
        spend: { function: "reboard", leaf: "reboard" },
      },
    ],
    outputs: [
      {
        name: "renewed",
        value: { from: "pool" },
        locking: { from: "pool" },
        assets: [{ from: "pool" }],
      },
    ],
    packets: poolRenewalPackets(settled),
    delegation: {
      schedule: {
        pool: { before_expiry_seconds: Number(renewalWindowSeconds) },
      },
    },
  };
}

/** Renew an unsettled `HashpricePosition` (no `STATE_PACKET`); rejects once settled so packet 32 is never dropped. */
export function reboardHashpriceTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return buildReboardHashpriceTemplate(artifactId, false, renewalWindowSeconds);
}

/** Renew a settled `HashpricePosition`, forwarding `ctrlId` and copying `STATE_PACKET (32)`. */
export function reboardHashpriceSettledTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return buildReboardHashpriceTemplate(artifactId, true, renewalWindowSeconds);
}

export function reboardHashpriceDelegation(templateId: string, bound: BoundHashpricePosition): Delegation {
  return {
    templateId,
    variables: {
      start_block: scriptNumHex(bound.pool.startBlock as bigint),
      end_block: scriptNumHex(bound.pool.endBlock as bigint),
      collateral: scriptNumHex(bound.pool.collateral as bigint),
      strike: scriptNumHex(bound.pool.strike as bigint),
      oracle_pk: compressedEvenKeyHex(bound.pool.oraclePk as Uint8Array),
      pulse_key: compressedEvenKeyHex(bound.pool.pulseKey as Uint8Array),
      ctrl_txid: bytesToHex(bound.pool["ctrlId.txid"] as Uint8Array),
      ctrl_gidx: scriptNumHex(bound.pool["ctrlId.gidx"] as bigint),
      long_call_txid: bytesToHex(bound.pool["longCallId.txid"] as Uint8Array),
      long_call_gidx: scriptNumHex(bound.pool["longCallId.gidx"] as bigint),
      short_call_txid: bytesToHex(bound.pool["shortCallId.txid"] as Uint8Array),
      short_call_gidx: scriptNumHex(bound.pool["shortCallId.gidx"] as bigint),
      long_put_txid: bytesToHex(bound.pool["longPutId.txid"] as Uint8Array),
      long_put_gidx: scriptNumHex(bound.pool["longPutId.gidx"] as bigint),
      short_put_txid: bytesToHex(bound.pool["shortPutId.txid"] as Uint8Array),
      short_put_gidx: scriptNumHex(bound.pool["shortPutId.gidx"] as bigint),
      operator_exit_delay: scriptNumHex(bound.pool.operatorExitDelay as bigint),
    },
  };
}

export function reboardVaultTemplateName(programId: string): string {
  if (programId === "SovereignOptionVaultV1") return "reboard_vault";
  if (programId === "SovereignOptionVaultV2") return "reboard_vault_v2";
  if (programId === "SovereignOptionVaultV3") return "reboard_vault_v3";
  return `reboard_${programId.toLowerCase()}`;
}

export function artifactHash(artifact: arkade.ContractArtifact): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(artifact))));
}

export class Executor {
  private readonly url: string;
  private readonly templates = new Map<string, string>();

  private constructor(url: string) {
    this.url = url.replace(/\/+$/, "");
  }

  static async connect(
    url: string,
    keys: { serverKey: Uint8Array; emulatorKey: Uint8Array },
    signal?: AbortSignal,
  ): Promise<Executor | undefined> {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return undefined;
    try {
      const res = await fetch(`${clean}/v1/info`, { signal: signal ?? AbortSignal.timeout(5_000) });
      if (!res.ok) {
        console.warn(`[executor] info ${res.status} from ${clean}`);
        return undefined;
      }
      const info = (await res.json()) as Record<string, string | undefined>;
      const tail = (key = "") => key.trim().toLowerCase().slice(-64);
      const serverPubkey = info.operatorPubkey ?? info.serverPubkey;
      if (tail(serverPubkey) !== bytesToHex(xOnly(keys.serverKey))) {
        console.warn("[executor] server pubkey mismatch, skipping");
        return undefined;
      }
      if (tail(info.emulatorPubkey) !== bytesToHex(xOnly(keys.emulatorKey))) {
        console.warn("[executor] emulator pubkey mismatch, skipping");
        return undefined;
      }
      return new Executor(clean);
    } catch (err) {
      console.warn("[executor] connect failed:", err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  async ensureTemplate(
    name: string,
    artifact: arkade.ContractArtifact,
    buildTemplate: (artifactId: string) => Record<string, unknown>,
  ): Promise<string | null> {
    const cacheKey = `${name}:${artifactHash(artifact)}`;
    const cached = this.templates.get(cacheKey);
    if (cached) return cached;
    try {
      const aRes = await fetch(`${this.url}/v1/artifact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ document: JSON.stringify(executorArtifact(artifact)) }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!aRes.ok) {
        console.warn(`[executor] artifact ${name} ${aRes.status}:`, await aRes.text().catch(() => ""));
        return null;
      }
      const aBody = (await aRes.json()) as { artifact?: { id?: string }; id?: string };
      const artifactId = aBody.artifact?.id ?? aBody.id;
      if (!artifactId) return null;
      const tRes = await fetch(`${this.url}/v1/template`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ document: JSON.stringify(buildTemplate(artifactId)) }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!tRes.ok) {
        console.warn(`[executor] template ${name} ${tRes.status}:`, await tRes.text().catch(() => ""));
        return null;
      }
      const tBody = (await tRes.json()) as { template?: { id?: string }; id?: string };
      const templateId = tBody.template?.id ?? tBody.id;
      if (!templateId) return null;
      this.templates.set(cacheKey, templateId);
      return templateId;
    } catch (err) {
      console.warn(`[executor] ensureTemplate ${name} failed:`, err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async delegate(delegation: Delegation): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/v1/delegation`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(delegation),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        console.warn(`[executor] delegate ${delegation.templateId} ${res.status}:`, await res.text().catch(() => ""));
        return false;
      }
      return true;
    } catch (err) {
      console.warn(`[executor] delegate ${delegation.templateId} failed:`, err instanceof Error ? err.message : String(err));
      return false;
    }
  }
}
