import {
  pkScriptOf,
  VaultUnresolved,
  type ReadSettlementOptions,
  type ReadVaultOptions,
  type VaultChain,
  type VaultChainCoin,
} from "../../client/watch.ts";
import type { ChainUpdate, WatchRow } from "../../client/types.ts";
import { DEFAULT_CLIENT } from "./fund.ts";

export {
  pkScriptOf,
  VaultUnresolved,
  type ChainUpdate,
  type ReadSettlementOptions,
  type ReadVaultOptions,
  type VaultChain,
  type VaultChainCoin,
  type WatchRow,
};

export const addressBalance = DEFAULT_CLIENT.addressBalance;
export const readPosition = DEFAULT_CLIENT.readPosition;
export const readVault = DEFAULT_CLIENT.readVault;
export const readSettlement = DEFAULT_CLIENT.readSettlement;
export const watchRows = DEFAULT_CLIENT.watchRows;
export const refreshRows = DEFAULT_CLIENT.refreshRows;
