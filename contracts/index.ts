import optionIntentArtifact from "./option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "./option_vault.artifact.json" with { type: "json" };
import tokenizedPoolArtifact from "./tokenized_pool.artifact.json" with { type: "json" };

export { optionIntentArtifact, optionVaultArtifact, tokenizedPoolArtifact };

export { intentProgram, optionVaultProgram, tokenizedPoolProgram } from "../protocol/programs.ts";

export {
  bindContracts,
  bindTokenizedPool,
  type AssetRef,
  type Bound as OptionBound,
  type BoundPool,
  type PoolTerms,
  type Terms,
} from "../protocol/contracts.ts";

export { btcUsdFixDigest } from "../protocol/fixing.ts";

export {
  buildOptionRefund,
  buildOptionSettle,
  buildPoolSettle,
  optionSettlePriceCents,
  poolSettledPriceCents,
  submit,
  type OptionFixingInput,
} from "../protocol/cospend.ts";

export {
  discountCertificatePayoff,
  holderPayoff,
  settlePayouts,
  settlementOutputs,
  validatePayoffParams,
} from "../protocol/payoff.ts";
