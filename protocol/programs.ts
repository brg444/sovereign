import { arkade } from "@arkade-os/sdk";

import hashpricePositionArtifact from "../contracts/hashprice_position.artifact.json" with { type: "json" };
import optionVaultV1Artifact from "../contracts/legacy/option_vault_v1.artifact.json" with { type: "json" };
import tokenizedPoolV1Artifact from "../contracts/legacy/tokenized_pool_v1.artifact.json" with { type: "json" };
import intentArtifact from "../contracts/option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "../contracts/option_vault.artifact.json" with { type: "json" };
import tokenizedPoolArtifact from "../contracts/tokenized_pool.artifact.json" with { type: "json" };
import {
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  TOKENIZED_POOL_PROGRAM_ID,
  TOKENIZED_POOL_V1_PROGRAM_ID,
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

function loadArtifact(artifact: arkade.ContractArtifact): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(artifact);
}

export function optionVaultArtifactFor(programId: string = OPTION_VAULT_PROGRAM_ID): arkade.ContractArtifact {
  if (programId === OPTION_VAULT_PROGRAM_ID) return optionVaultArtifact as arkade.ContractArtifact;
  if (programId === OPTION_VAULT_V1_PROGRAM_ID) return optionVaultV1Artifact as arkade.ContractArtifact;
  throw new Error(`unsupported option vault program_id: ${programId}`);
}

export function optionVaultProgram(programId: string = OPTION_VAULT_PROGRAM_ID) {
  return loadArtifact(optionVaultArtifactFor(programId));
}

export function intentProgram() {
  return loadArtifact(intentArtifact as arkade.ContractArtifact);
}

export function tokenizedPoolArtifactFor(programId: string = TOKENIZED_POOL_PROGRAM_ID): arkade.ContractArtifact {
  if (programId === TOKENIZED_POOL_PROGRAM_ID) return tokenizedPoolArtifact as arkade.ContractArtifact;
  if (programId === TOKENIZED_POOL_V1_PROGRAM_ID) return tokenizedPoolV1Artifact as arkade.ContractArtifact;
  throw new Error(`unsupported tokenized pool program_id: ${programId}`);
}

export function tokenizedPoolProgram(programId: string = TOKENIZED_POOL_PROGRAM_ID) {
  return loadArtifact(tokenizedPoolArtifactFor(programId));
}

export function hashpricePositionProgram() {
  return loadArtifact(hashpricePositionArtifact as arkade.ContractArtifact);
}
