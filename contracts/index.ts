import hashpricePositionArtifact from "./hashprice_position.artifact.json" with { type: "json" };
import optionIntentArtifact from "./option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "./option_vault.artifact.json" with { type: "json" };
import tokenizedPoolArtifact from "./tokenized_pool.artifact.json" with { type: "json" };

export { hashpricePositionArtifact, optionIntentArtifact, optionVaultArtifact, tokenizedPoolArtifact };

export {
  hashpricePositionProgram,
  intentProgram,
  optionVaultArtifactFor,
  optionVaultProgram,
  tokenizedPoolArtifactFor,
  tokenizedPoolProgram,
} from "../protocol/programs.ts";

export {
  bindContracts,
  bindHashpricePosition,
  bindTokenizedPool,
  type AssetRef,
  type Bound as OptionBound,
  type BoundHashpricePosition,
  type BoundPool,
  type HashpricePositionTerms,
  type PoolTerms,
  type Terms,
} from "../protocol/contracts.ts";

export { btcUsdFixDigest } from "../protocol/fixing.ts";

export {
  buildHashpriceSettle,
  buildOptionRefund,
  buildOptionSettle,
  buildPoolSettle,
  hashpriceSettledSats,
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
