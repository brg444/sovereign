import { arkade } from "@arkade-os/sdk";

import batchIntentArtifactJson from "../contracts/batch_option_intent.artifact.json" with { type: "json" };
import optionVaultV1Artifact from "../contracts/legacy/option_vault_v1.artifact.json" with { type: "json" };
import optionVaultV2Artifact from "../contracts/legacy/option_vault_v2.artifact.json" with { type: "json" };
import intentArtifactJson from "../contracts/option_intent.artifact.json" with { type: "json" };
import optionVaultV3Artifact from "../contracts/option_vault.artifact.json" with { type: "json" };
import {
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
} from "./constants.ts";

// BIP68 time-based relative locktime: bit 22 set, value in 512-second units.
export function exitSequence(seconds: bigint): bigint {
  if (seconds <= 0n || seconds % 512n !== 0n) {
    throw new Error(`exit must be a positive multiple of 512 seconds, got ${seconds}`);
  }
  const units = seconds / 512n;
  if (units > 0xffffn) throw new Error(`exit ${seconds} exceeds BIP68 seconds range`);
  return (1n << 22n) | units;
}

export const OPTION_INTENT_ARTIFACT = intentArtifactJson as arkade.ContractArtifact;
export const BATCH_OPTION_INTENT_ARTIFACT = batchIntentArtifactJson as arkade.ContractArtifact;

function loadArtifact(artifact: arkade.ContractArtifact): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(artifact);
}

export function optionVaultArtifactFor(programId: string = OPTION_VAULT_PROGRAM_ID): arkade.ContractArtifact {
  if (programId === OPTION_VAULT_V3_PROGRAM_ID) return optionVaultV3Artifact as arkade.ContractArtifact;
  if (programId === OPTION_VAULT_V2_PROGRAM_ID) return optionVaultV2Artifact as arkade.ContractArtifact;
  if (programId === OPTION_VAULT_V1_PROGRAM_ID) return optionVaultV1Artifact as arkade.ContractArtifact;
  throw new Error(`unsupported option vault program_id: ${programId}`);
}

export function optionVaultProgram(programId: string = OPTION_VAULT_PROGRAM_ID): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(optionVaultArtifactFor(programId));
}

export function intentProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(OPTION_INTENT_ARTIFACT);
}

export function batchIntentProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(BATCH_OPTION_INTENT_ARTIFACT);
}
