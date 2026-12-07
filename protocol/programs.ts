import { arkade } from "@arkade-os/sdk";

import hashpricePositionArtifact from "../contracts/hashprice_position.artifact.json" with { type: "json" };
import tokenizedPoolV1Artifact from "../contracts/legacy/tokenized_pool_v1.artifact.json" with { type: "json" };
import tokenizedPoolArtifact from "../contracts/tokenized_pool.artifact.json" with { type: "json" };
import {
  TOKENIZED_POOL_PROGRAM_ID,
  TOKENIZED_POOL_V1_PROGRAM_ID,
} from "./constants.ts";

export {
  BATCH_OPTION_INTENT_ARTIFACT,
  batchIntentProgram,
  exitSequence,
  intentProgram,
  OPTION_INTENT_ARTIFACT,
  optionVaultArtifactFor,
  optionVaultProgram,
} from "./option-programs.ts";

function loadArtifact(artifact: arkade.ContractArtifact): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(artifact);
}

export function tokenizedPoolArtifactFor(programId: string = TOKENIZED_POOL_PROGRAM_ID): arkade.ContractArtifact {
  if (programId === TOKENIZED_POOL_PROGRAM_ID) return tokenizedPoolArtifact as arkade.ContractArtifact;
  if (programId === TOKENIZED_POOL_V1_PROGRAM_ID) return tokenizedPoolV1Artifact as arkade.ContractArtifact;
  throw new Error(`unsupported tokenized pool program_id: ${programId}`);
}

export function tokenizedPoolProgram(programId: string = TOKENIZED_POOL_PROGRAM_ID): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(tokenizedPoolArtifactFor(programId));
}

export function hashpricePositionProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(hashpricePositionArtifact as arkade.ContractArtifact);
}
