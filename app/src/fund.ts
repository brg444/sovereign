import { createSovereignClient } from "../../client/index.ts";
import {
  clientLocks,
  paymentUri,
  resolveSignerBinding,
  storedTerms as clientStoredTerms,
  termsFrom as clientTermsFrom,
  verifiedSignerKey,
} from "../../client/session.ts";
import type {
  ExecutorRenewalTemplate,
  FundRequest,
  SignerBinding,
  SignerBindingKind,
  SignerScriptOptions,
  StoredTerms,
  UserBinding,
} from "../../client/types.ts";
import type { Terms } from "../../protocol/option-contracts.ts";
import type { NetworkProfile } from "../../protocol/network.ts";
import type { SettleOutcome } from "../../settle/option-vault.ts";
import { CONFIG } from "./config.ts";

export const DEFAULT_CLIENT = createSovereignClient({
  network: CONFIG.network,
  desks: CONFIG.desks,
  oraclePubkey: CONFIG.oraclePubkey,
  backupPubkey: CONFIG.backupPubkey,
  relays: CONFIG.relays,
  arkUrl: CONFIG.arkUrl || undefined,
  emulatorUrl: CONFIG.emulatorUrl || undefined,
  executorUrl: CONFIG.executorUrl,
  oracleFixingUrl: "./oracle/fixing",
  storageMode: "indexeddb",
});

export const ACTIVE_PROFILE: NetworkProfile = DEFAULT_CLIENT.config.profile;
export const ACTIVE_ARK_URL = DEFAULT_CLIENT.config.arkUrl;
export const ACTIVE_EMULATOR_URL = DEFAULT_CLIENT.config.emulatorUrl;
export const ACTIVE_EXECUTOR_URL = DEFAULT_CLIENT.config.executorUrl;
export const WALLET_URL = CONFIG.walletUrl || ACTIVE_PROFILE.walletUrl;
export const EXPLORER_TX_URL = CONFIG.explorerTxUrl || ACTIVE_PROFILE.explorerTxUrl;

export type { ExecutorRenewalTemplate, FundRequest, SignerBinding, SignerBindingKind, SignerScriptOptions, StoredTerms, UserBinding };
export { clientLocks, paymentUri, resolveSignerBinding, verifiedSignerKey };

export const sessionKeys = DEFAULT_CLIENT.sessionKeys;
export const parseAddress = DEFAULT_CLIENT.parseAddress;
export const userBinding = DEFAULT_CLIENT.userBinding;
export const registerIntent = DEFAULT_CLIENT.registerIntent;
export const cancelIntent = DEFAULT_CLIENT.cancelIntent;
export const refundVault = DEFAULT_CLIENT.refundVault;
export const reboardVault = DEFAULT_CLIENT.reboardVault;
export const registerExecutorDelegations = DEFAULT_CLIENT.registerExecutorDelegations;

/** Past the fixing window, anyone may submit the oracle's signed fixing to settle the vault. */
export async function settleVault(
  p: StoredTerms & { fillTxid?: string; vaultTxid?: string },
): Promise<SettleOutcome | { result: "waiting"; reason: string }> {
  const out = await DEFAULT_CLIENT.settleVault(p, {
    expectedOraclePubkey: p.oraclePubkey,
    oracleFixingUrl: "./oracle/fixing",
    signal: AbortSignal.timeout(10_000),
  });
  if (out.result === "unfixed") return { result: "waiting", reason: "fixing not ready yet" };
  if (out.result === "unavailable") return { result: "waiting", reason: out.error ?? "fixing not ready yet" };
  return out;
}

export function termsFrom(
  req: Omit<FundRequest, "userAddress" | "userPubkey">,
  user: Pick<UserBinding, "signerKey" | "payoutKey" | "serverKey" | "emulatorKey">,
): Terms {
  return clientTermsFrom(req, user, ACTIVE_PROFILE);
}

export function storedTerms(p: StoredTerms, serverKey: Uint8Array, emulatorKey: Uint8Array): Terms {
  return clientStoredTerms(p, serverKey, emulatorKey, ACTIVE_PROFILE.hrp);
}

const KEY_SUFFIX = ACTIVE_PROFILE.isMainnet ? "-mainnet-v1" : "-v1";
const ADDRESS_KEY = `sovereign-address${KEY_SUFFIX}`;
const PUBKEY_KEY = `sovereign-pubkey${KEY_SUFFIX}`;

function normalizeStoredPubkey(raw: string | undefined | null): string | null {
  const hex = raw?.trim().toLowerCase() ?? "";
  const stripped = /^0[23][0-9a-f]{64}$/.test(hex) ? hex.slice(2) : hex;
  return /^[0-9a-f]{64}$/.test(stripped) && stripped !== "0".repeat(64) ? stripped : null;
}

function storedHex(name: string): string | null {
  try {
    return normalizeStoredPubkey(localStorage.getItem(name));
  } catch {
    return null;
  }
}

export function readAddress(): string | null {
  try {
    const raw = localStorage.getItem(ADDRESS_KEY)?.trim() ?? "";
    return raw ? parseAddress(raw) : null;
  } catch {
    return null;
  }
}

export function readPubkey(): string | null {
  return storedHex(PUBKEY_KEY);
}

export function saveAddress(raw: string, pubkey?: string): string {
  const address = parseAddress(raw);
  try {
    localStorage.setItem(ADDRESS_KEY, address);
    const hex = normalizeStoredPubkey(pubkey);
    if (hex) localStorage.setItem(PUBKEY_KEY, hex);
    else localStorage.removeItem(PUBKEY_KEY);
  } catch {
    // Kept for this visit only.
  }
  return address;
}

export function clearAddress(): void {
  try {
    localStorage.removeItem(ADDRESS_KEY);
    localStorage.removeItem(PUBKEY_KEY);
  } catch {
    // Nothing stored.
  }
}
